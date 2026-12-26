import { getPreference, setPreference } from '../../db/repositories/memory.js';
import { hasMedia, type IncomingMedia } from '../../webhook/types.js';

// Prior-media recall. Conversation history is text-only, so when a text follow-up needs RAW detail
// from an earlier image/video/voice memo/document ("zoom into the corner", "read the 3rd line"),
// Convo now re-attaches the stashed file NATIVELY when the message refers back to it (see
// decideMediaRecall below). A deeper look that needs the engine's tools still rides
// delegate_to_ops with media_scope="earlier". The media (URLs + mimeTypes only) lives in a durable
// per-handle pref, mirroring `recent_research`.
//
// This is the cross-turn half of the attachment state machine:
//   current   — media arrived on THIS turn, attach directly
//   recalled  — no current media, the stash is fresh and the message points back at it → re-attach
//   expired   — the message points back, but the stash is past TTL → answer honestly, ask resend
//   none      — no current media and no reference to an earlier one (nothing attached)

// How long after the user SENT media we can still re-attach it. Past this we ask them to resend.
// NOTE: engine/CDN media URLs are short-lived, so even inside this window a re-fetch can fail (the engine then
// reports it couldn't open the file); guaranteeing the full day would require storing the bytes.
export const MEDIA_RECALL_TTL_MS = Number(process.env.MEDIA_RECALL_TTL_MS || 24 * 60 * 60 * 1000);

/** How long after media arrived an ordinary follow-up question (one with no explicit "that photo"
 *  wording) still automatically refreshes the attachment. Short on purpose: a same-thread question
 *  moments after the file is about the file; a question half an hour later is usually about
 *  something else and re-sending an image would just cost tokens. Env-overridable for tests. */
export const MEDIA_ACTIVE_CONTEXT_MS = Number(process.env.MEDIA_ACTIVE_CONTEXT_MS || 5 * 60 * 1000);

const RECENT_MEDIA_PREF = 'recent_media';

interface StoredRecentMedia {
  chatId: string;       // scope recall to the same conversation
  media: IncomingMedia; // URLs + mimeTypes only (small)
  at: number;           // epoch ms the media was received
}

/** True when a media bag holds at least one non-audio item (photo, video, or document). */
export function hasNonAudioMedia(media: IncomingMedia): boolean {
  return media.images.length > 0 || media.video.length > 0 || media.docs.length > 0;
}

/** Stash the media from a fresh media turn so a later text follow-up can recall it.
 *  Protects an existing still-fresh non-audio stash (photo/video/document) from being clobbered by
 *  a pure-audio voice memo (e.g. the user sending a voice note to ask about the photo they just
 *  sent). */
export async function rememberMedia(handle: string, chatId: string, media: IncomingMedia): Promise<void> {
  try {
    if (!hasNonAudioMedia(media) && media.audio.length > 0) {
      const existing = await recallMedia(handle, chatId);
      if (existing && hasNonAudioMedia(existing.media) && Date.now() - existing.at <= MEDIA_RECALL_TTL_MS) {
        return;
      }
    }
    const value: StoredRecentMedia = { chatId, media, at: Date.now() };
    await setPreference(handle, RECENT_MEDIA_PREF, value);
  } catch (err) {
    console.error('[mediaRecall] rememberMedia failed', err);
  }
}

/** The most recent media stashed for this handle+chat, or null (none / different chat / no media). */
export async function recallMedia(handle: string, chatId: string): Promise<{ media: IncomingMedia; at: number } | null> {
  const rec = await getPreference<StoredRecentMedia>(handle, RECENT_MEDIA_PREF);
  if (!rec || rec.chatId !== chatId || !rec.media || !hasMedia(rec.media)) return null;
  return { media: rec.media, at: typeof rec.at === 'number' ? rec.at : 0 };
}

/** Human phrase for a media bag, e.g. "a photo", "a document + 2 photos". */
export function describeMedia(media: IncomingMedia): string {
  const bits: string[] = [];
  const n = (c: number, one: string, many: string) => (c === 1 ? one : `${c} ${many}`);
  if (media.images.length) bits.push(n(media.images.length, 'a photo', 'photos'));
  if (media.video.length) bits.push(n(media.video.length, 'a video', 'videos'));
  if (media.audio.length) bits.push(n(media.audio.length, 'a voice memo', 'voice memos'));
  if (media.docs.length) bits.push(n(media.docs.length, 'a document', 'documents'));
  return bits.join(' + ') || 'an attachment';
}

/** Human phrase for how long ago the media was sent, for the recall framing. */
export function describeAge(ageMs: number): string {
  const min = Math.round(ageMs / 60_000);
  if (min < 2) return 'moments ago';
  if (min < 60) return `about ${min} minutes ago`;
  const h = Math.round(min / 60);
  if (h < 24) return h === 1 ? 'about an hour ago' : `about ${h} hours ago`;
  return 'about a day ago';
}

/** How the turn's attachment context relates to the previous one. */
export type MediaRecallDecision = 'current' | 'recalled' | 'expired' | 'none';

// Explicit pointers at a file: "that photo", "the lease pdf", "the file from before", "zoom into
// the corner". A file noun with a determiner is the ordinary way people refer back to an
// attachment; generic "it" is intentionally NOT matched on its own, because it would drag an image
// into unrelated turns. Multilingual nouns cover common non-English references (Indonesian,
// Spanish/Portuguese, CJK) alongside the English fast path.
const EXPLICIT_MEDIA_REF = /\b(?:that|this|the|those|these|my|your|earlier|previous|last)\s+(?:photo|picture|pic|image|screenshot|snapshot|file|doc|document|pdf|video|clip|voice\s?memo|memo|audio|attachment|form|receipt|invoice|lease|contract|chart|slide|page)\b/i;
const MULTILINGUAL_MEDIA_REF = /(?:^|[\s,.;:!?¿¡"'()[\]])(?:foto|gambar|dokumen|rekaman|berkas|struk|nota|lampiran|imagen|archivo|documento|grabaci[oó]n|comprobante|写真|画像|ファイル|動画|書類|音声|사진|파일|영상|문서)(?:$|[\s,.;:!?¿¡"'()[\]])/iu;
const MEDIA_ACTION_REF = /\b(?:zoom(?:\s+in)?|crop|reread|re-read|read\s+(?:it|that|the\s+\w+)\s+again|look\s+(?:at\s+it\s+)?again|look\s+closer|check\s+(?:the|that)\s+(?:photo|picture|pic|image|doc|document|file|pdf|video|page)|from\s+(?:before|earlier|previously|last\s+time)|sent\s+(?:earlier|before|you)|the\s+one\s+(?:i|they)\s+sent|tadi|barusan|sebelumnya|baca\s+lagi|lihat\s+lagi|perbesar)\b/i;
// Pure acknowledgements and greetings are never a follow-up ask, even inside the active window.
const ACK_OR_GREETING = /^(?:ok(?:ay)?|oke|sip|makasih|terima\s+kasih|thanks?|thank\s+you|cool|nice|got\s+it|sure|yeah|yep|no|nope|lol|haha|wkwk+|hey|hi|hello|halo|hai|morning|pagi|good\s+(?:morning|night)|👍|❤️|🙏)[\s!.,😊🙂]*$/iu;
const QUESTION_START = /^(?:what|whats|what's|which|when|where|who|how|why|is|are|was|were|does|do|did|can|could|would|will|read|check|look|tell|zoom|crop|find|show|explain|summari[sz]e|transcribe)\b/i;
// A generic follow-up question inside the short active window still needs a pointer at the file or
// one of its figures — "what does it say?", "what was the total?" — so an unrelated question a few
// minutes later ("what time is dinner?") does not drag the image back into context.
const FOLLOW_UP_POINTER = /\b(?:it|its|this|that|these|those|the\s+(?:page|line|word|number|date|total|amount|name|address|signature|clause|corner|top|bottom|back|front|text)|itu|ini|nya|isinya|halaman|baris|angka|tanggal|totalnya|harganya|namanya|alamatnya)\b/i;
const ANY_QUESTION_MARK = /[?？¿]/;
const ASCII_ONLY = /^[\t\n\r\x20-\x7e’]*$/;

/** Does this text point back at an earlier attachment? PURE. Explicit references and media actions
 *  match at any age; an ordinary question only inside the short active window and only when it
 *  points at the attachment (or carries a non-ASCII script question where English regexes cannot
 *  read the pronoun, keeping recall language-agnostic inside the short active window). */
export function isMediaReference(text: string, ageMs: number, activeMs: number = MEDIA_ACTIVE_CONTEXT_MS): boolean {
  const t = (text || '').trim();
  if (!t) return false;
  if (EXPLICIT_MEDIA_REF.test(t) || MULTILINGUAL_MEDIA_REF.test(t) || MEDIA_ACTION_REF.test(t)) return true;
  if (ageMs < 0 || ageMs > activeMs) return false;
  if (ACK_OR_GREETING.test(t)) return false;
  if ((ANY_QUESTION_MARK.test(t) || QUESTION_START.test(t)) && FOLLOW_UP_POINTER.test(t)) return true;
  // Non-ASCII script follow-up question inside the short active window (e.g. Japanese/Korean/
  // Arabic/Cyrillic): the English pointer list cannot tokenize it, so a short question right after
  // sending media recalls the attachment rather than dropping it silently.
  if (!ASCII_ONLY.test(t) && ANY_QUESTION_MARK.test(t)) return true;
  return false;
}

/**
 * The cross-turn media state transition. PURE.
 *  - a current attachment always wins (`current`);
 *  - no stash, or a message that does not point back → `none`;
 *  - a reference inside TTL → `recalled` (the intake re-fetches and re-attaches the stashed file);
 *  - a reference past TTL → `expired` (honest note instead of a phantom attachment).
 */
export function decideMediaRecall(opts: {
  hasCurrentMedia: boolean;
  text: string;
  stashAgeMs: number | null;
  ttlMs?: number;
  activeMs?: number;
}): MediaRecallDecision {
  if (opts.hasCurrentMedia) return 'current';
  if (opts.stashAgeMs == null) return 'none';
  const ttl = opts.ttlMs ?? MEDIA_RECALL_TTL_MS;
  const active = opts.activeMs ?? MEDIA_ACTIVE_CONTEXT_MS;
  if (!isMediaReference(opts.text, opts.stashAgeMs, active)) return 'none';
  return opts.stashAgeMs <= ttl ? 'recalled' : 'expired';
}
