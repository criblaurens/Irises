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

function makeFtyp(major: string, compat: string[]): Buffer {
  const size = 16 + compat.length * 4;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write(major, 8, 'latin1');
  compat.forEach((b, i) => buf.write(b, 16 + i * 4, 'latin1'));
  return buf;
}

test('looksLikeHeic distinguishes AVIF (mif1+avif) from HEIC and inspects compatible brands', () => {
  assert.equal(looksLikeHeic(makeFtyp('mif1', ['mif1', 'avif', 'miaf'])), false, 'AVIF with mif1 major brand is NOT HEIC');
  assert.equal(looksLikeHeic(makeFtyp('avif', ['avif', 'mif1'])), false, 'AVIF major brand is NOT HEIC');
  assert.equal(looksLikeHeic(makeFtyp('miaf', ['miaf', 'heic'])), true, 'HEIC in compatible brands is detected');
  assert.equal(looksLikeHeic(makeFtyp('mif1', ['mif1', 'hevc'])), true, 'mif1 + hevc is HEIC');
  assert.equal(looksLikeHeic(makeFtyp('mif1', [])), true, 'bare mif1 without conflicting codec brand stays HEIF');
});

test('convertHeicToJpeg refuses inputs above the safe decode cap', async () => {
  await assert.rejects(() => convertHeicToJpeg(HEIC, 0.9, 100), /exceeds safe decode limit/);
});
