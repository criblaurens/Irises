import { test } from 'node:test';
import assert from 'node:assert/strict';
import { record, getTraces, clearTraces } from './trace.js';

// Regression: recorded payloads must be stored VERBATIM by default (DIAGNOSTICS_STR_CAP=0).
// The 8000-char truncation once applied here clipped long system prompts in the dashboard,
// which read as if the API had received a truncated prompt (it never did).
test('system prompts, responses and raw payloads are recorded verbatim by default', () => {
  clearTraces();
  const system = 'S'.repeat(50_000);
  const response = 'R'.repeat(20_000);
  const rawText = 'W'.repeat(30_000);
  record({
    type: 'llm', role: 'ops', label: 'ops:step0', chatId: 'c-trace-test',
    system, response, raw: { content: [{ type: 'text', text: rawText }] },
  });
  const ev = getTraces().at(-1)!;
  assert.equal(ev.system, system);
  assert.equal(ev.response, response);
  const raw = ev.raw as { content: Array<{ text: string }> };
  assert.equal(raw.content[0].text, rawText);
  assert.ok(!String(ev.system).includes('…[+'), 'no truncation marker expected');
  clearTraces();
});

test('binary base64 media payloads in messages and rawRequest are redacted while text stays verbatim', () => {
  clearTraces();
  const bigB64 = 'A'.repeat(20_000);
  const longText = 'T'.repeat(10_000);
  record({
    type: 'llm', role: 'convo', label: 'convo', chatId: 'c-media-trace',
    system: longText,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', url: `data:image/jpeg;base64,${bigB64}`, mimeType: 'image/jpeg' },
        { type: 'document', mediaType: 'application/pdf', data: bigB64 },
        { type: 'audio', mimeType: 'audio/mp4', data: bigB64, format: 'm4a' },
        { type: 'text', text: longText },
      ],
    }],
    rawRequest: {
      model: 'claude-sonnet-5',
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: bigB64 } },
          { type: 'input_audio', input_audio: { data: bigB64, format: 'm4a' } },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${bigB64}` } },
          { type: 'text', text: longText },
        ],
      }],
    },
    response: longText,
  });

  const ev = getTraces().at(-1)!;
  assert.equal(ev.system, longText, 'plain text system stays verbatim');
  assert.equal(ev.response, longText, 'plain text response stays verbatim');

  const serialized = JSON.stringify(ev);
  assert.ok(!serialized.includes(bigB64), 'no multi-KB base64 payload survives in the trace');
  assert.ok(serialized.includes('omitted 20000 chars'), 'data URL redaction preserves size metadata');
  assert.ok(serialized.includes('[base64 omitted: 20000 chars'), 'raw base64 field redaction preserves size metadata');
  assert.ok(serialized.includes(longText), 'text blocks inside messages/rawRequest stay verbatim');
  clearTraces();
});
