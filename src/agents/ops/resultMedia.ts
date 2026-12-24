// Result media — media files the ENGINE produced during a delegated look (image_generate, TTS, a
// screenshot, a chart, a generated document) come back embedded in its final text. Which shape
// depends on the transport Irises used:
//   - /v1/chat/completions: hermes's api_server resolves its own `MEDIA:<image path>` tags into
//     inline `![image](data:image/png;base64,...)` markdown (non-image MEDIA tags stay literal);
//   - /v1/runs (the default): hermes intercepts nothing, so a raw `MEDIA:/abs/path.ext` tag or a
//     plain absolute path stays in the result text;
//   - any engine can also put a remote image markdown `![alt](https://...)` in its answer.
// Plus hermes's delivery directives `[[audio_as_voice]]` / `[[as_document]]`, which are carried onto
// the media items (never spoken) so the bridge sends them the way the engine asked.
// Either way it must never reach the composer prompt or a bubble (megabytes of base64, or a literal
// host path read aloud). Split it out here: text stays the answer, files become attachments.

export interface ResultMedia {
  url: string;
  alt?: string;
  /** hermes `[[as_document]]`: send even an image/audio/video as a file attachment. */
  as_document?: true;
  /** hermes `[[audio_as_voice]]`: audio should arrive as a voice note. */
  voice?: true;
}

// Deliverable extension families (mirrors hermes's MEDIA_DELIVERY_EXTS), grouped so plain-path
// detection can stay conservative around documents.
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'svg'];
const VIDEO_EXTS = ['mp4', 'mov', 'avi', 'mkv', 'webm', '3gp'];
const AUDIO_EXTS = ['mp3', 'm2a', 'wav', 'ogg', 'opus', 'm4a', 'flac'];
const DOC_EXTS = [
  'pdf', 'doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'epub', 'xls', 'xlsx', 'ods', 'csv', 'tsv',
  'json', 'xml', 'yaml', 'yml', 'kmz', 'kml', 'geojson', 'gpx', 'ppt', 'pptx', 'odp', 'key',
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'apk', 'ipa', 'html', 'htm',
];
const IMAGE_SET = new Set(IMAGE_EXTS);
const VIDEO_SET = new Set(VIDEO_EXTS);
const AUDIO_SET = new Set(AUDIO_EXTS);
const ALL_SET = new Set([...IMAGE_EXTS, ...VIDEO_EXTS, ...AUDIO_EXTS, ...DOC_EXTS]);
const EXT_ALT = [...ALL_SET].sort((a, b) => b.length - a.length).join('|');

const PATH_PREFIX = '(?:~\\/|\\/|[A-Za-z]:[/\\\\])';

// `![alt](data:image/...;base64,...)` or `![alt](http(s)://...)`. Base64 uses the standard alphabet
// (no whitespace, no parens); an http URL ends at whitespace or a closing paren.
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\((data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+|https?:\/\/[^\s()]+)\)/gi;

// Explicit hermes `MEDIA:<path>` tags — any extension (hermes delivers extensionless files too).
// Quoted/backticked form allows spaces; bare form stops at whitespace and trailing punctuation.
const MEDIA_QUOTED_RE = /MEDIA:\s*(?:`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)')/gi;
const MEDIA_BARE_RE = new RegExp(`MEDIA:\\s*(${PATH_PREFIX}[^\\s\`"'<>|]+)`, 'gi');

// A document path standing alone on its own line (quotes/backticks and spaces allowed).
const DOC_LINE_RE = new RegExp(
  `^[ \\t]*[\`"']?(${PATH_PREFIX}[^\\n]*?\\.(?:${EXT_ALT}))[\`"']?[ \\t]*$`, 'gim',
);

// A quoted/backticked absolute path inside prose (allows spaces inside the quotes).
const QUOTED_PATH_RE = new RegExp(`([\`"'])(${PATH_PREFIX}[^\`"'\\n]*?\\.(?:${EXT_ALT}))\\1`, 'gi');

// A bare absolute path token (whitespace/quotes/parens bounded, never inside a URL).
const BARE_PATH_RE = new RegExp(
  `(^|[\\s("'\`\\[])((?:${PATH_PREFIX})[^\\s"'\`()<>]*?\\.(?:${EXT_ALT}))(?=$|[\\s)"'\`\\].,;:])`,
  'gi',
);

const DIRECTIVE_RE = /\[\[(?:audio_as_voice|as_document)\]\]/gi;

function extOf(path: string): string {
  const clean = path.split(/[?#]/)[0].toLowerCase();
  const base = clean.slice(Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\')) + 1);
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1) : '';
}

// Inline prose paths to documents are the one loose shape: a model answer mentions a file path in
// passing ("I checked /Users/me/.hermes/config.yaml"). Only lift one when it sits somewhere a
// user-visible deliverable lives and is not inside a hidden directory; explicit MEDIA tags and
// standalone lines stay unrestricted (the bridge still validates the real path before sending).
const DOC_ROOT_RE = new RegExp(
  '^(?:~[\\\\/](?:Downloads|Documents|Desktop|Pictures|Movies|Music)[\\\\/]' +
  `|/(?:Users|home)/[^/]+/(?:Downloads|Documents|Desktop|Pictures|Movies|Music)/` +
  '|/(?:private/)?tmp/' +
  '|/(?:private/)?var/folders/' +
  '|[A-Za-z]:[\\\\/]Users[\\\\/][^\\\\/]+[\\\\/](?:Downloads|Documents|Desktop)[\\\\/])',
);

// Prose media paths are allowed the same user-visible roots plus hermes's own cache/output dirs
// (where screenshots / generated images live). A path mentioned in passing inside a project tree
// is NOT lifted — in a group chat that could post a file the answer only referred to.
const MEDIA_ROOT_RE = new RegExp(
  '^(?:~[\\\\/](?:Downloads|Documents|Desktop|Pictures|Movies|Music|\\.hermes|\\.openclaw)[\\\\/]' +
  `|/(?:Users|home)/[^/]+/(?:Downloads|Documents|Desktop|Pictures|Movies|Music|\\.hermes|\\.openclaw)/` +
  '|/(?:private/)?tmp/' +
  '|/(?:private/)?var/folders/' +
  '|[A-Za-z]:[\\\\/]Users[\\\\/][^\\\\/]+[\\\\/](?:Downloads|Documents|Desktop|\\.hermes)[\\\\/])',
);

function hasHiddenSegment(path: string, allowHermesCache: boolean): boolean {
  return path.split(/[\\/]+/).some((s) => {
    if (!s.startsWith('.') || s === '.' || s === '..') return false;
    return !(allowHermesCache && (s === '.hermes' || s === '.openclaw'));
  });
}

function safeInlineDocPath(path: string): boolean {
  return !hasHiddenSegment(path, false) && DOC_ROOT_RE.test(path);
}

function safeInlineMediaPath(path: string): boolean {
  return !hasHiddenSegment(path, true) && MEDIA_ROOT_RE.test(path);
}

function isDeliverableExtension(path: string): boolean {
  return ALL_SET.has(extOf(path));
}

function isAudioUrl(url: string): boolean {
  return /^data:audio\//i.test(url) || AUDIO_SET.has(extOf(url));
}

/** Blank out fenced code blocks so example tags inside them don't match. Length-preserving
 *  (newlines kept) so regex offsets line up with the original text. */
function maskFences(text: string): string {
  const chars = text.split('');
  for (const re of [/```[\s\S]*?```/g, /~~~[\s\S]*?~~~/g]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      for (let i = m.index; i < m.index + m[0].length; i++) {
        if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
      }
    }
  }
  return chars.join('');
}

export function splitResultMedia(text: string): { text: string; media: ResultMedia[] } {
  if (!text) return { text, media: [] };
  const voiceDirective = /\[\[audio_as_voice\]\]/i.test(text);
  const documentDirective = /\[\[as_document\]\]/i.test(text);
  const fenceMasked = maskFences(text);

  const media: ResultMedia[] = [];
  const seen = new Set<string>();
  type Range = { start: number; end: number };
  const ranges: Range[] = [];

  const add = (url: string, alt: string | undefined, start: number, end: number, context: 'tag' | 'line' | 'prose' | 'md'): void => {
    const cleanUrl = url.trim().replace(/[.,;:)\]}]+$/, '');
    if (!cleanUrl) return;
    // Prose-only paths must look like a harmless deliverable location (see safeInline*Path);
    // explicit MEDIA tags and standalone lines stay unrestricted (the bridge validates those).
    const ext = extOf(cleanUrl);
    if (context === 'prose') {
      if (!ext || !isDeliverableExtension(cleanUrl)) return;
      const mediaExt = IMAGE_SET.has(ext) || VIDEO_SET.has(ext) || AUDIO_SET.has(ext);
      if (mediaExt ? !safeInlineMediaPath(cleanUrl) : !safeInlineDocPath(cleanUrl)) return;
    }
    if (!cleanUrl || seen.has(cleanUrl)) return;
    seen.add(cleanUrl);
    const cleanAlt = String(alt ?? '').trim();
    const item: ResultMedia = { url: cleanUrl };
    // hermes writes alt="image" on every resolved MEDIA tag; that is not a caption worth passing on.
    if (cleanAlt && cleanAlt.toLowerCase() !== 'image') item.alt = cleanAlt;
    if (documentDirective) item.as_document = true;
    if (voiceDirective && isAudioUrl(cleanUrl)) item.voice = true;
    media.push(item);
    ranges.push({ start, end });
  };

  // Inline code spans are handled first, then blanked so the prose regexes never re-match inside
  // them: a span holding `MEDIA:<path>` (the way models format a tag) is a real tag; a span that
  // IS an absolute media path is a real path; any other code is an example, not a delivery.
  const chars = fenceMasked.split('');
  const blank = (start: number, end: number): void => {
    for (let i = start; i < end; i++) if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
  };
  const pathPrefixRe = new RegExp(`^${PATH_PREFIX}`);
  const inlineRe = /`([^`\n]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = inlineRe.exec(fenceMasked)) !== null) {
    const inner = m[1].trim();
    const before = fenceMasked.slice(Math.max(0, m.index - 24), m.index);
    const prefix = /MEDIA:\s*$/i.exec(before);
    const start = prefix ? m.index - prefix[0].length : m.index;
    const tagged = /^MEDIA:\s*([\s\S]+)$/i.exec(inner);
    if (tagged) {
      const path = tagged[1].trim().replace(/^[`"']+|[`"']+$/g, '');
      if (pathPrefixRe.test(path)) add(path, undefined, start, m.index + m[0].length, 'tag');
    } else if (prefix && pathPrefixRe.test(inner)) {
      // MEDIA:`/path with spaces.pdf` — the prefix sits just before the code span.
      add(inner, undefined, start, m.index + m[0].length, 'tag');
    } else if (pathPrefixRe.test(inner) && ALL_SET.has(extOf(inner))) {
      add(inner, undefined, start, m.index + m[0].length, 'prose');
    }
    blank(start, m.index + m[0].length);
  }
  const masked = chars.join('');

  // Every remaining pattern runs against the masked copy; offsets are identical to the original.
  MARKDOWN_IMAGE_RE.lastIndex = 0;
  while ((m = MARKDOWN_IMAGE_RE.exec(masked)) !== null) {
    add(m[2], m[1], m.index, m.index + m[0].length, 'md');
  }
  MEDIA_QUOTED_RE.lastIndex = 0;
  while ((m = MEDIA_QUOTED_RE.exec(masked)) !== null) {
    add(m[1] ?? m[2] ?? m[3] ?? '', undefined, m.index, m.index + m[0].length, 'tag');
  }
  MEDIA_BARE_RE.lastIndex = 0;
  while ((m = MEDIA_BARE_RE.exec(masked)) !== null) {
    add(m[1], undefined, m.index, m.index + m[0].length, 'tag');
  }
  DOC_LINE_RE.lastIndex = 0;
  while ((m = DOC_LINE_RE.exec(masked)) !== null) {
    add(m[1], undefined, m.index, m.index + m[0].length, 'line');
  }
  QUOTED_PATH_RE.lastIndex = 0;
  while ((m = QUOTED_PATH_RE.exec(masked)) !== null) {
    add(m[2], undefined, m.index, m.index + m[0].length, 'prose');
  }
  BARE_PATH_RE.lastIndex = 0;
  while ((m = BARE_PATH_RE.exec(masked)) !== null) {
    const start = m.index + m[1].length;
    const end = m.index + m[0].length;
    add(m[2], undefined, start, end, 'prose');
  }

  const hasDirective = voiceDirective || documentDirective;
  if (!media.length && !hasDirective) return { text, media: [] };

  // Strip every matched range from the ORIGINAL text (overlaps merged), then the directives.
  let stripped = text;
  if (ranges.length) {
    const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: Range[] = [];
    for (const r of sorted) {
      const last = merged[merged.length - 1];
      if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
      else merged.push({ ...r });
    }
    let out = '';
    let pos = 0;
    for (const r of merged) {
      if (r.start > pos) out += text.slice(pos, r.start);
      pos = Math.max(pos, r.end);
    }
    out += text.slice(pos);
    stripped = out;
  }
  stripped = stripped.replace(DIRECTIVE_RE, '');
  if (media.length || hasDirective) {
    stripped = stripped
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  return { text: stripped, media };
}
