// Result media: hermes returns a produced file either as inline data-URL markdown (images, chat
// transport) or as a raw MEDIA:/abs/path tag / plain path (runs transport intercepts nothing;
// non-image files are never inlined anywhere). Directives ride onto the items. That payload must
// never reach the composer prompt or a bubble; these pin the split back into attachments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitResultMedia } from './resultMedia.js';

test('splitResultMedia lifts a hermes data-URL image off the text', () => {
  const raw = 'here it is\n\n![image](data:image/png;base64,iVBORw0KGgo=)\n\nhope you like it';
  const out = splitResultMedia(raw);
  assert.deepEqual(out.media, [{ url: 'data:image/png;base64,iVBORw0KGgo=' }]);
  assert.equal(out.text, 'here it is\n\nhope you like it');
});

test('splitResultMedia lifts a raw MEDIA:/abs image tag (the /v1/runs result shape)', () => {
  const raw = 'made it for you!\nMEDIA:/tmp/hermes/out/cat.png\nenjoy';
  const out = splitResultMedia(raw);
  assert.deepEqual(out.media, [{ url: '/tmp/hermes/out/cat.png' }]);
  assert.equal(out.text, 'made it for you!\n\nenjoy');
});

test('splitResultMedia lifts audio, video and document MEDIA tags and carries the voice directive', () => {
  const raw = 'here\nMEDIA:/tmp/voice.ogg\nMEDIA:/tmp/clip.mp4\nMEDIA:/tmp/report.pdf\n[[audio_as_voice]]\ndone';
  const out = splitResultMedia(raw);
  assert.deepEqual(out.media, [
    { url: '/tmp/voice.ogg', voice: true },
    { url: '/tmp/clip.mp4' },
    { url: '/tmp/report.pdf' },
  ]);
  assert.equal(out.text, 'here\n\ndone');
});

test('splitResultMedia carries as_document onto every item', () => {
  const out = splitResultMedia('MEDIA:/tmp/a.png\n[[as_document]]');
  assert.deepEqual(out.media, [{ url: '/tmp/a.png', as_document: true }]);
});

test('splitResultMedia lifts extensionless MEDIA files (hermes delivers those after validation)', () => {
  const out = splitResultMedia('config dump:\nMEDIA:/Users/riv/.hermes/notes/Caddyfile\ndone');
  assert.deepEqual(out.media, [{ url: '/Users/riv/.hermes/notes/Caddyfile' }]);
  assert.equal(out.text, 'config dump:\n\ndone');
});

test('splitResultMedia accepts quoted and spaced MEDIA paths and backticked MEDIA tags', () => {
  const raw = 'MEDIA:`/tmp/my pics/sunset.jpg` and `MEDIA:/tmp/a b.pdf` and MEDIA:/tmp/notes.xyz';
  const out = splitResultMedia(raw);
  assert.deepEqual(out.media, [
    { url: '/tmp/my pics/sunset.jpg' },
    { url: '/tmp/a b.pdf' },
    { url: '/tmp/notes.xyz' },
  ]);
  assert.equal(out.text, 'and and');
});

test('splitResultMedia lifts a bare absolute image path (runs transport after auto-append refusal)', () => {
  const raw = 'done — saved it at /Users/riv/.hermes/out/chart.png for you';
  const out = splitResultMedia(raw);
  assert.deepEqual(out.media, [{ url: '/Users/riv/.hermes/out/chart.png' }]);
  assert.equal(out.text, 'done — saved it at for you');
});

test('splitResultMedia lifts the CV-style inline document path under Downloads', () => {
  const raw = 'Newest CV in Downloads: /Users/rivianpratama/Downloads/Rivian_Pratama_CV_2026_Final.pdf — the newest one';
  const out = splitResultMedia(raw);
  assert.deepEqual(out.media, [{ url: '/Users/rivianpratama/Downloads/Rivian_Pratama_CV_2026_Final.pdf' }]);
  assert.equal(out.text, 'Newest CV in Downloads: — the newest one');
});

test('splitResultMedia rejects a prose media path inside a project tree, accepts Downloads/.hermes', () => {
  const proj = 'I read /Users/riv/secret-project/logo.png earlier';
  assert.deepEqual(splitResultMedia(proj), { text: proj, media: [] });
  const dl = splitResultMedia('saved to /Users/riv/Downloads/photo.png for you');
  assert.deepEqual(dl.media, [{ url: '/Users/riv/Downloads/photo.png' }]);
});

test('splitResultMedia ignores prose paths to hidden/config files and inside code fences', () => {
  const prose = 'I checked /Users/riv/.hermes/config.yaml and /Users/riv/project/config.yaml for you';
  assert.deepEqual(splitResultMedia(prose), { text: prose, media: [] });
  const fenced = 'example:\n```\nMEDIA:/tmp/example.png\n```\nthat is all';
  assert.deepEqual(splitResultMedia(fenced), { text: fenced, media: [] });
  const url = 'see https://x.test/a.png for details';
  assert.deepEqual(splitResultMedia(url), { text: url, media: [] });
});

test('splitResultMedia strips directives even when no media was extracted', () => {
  const out = splitResultMedia('just words [[audio_as_voice]] here');
  assert.deepEqual(out, { text: 'just words here', media: [] });
});

test('splitResultMedia leaves prose and non-image links untouched', () => {
  const raw = 'the price is [link](https://x.test/page) and that is it';
  assert.deepEqual(splitResultMedia(raw), { text: raw, media: [] });
});

test('splitResultMedia keeps a real alt as caption and an image-only result leaves empty text', () => {
  const out = splitResultMedia('![a sunset over cedar creek](https://x.test/sunset.png)');
  assert.deepEqual(out.media, [{ url: 'https://x.test/sunset.png', alt: 'a sunset over cedar creek' }]);
  assert.equal(out.text, '');
});

test('splitResultMedia lifts several images and ignores hermes generic "image" alt', () => {
  const raw = 'two of them\n![image](data:image/jpeg;base64,AAAA) ![image](data:image/png;base64,BBBB)';
  const out = splitResultMedia(raw);
  assert.deepEqual(out.media, [
    { url: 'data:image/jpeg;base64,AAAA' },
    { url: 'data:image/png;base64,BBBB' },
  ]);
  assert.equal(out.text, 'two of them');
});
