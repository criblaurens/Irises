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

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);

/** Magic-byte check for an ISO-BMFF container carrying a HEIC/HEIF brand (some bridges send
 *  octet-stream or no mime type at all). */
export function looksLikeHeic(buf: Buffer | Uint8Array | null | undefined): boolean {
  if (!buf || buf.length < 12) return false;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.subarray(4, 8).toString('latin1') !== 'ftyp') return false;
  return HEIC_BRANDS.has(b.subarray(8, 12).toString('latin1').toLowerCase());
}

/** Convert HEIC/HEIF bytes to JPEG bytes. Throws if the image cannot be decoded. */
export async function convertHeicToJpeg(heic: Buffer, quality = 0.9): Promise<Buffer> {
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
