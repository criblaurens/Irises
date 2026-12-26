process.env.DATA_BACKEND = 'memory';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rememberMedia, recallMedia, describeAge, describeMedia, decideMediaRecall, isMediaReference, MEDIA_ACTIVE_CONTEXT_MS, MEDIA_RECALL_TTL_MS } from './mediaRecall.js';
import type { IncomingMedia } from '../../webhook/types.js';

// Run on Windows via:  $env:TZ='UTC'; npx tsx --test src/agents/convo/mediaRecall.test.ts

function media(over: Partial<IncomingMedia> = {}): IncomingMedia {
  return { images: [], audio: [], video: [], docs: [], ...over };
}

test('remember/recall round-trips the stashed media for the same chat', async () => {
  const handle = `+1555${Math.floor(Math.random() * 9000000 + 1000000)}`;
  const chatId = randomUUID();
  const m = media({ images: [{ url: 'https://cdn/x.jpg', mimeType: 'image/jpeg' }] });
  await rememberMedia(handle, chatId, m);
  const got = await recallMedia(handle, chatId);
  assert.ok(got, 'stashed media is recalled');
  assert.equal(got!.media.images.length, 1);
  assert.equal(typeof got!.at, 'number');
});

test('recall is scoped to the same conversation', async () => {
  const handle = `+1555${Math.floor(Math.random() * 9000000 + 1000000)}`;
  const chatId = randomUUID();
  await rememberMedia(handle, chatId, media({ docs: [{ url: 'https://cdn/c.pdf', mimeType: 'application/pdf' }] }));
  assert.equal(await recallMedia(handle, randomUUID()), null, 'a different chat recalls nothing');
});

test('describeMedia names the mix', () => {
  assert.equal(describeMedia(media({ images: [{ url: 'a', mimeType: 'image/jpeg' }] })), 'a photo');
  assert.equal(describeMedia(media({ images: [{ url: 'a', mimeType: 'i' }, { url: 'b', mimeType: 'i' }] })), '2 photos');
  assert.equal(
    describeMedia(media({ images: [{ url: 'a', mimeType: 'i' }], docs: [{ url: 'd', mimeType: 'application/pdf' }] })),
    'a photo + a document',
  );
});

test('describeAge buckets minutes → hours → a day', () => {
  assert.equal(describeAge(30_000), 'moments ago');
  assert.equal(describeAge(20 * 60_000), 'about 20 minutes ago');
  assert.equal(describeAge(60 * 60_000), 'about an hour ago');
  assert.equal(describeAge(5 * 60 * 60_000), 'about 5 hours ago');
  assert.equal(describeAge(30 * 60 * 60_000), 'about a day ago');
});

test('media recall state machine: current wins, references recall inside TTL, stale references expire', () => {
  const now = Date.now();
  assert.equal(decideMediaRecall({ hasCurrentMedia: true, text: 'anything', stashAgeMs: null }), 'current');
  assert.equal(decideMediaRecall({ hasCurrentMedia: false, text: 'what does that photo say', stashAgeMs: 1000 }), 'recalled');
  assert.equal(decideMediaRecall({ hasCurrentMedia: false, text: 'what does that photo say', stashAgeMs: MEDIA_RECALL_TTL_MS + 1 }), 'expired');
  assert.equal(decideMediaRecall({ hasCurrentMedia: false, text: 'what time is dinner', stashAgeMs: 1000 }), 'none');
  assert.equal(decideMediaRecall({ hasCurrentMedia: false, text: 'what time is dinner', stashAgeMs: null }), 'none');
});

test('a plain follow-up question inside the active window refers back; an ack or a later question does not', () => {
  assert.equal(isMediaReference('what is the date on it?', 60_000), true);
  assert.equal(isMediaReference('thanks', 60_000), false);
  assert.equal(isMediaReference('what time is dinner?', MEDIA_ACTIVE_CONTEXT_MS + 1), false);
  assert.equal(isMediaReference('reread the doc i sent', MEDIA_ACTIVE_CONTEXT_MS + 1), true, 'explicit action references still resolve inside TTL');
  assert.equal(isMediaReference('hey', 60_000), false);
});

test('language-agnostic recall recognizes Indonesian, Spanish, and non-ASCII follow-ups', () => {
  assert.equal(isMediaReference('foto tadi isinya apa', MEDIA_ACTIVE_CONTEXT_MS + 60_000), true);
  assert.equal(isMediaReference('baca lagi struk barusan', MEDIA_ACTIVE_CONTEXT_MS + 60_000), true);
  assert.equal(isMediaReference('revisa el documento anterior', MEDIA_ACTIVE_CONTEXT_MS + 60_000), true);
  assert.equal(isMediaReference('これいくら？', 60_000), true, 'non-ASCII question inside active window recalls');
  assert.equal(isMediaReference('これいくら？', MEDIA_ACTIVE_CONTEXT_MS + 1), false, 'non-ASCII question past active window without media noun does not recall');
  assert.equal(isMediaReference('makasih', 60_000), false, 'Indonesian ack does not recall');
});

test('a pure-audio voice memo does not clobber a fresh stashed photo', async () => {
  const handle = `+1555${Math.floor(Math.random() * 9000000 + 1000000)}`;
  const chatId = randomUUID();
  await rememberMedia(handle, chatId, media({ images: [{ url: 'https://cdn/receipt.jpg', mimeType: 'image/jpeg' }] }));
  await rememberMedia(handle, chatId, media({ audio: [{ url: 'https://cdn/voice.ogg', mimeType: 'audio/ogg' }] }));
  const got = await recallMedia(handle, chatId);
  assert.ok(got);
  assert.equal(got!.media.images.length, 1, 'prior photo survives a voice-memo turn');
  assert.equal(got!.media.images[0].url, 'https://cdn/receipt.jpg');
});
