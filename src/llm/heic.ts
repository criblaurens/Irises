// HEIC/HEIF → JPEG, for the image paths a model provider cannot ingest natively.
//
// iPhones send HEIC by default. Anthropic and OpenRouter accept JPEG/PNG/GIF/WEBP, not HEIC, so
// without this conversion a photo from an iPhone reaches the media state machine as "unsupported"
// (and Hermes's OpenAI-compatible chat endpoint would drop it). The decoder is pure JS/WASM
// (`heic-convert` → `libheif-js`), lazily imported only when a HEIC actually arrives so boot cost
// and non-HEIC turns pay nothing.
//
// Conversion failure throws; callers turn it into the same honest `lost`/skipped state they use for
// any other unreadable attachment.

let converterPromise: Promise<(opts: { buffer: Buffer; format: 'JPEG'; quality?: number }) => Promise<Uint8Array | ArrayBuffer>> | null = null;

async function converter() {
  if (!converterPromise) {
    converterPromise = import('heic-convert').then(m => {
      const mod = (m as { default?: unknown }).default ?? m;
      return mod as (opts: { buffer: Buffer; format: 'JPEG'; quality?: number }) => Promise<Uint8Array | ArrayBuffer>;
    });
  }
  return converterPromise;
}

/** True for the HEIC/HEIF MIME family (including the sequence variants). */
export function isHeicMime(mime: string | undefined | null): boolean {
  const bare = (mime || '').split(';')[0].trim();
  return /^image\/(?:heic|heif|heic-sequence|heif-sequence)$/i.test(bare);
}

// Explicit HEVC-in-HEIF brands (ISO/IEC 23008-12).
const HEIC_SPECIFIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']);
// Generic HEIF structural major brands — shared by AVIF, AVCI, JPEG-in-HEIF, etc., so they only
// mean HEIC when no explicit non-HEIC codec brand appears in the compatible-brands list.
const HEIF_GENERIC_BRANDS = new Set(['mif1', 'msf1']);
const NON_HEIC_IMAGE_BRANDS = new Set(['avif', 'avis', 'avci', 'avcs', 'jxl ', 'jpeg']);

/** Max compressed HEIC input we hand to pure-JS/WASM libheif (decoded RGBA expands ~10-15x in
 *  WASM memory; capping the compressed size protects the 512 MB VM heap). */
export const MAX_HEIC_INPUT_BYTES = 15 * 1024 * 1024;

/**
 * Magic-byte check for an ISO-BMFF `ftyp` box carrying a HEIC/HEIF brand.
 *
 * Inspects BOTH the major brand (bytes 8..12) AND the compatible-brands list (bytes 16..boxSize):
 *  - any explicit HEVC/HEIC brand (`heic`, `heix`, `hevc`, …) → true (catches files with major
 *    brand `miaf` / `mif1` and `heic` in compatible brands);
 *  - generic major brand `mif1`/`msf1` with an explicit non-HEIC brand (`avif`, `avis`, `avci`, …)
 *    → false (prevents misclassifying AVIF as HEIC);
 *  - generic major brand `mif1`/`msf1` with no conflicting non-HEIC brand → true.
 */
export function looksLikeHeic(buf: Buffer | Uint8Array | null | undefined): boolean {
  if (!buf || buf.length < 12) return false;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.subarray(4, 8).toString('latin1') !== 'ftyp') return false;
  const major = b.subarray(8, 12).toString('latin1').toLowerCase();
  if (HEIC_SPECIFIC_BRANDS.has(major)) return true;

  // Read the declared ftyp box length (clamped to available bytes and a safe header ceiling).
  const declaredSize = b.readUInt32BE(0);
  const boxEnd = declaredSize >= 12 ? Math.min(b.length, declaredSize, 256) : Math.min(b.length, 64);
  const compat: string[] = [];
  for (let off = 16; off + 4 <= boxEnd; off += 4) {
    compat.push(b.subarray(off, off + 4).toString('latin1').toLowerCase());
  }
  if (compat.some(brand => HEIC_SPECIFIC_BRANDS.has(brand))) return true;
  if (HEIF_GENERIC_BRANDS.has(major)) {
    return !compat.some(brand => NON_HEIC_IMAGE_BRANDS.has(brand));
  }
  return false;
}

/** Convert HEIC/HEIF bytes to JPEG bytes. Throws if the image cannot be decoded or exceeds the
 *  safe WASM input cap. */
export async function convertHeicToJpeg(heic: Buffer, quality = 0.9, maxInputBytes = MAX_HEIC_INPUT_BYTES): Promise<Buffer> {
  if (heic.length > maxInputBytes) {
    throw new Error(`HEIC input ${heic.length} bytes exceeds safe decode limit (${maxInputBytes})`);
  }
  const convert = await converter();
  const out = await convert({ buffer: heic, format: 'JPEG', quality });
  return Buffer.isBuffer(out) ? out : Buffer.from(out as ArrayBuffer);
}

/** Normalise one image buffer for a model/provider: HEIC/HEIF becomes JPEG; anything else is
 *  returned untouched with its mime. `converted` tells the caller which path ran. */
export async function normalizeImageForModel(
  input: Buffer,
  mime: string,
  fallbackMime = '',
): Promise<{ buffer: Buffer; mime: string; converted: boolean }> {
  const declaredHeic = isHeicMime(mime) || isHeicMime(fallbackMime);
  if (!declaredHeic && !looksLikeHeic(input)) return { buffer: input, mime, converted: false };
  const jpeg = await convertHeicToJpeg(input);
  return { buffer: jpeg, mime: 'image/jpeg', converted: true };
}
