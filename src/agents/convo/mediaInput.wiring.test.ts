// Front-door wiring: a media turn reaches Convo's model as a native content block, and the
// attachment note says the file is in front of it rather than asking it to delegate. The kill
// switch restores the old text-only note + delegate path byte for byte.
process.env.TZ = 'UTC';
process.env.DATA_BACKEND = 'memory';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chat } from './client.js';
import { getConversation } from '../../state/conversation.js';
import { LiveTurn } from '../../state/liveTurn.js';
import { setReachJudgeForTests, clearReachClassifyCache } from './reachClassify.js';
import { emptyMedia, type IncomingMedia } from '../../webhook/types.js';
import type { ChatContext } from './shared.js';
import type { LlmRequest, LlmResult } from '../../llm/types.js';
import type { MediaIngestDeps } from './mediaInput.js';

const reply = (text: string): LlmResult => ({
  text: JSON.stringify({ confidence_level: 90, tool_calls: null, bubbles: [{ text, re: null }] }),
  toolCalls: [], stopReason: 'end_turn', truncated: false, provider: 'anthropic', model: 'test',
});

const ctx: ChatContext = {
  isGroupChat: false, participantNames: [], chatName: null, senderHandle: '+15557000001',
};

function imageMedia(): IncomingMedia {
  return { ...emptyMedia(), images: [{ url: 'test://receipt.png', mimeType: 'image/png', filename: 'receipt.png' }] };
}

function fakeDeps(): MediaIngestDeps {
  return {
    fetchMedia: async () => ({ ok: true, media: { base64: 'iVBORw0KGgo=', mime: 'image/png', bytes: 12 } }),
    transcribe: async () => null,
    recall: async () => null,
    env: {},
    configured: () => false,
  };
}

test('a photo arrives on Convo\'s message as a native image block with a direct-read note', async () => {
  const chatId = randomUUID();
  const seen: LlmRequest[] = [];
  const turn = new LiveTurn(ctx.senderHandle!);
  const res = await chat(chatId, 'what does this say', imageMedia(), { ...ctx, supersede: turn }, async req => {
    seen.push(req);
    return reply('it is a receipt for $42');
  }, fakeDeps());

  assert.match(res.text ?? '', /receipt for \$42/);
  const sent = seen[0];
  assert.ok(sent, 'the model call happened');
  const last = sent.messages[sent.messages.length - 1];
  assert.ok(Array.isArray(last.content), 'the user message carries block content');
  const blocks = last.content as Array<{ type: string; url?: string; text?: string }>;
  assert.equal(blocks[0].type, 'image');
  assert.match(blocks[0].url ?? '', /^data:image\/png;base64,/);
  const text = blocks.map(b => b.text ?? '').join('\n');
  assert.match(text, /what does this say/);
  assert.match(text, /\[they attached a photo/);
  assert.match(text, /in front of you now/);
  assert.doesNotMatch(text, /contents aren't unpacked/);
  assert.equal(sent.allowDocumentFallback, true, 'the media turn allows its document fallback');
  assert.ok(sent.providerOverride, 'the media route names a lane');

  // History stays text-only but remembers the attachment state for later turns.
  const history = await getConversation(chatId);
  const userRow = history.find(m => m.role === 'user');
  assert.match(userRow?.content ?? '', /\[they attached a photo/);
  assert.equal(userRow?.content.includes('data:image'), false, 'raw bytes are never written to history');
});

test('when deeper work needs the engine, the attached photo still rides the delegated task', async () => {
  const chatId = randomUUID();
  let seen: LlmRequest | undefined;
  const res = await chat(chatId, 'total these items', imageMedia(), ctx, async req => {
    seen = req;
    return {
      text: JSON.stringify({ confidence_level: 80, tool_calls: [{ name: 'delegate_to_ops', args: { kind: 'compute', request: 'sum the receipt items' } }], bubbles: [{ text: 'lemme add those up', re: null }] }),
      toolCalls: [{ name: 'delegate_to_ops', input: { kind: 'compute', request: 'sum the receipt items' } }],
      stopReason: 'end_turn', truncated: false, provider: 'anthropic', model: 'test',
    };
  }, fakeDeps());

  assert.ok(seen, 'Convo ran with the image in front of it');
  assert.ok(Array.isArray(seen!.messages[seen!.messages.length - 1].content), 'the native image block was sent');
  assert.ok(res.delegatedTask, 'the deeper look was delegated');
  assert.equal(res.delegatedTask!.media?.images.length, 1, 'the attachment was forwarded with the task');
  assert.equal(res.delegatedTask!.media?.images[0].url, 'test://receipt.png');
});

test('a media-grounded answer is not force-delegated by the reach judge', async () => {
  setReachJudgeForTests(() => 'reach');
  try {
    const chatId = randomUUID();
    let calls = 0;
    const res = await chat(chatId, 'what does this say', imageMedia(), ctx, async () => {
      calls++;
      return reply('it is a receipt for $42');
    }, fakeDeps());
    assert.match(res.text ?? '', /receipt for \$42/);
    assert.equal(calls, 1, 'the direct answer shipped; no forced-delegation outcome pass');
  } finally {
    setReachJudgeForTests(null);
    clearReachClassifyCache();
  }
});

test('CONVO_MEDIA_INPUT=off restores the old text note and the delegate path', async () => {
  process.env.CONVO_MEDIA_INPUT = 'off';
  try {
    const chatId = randomUUID();
    const seen: LlmRequest[] = [];
    let fetched = false;
    await chat(chatId, 'what does this say', imageMedia(), ctx, async req => {
      seen.push(req);
      return reply('one sec');
    }, {
      fetchMedia: async () => { fetched = true; return { ok: true, media: { base64: 'X', mime: 'image/png', bytes: 1 } }; },
      transcribe: async () => null, recall: async () => null, env: {}, configured: () => false,
    });
    assert.equal(fetched, false, 'the off path never enters multimodal intake');
    const last = seen[0].messages[seen[0].messages.length - 1];
    assert.equal(typeof last.content, 'string');
    assert.match(String(last.content), /open it with delegate_to_ops \(media_scope "this_turn"\)/);
    assert.equal(seen[0].providerOverride, undefined);
    assert.equal(seen[0].allowDocumentFallback, undefined);
  } finally {
    delete process.env.CONVO_MEDIA_INPUT;
  }
});
