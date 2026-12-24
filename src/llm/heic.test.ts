// HEIC/HEIF detection and conversion for provider-native image blocks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { convertHeicToJpeg, isHeicMime, looksLikeHeic, normalizeImageForModel } from './heic.js';

const HEIC = readFileSync('src/llm/testdata/tiny.heic');

test('HEIC mime family and ISO-BMFF brand sniffing', () => {
  assert.equal(isHeicMime('image/heic'), true);
  assert.equal(isHeicMime('image/heif'), true);
  assert.equal(isHeicMime('IMAGE/HEIC; charset=binary'), true, 'mime parameters are stripped');
  assert.equal(isHeicMime('image/jpeg'), false);
  assert.equal(looksLikeHeic(HEIC), true);
  assert.equal(looksLikeHeic(Buffer.from('not a heic image')), false);
});

test('a HEIC buffer converts to a JPEG every provider accepts', async () => {
  const jpeg = await convertHeicToJpeg(HEIC);
  assert.ok(jpeg.length > 0);
  assert.equal(jpeg[0], 0xff);
  assert.equal(jpeg[1], 0xd8);
  const norm = await normalizeImageForModel(HEIC, 'image/heic');
  assert.equal(norm.mime, 'image/jpeg');
  assert.equal(norm.converted, true);
  assert.equal(norm.buffer[0], 0xff);
});

test('a non-HEIC image passes through untouched', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  const out = await normalizeImageForModel(jpeg, 'image/jpeg');
  assert.equal(out.buffer, jpeg);
  assert.equal(out.mime, 'image/jpeg');
  assert.equal(out.converted, false);
});
