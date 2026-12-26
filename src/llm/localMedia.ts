import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';

// hermes forwards LOCAL cached paths for inbound media (same-box deployments), not URLs, and
// `fetch()` can't read a bare path — so every photo/doc from a hermes chat used to be dropped.
// This is the one door that lets the media fetchers read those files. Only whitelisted media and
// document extensions are read, so a stray path can never ship an arbitrary local secret to a
// model provider.

const MEDIA_MIME: Record<string, string> = {
  // Images
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.heic': 'image/heic', '.heif': 'image/heif', '.bmp': 'image/bmp',
  '.avif': 'image/avif', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  // Audio
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.aac': 'audio/aac', '.amr': 'audio/amr',
  '.caf': 'audio/x-caf', '.flac': 'audio/flac',
  // Video
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.3gp': 'video/3gpp',
  // Documents (PDF + plain text formats Convo decodes directly)
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.markdown': 'text/markdown', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.json': 'application/json', '.jsonl': 'application/x-ndjson', '.xml': 'application/xml',
  '.yaml': 'application/yaml', '.yml': 'application/yaml', '.log': 'text/plain',
  '.html': 'text/html', '.htm': 'text/html',
};

const MAX_LOCAL_BYTES = 50 * 1024 * 1024;
/** Bounded timeout for remote media fetches so a hanging CDN URL cannot wedge the chat lock. */
export const REMOTE_MEDIA_FETCH_TIMEOUT_MS = 25_000;

export interface FetchMediaRefOpts {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Test seam: override global fetch for remote URLs. */
  fetchFn?: typeof fetch;
}

/** Look up a whitelisted media/document MIME from a path or URL extension, or null if unknown. */
export function mimeFromExtension(pathOrUrl: string): string | null {
  const clean = pathOrUrl.split(/[?#]/)[0];
  const ext = extname(clean).toLowerCase();
  return ext ? (MEDIA_MIME[ext] ?? null) : null;
}

/** The filesystem path a media reference points at, or null when it is a remote URL. */
export function localMediaPath(ref: string): string | null {
  if (ref.startsWith('file://')) {
    try { return fileURLToPath(ref); } catch { return null; }
  }
  return ref.startsWith('/') || /^[A-Za-z]:[\\/]/.test(ref) ? ref : null;
}

/** `fetch()` for media references: remote URLs go to fetch with a hard timeout + caller signal,
 *  local paths are read from disk and answered as a Response (404 missing, 415 not a supported
 *  media/document file, 413 too large). */
export async function fetchMediaRef(ref: string, opts: FetchMediaRefOpts = {}): Promise<Response> {
  const path = localMediaPath(ref);
  if (path === null) {
    const fetchFn = opts.fetchFn ?? fetch;
    const timeoutMs = opts.timeoutMs ?? REMOTE_MEDIA_FETCH_TIMEOUT_MS;
    const ctl = new AbortController();
    const onCallerAbort = () => ctl.abort(opts.signal?.reason);
    if (opts.signal?.aborted) {
      ctl.abort(opts.signal.reason);
    } else if (opts.signal) {
      opts.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = timeoutMs > 0 ? setTimeout(() => ctl.abort(new Error(`media fetch timed out after ${timeoutMs}ms`)), timeoutMs) : undefined;
    (timer as { unref?: () => void } | undefined)?.unref?.();
    try {
      return await fetchFn(ref, { signal: ctl.signal });
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onCallerAbort);
    }
  }
  if (opts.signal?.aborted) {
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new DOMException('Aborted', 'AbortError');
  }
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
