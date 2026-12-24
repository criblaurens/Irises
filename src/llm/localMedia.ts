import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';

// hermes forwards LOCAL cached paths for inbound media (same-box deployments), not URLs, and
// `fetch()` can't read a bare path — so every photo from a hermes chat used to be dropped. This is
// the one door that lets the media fetchers read those files. Only media extensions are read, so a
// stray path can never ship an arbitrary local file to a model provider.

const MEDIA_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.heic': 'image/heic', '.heif': 'image/heif', '.bmp': 'image/bmp',
  '.avif': 'image/avif', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.aac': 'audio/aac', '.amr': 'audio/amr',
  '.caf': 'audio/x-caf', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.3gp': 'video/3gpp',
};

const MAX_LOCAL_BYTES = 50 * 1024 * 1024;

/** The filesystem path a media reference points at, or null when it is a remote URL. */
export function localMediaPath(ref: string): string | null {
  if (ref.startsWith('file://')) {
    try { return fileURLToPath(ref); } catch { return null; }
  }
  return ref.startsWith('/') || /^[A-Za-z]:[\\/]/.test(ref) ? ref : null;
}

/** `fetch()` for media references: remote URLs go to fetch, local paths are read from disk and
 *  answered as a Response (404 missing, 415 not a media file, 413 too large). */
export async function fetchMediaRef(ref: string): Promise<Response> {
  const path = localMediaPath(ref);
  if (path === null) return fetch(ref);
  const mime = MEDIA_MIME[extname(path).toLowerCase()];
  if (!mime) return new Response(null, { status: 415 });
  try {
    const st = await stat(path);
    if (!st.isFile()) return new Response(null, { status: 404 });
    if (st.size > MAX_LOCAL_BYTES) return new Response(null, { status: 413 });
    const buf = await readFile(path);
    return new Response(new Uint8Array(buf), { status: 200, headers: { 'content-type': mime } });
  } catch {
    return new Response(null, { status: 404 });
  }
}
