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

test('a media-grounded read stands down via the media-aware reach judge, while external reach still delegates with the photo', async () => {
  const seenOpts: Array<{ text: string; hasAttachedMedia?: boolean }> = [];
  setReachJudgeForTests((text, opts) => {
    seenOpts.push({ text, hasAttachedMedia: opts?.hasAttachedMedia });
    // Simulates the real media-aware judge: reading the attached photo is 'none', while asking
    // for current external pricing beyond the photo is 'reach'.
    if (opts?.hasAttachedMedia && /what does this say/i.test(text)) return 'none';
    return 'reach';
  });
  try {
    // 1. Reading the photo itself → judge sees hasAttachedMedia:true and says 'none' → direct answer ships.
    const chatId1 = randomUUID();
    let calls1 = 0;
    const res1 = await chat(chatId1, 'what does this say', imageMedia(), ctx, async () => {
      calls1++;
      return reply('it is a receipt for $42');
    }, fakeDeps());
    assert.match(res1.text ?? '', /receipt for \$42/);
    assert.equal(res1.delegatedTask, null);
    assert.equal(calls1, 1);
    assert.equal(seenOpts.at(-1)?.hasAttachedMedia, true);

    // 2. External reach ask beside a photo ("how much is this on Amazon right now") → judge says 'reach'
    //    → routing gate forces delegation AND attaches the photo to the forced task.
    const chatId2 = randomUUID();
    const res2 = await chat(chatId2, 'how much is this on Amazon right now', imageMedia(), ctx, async () => {
      return reply('probably around $50');
    }, fakeDeps());
    assert.ok(res2.delegatedTask, 'external reach beyond the photo still triggers the routing floor');
    assert.equal(res2.delegatedTask!.media?.images.length, 1, 'forced delegation carries the photo');

    // 3. A voice memo asking for live weather → hasAttachedMedia is FALSE (it is their spoken words),
    //    so the routing gate still catches it and forces delegation.
    const chatId3 = randomUUID();
    const voiceMedia: IncomingMedia = { ...emptyMedia(), audio: [{ url: 'test://memo.ogg', mimeType: 'audio/ogg' }] };
    const res3 = await chat(chatId3, '', voiceMedia, ctx, async () => {
      return reply('probably sunny');
    }, {
      ...fakeDeps(),
      fetchMedia: async () => ({ ok: true, media: { base64: 'AAA=', mime: 'audio/ogg', bytes: 2 } }),
      transcribe: async () => 'what is the weather in Tokyo right now',
    });
    assert.equal(seenOpts.at(-1)?.hasAttachedMedia, false, 'voice memo transcript does not disable reach');
    assert.ok(res3.delegatedTask, 'voice memo asking for live weather still triggers the routing floor');
  } finally {
    setReachJudgeForTests(null);
    clearReachClassifyCache();
  }
});

test('delegating with media_scope "this_turn" on a recalled-media turn still forwards the recalled file', async () => {
  const chatId = randomUUID();
  const handle = `+1555700${Math.floor(Math.random() * 9000 + 1000)}`;
  const c: ChatContext = { ...ctx, senderHandle: handle };
  // Turn 1: send a photo (stashed by rememberMedia).
  await chat(chatId, 'check this out', imageMedia(), c, async () => reply('nice receipt'), fakeDeps());

  // Turn 2: refer back to the photo and delegate with media_scope "this_turn".
  const res = await chat(chatId, 'check the price on that photo online', emptyMedia(), c, async () => ({
    text: JSON.stringify({
      confidence_level: 85,
      tool_calls: [{ name: 'delegate_to_ops', args: { kind: 'web_research', media_scope: 'this_turn', request: 'check the receipt price online' } }],
      bubbles: [{ text: 'lemme check that', re: null }],
    }),
    toolCalls: [{ name: 'delegate_to_ops', input: { kind: 'web_research', media_scope: 'this_turn', request: 'check the receipt price online' } }],
    stopReason: 'end_turn', truncated: false, provider: 'anthropic', model: 'test',
  }), {
    fetchMedia: async () => ({ ok: true, media: { base64: 'iVBORw0KGgo=', mime: 'image/png', bytes: 12 } }),
    transcribe: async () => null,
    env: {},
    configured: () => false,
  });

  assert.ok(res.delegatedTask, 'delegation ran');
  assert.equal(res.delegatedTask!.media?.images.length, 1, 'recalled photo rides along even when media_scope is this_turn');
  assert.equal(res.delegatedTask!.media?.images[0].url, 'test://receipt.png');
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
