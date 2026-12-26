// Media route planner: which lane/model a media turn runs on, and what each lane can ingest.
process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LANE_MEDIA_CAPABILITIES, resolveMediaRoute, mediaModelFor, mediaRequestRoute, looksMultimodal,
} from './mediaRoute.js';
import type { LlmProvider } from './types.js';

const primary = (provider: LlmProvider, model: string) => ({ provider, model });
const can = (providers: LlmProvider[]) => (p: LlmProvider) => providers.includes(p);
const none = () => false;

test('lane capability matrix: Anthropic images/PDFs, OpenRouter all, OpenAI images', () => {
  assert.deepEqual(LANE_MEDIA_CAPABILITIES.anthropic, { image: true, audio: false, video: false, document: true });
  assert.deepEqual(LANE_MEDIA_CAPABILITIES.openrouter, { image: true, audio: true, video: true, document: true });
  assert.deepEqual(LANE_MEDIA_CAPABILITIES.openai, { image: true, audio: false, video: false, document: false });
});

test('an image on an Anthropic primary stays on the primary lane and model', () => {
  const r = resolveMediaRoute({
    kinds: ['image'], primary: primary('anthropic', 'claude-sonnet-5'),
    env: {}, configured: none,
  });
  assert.equal(r.provider, 'anthropic');
  assert.equal(r.model, 'claude-sonnet-5');
  assert.equal(r.changed, false);
  assert.equal(r.reason, 'primary-lane');
  assert.equal(r.capabilities.image, true);
});

test('an audio/video turn routes to OpenRouter with the multimodal media model', () => {
  for (const kind of ['audio', 'video'] as const) {
    const r = resolveMediaRoute({
      kinds: [kind], primary: primary('anthropic', 'claude-sonnet-5'),
      env: {}, configured: can(['anthropic', 'openrouter']),
    });
    assert.equal(r.provider, 'openrouter', `${kind} needs the OpenRouter media lane`);
    assert.equal(r.model, 'google/gemini-3.6-flash:nitro');
    assert.equal(r.changed, true);
    assert.equal(r.reason, 'media-lane');
  }
});

test('a configured OpenRouter primary with a text-only slug swaps in the media model only', () => {
  const r = resolveMediaRoute({
    kinds: ['image'], primary: primary('openrouter', 'deepseek/deepseek-v4-flash'),
    env: {}, configured: can(['openrouter']),
  });
  assert.equal(r.provider, 'openrouter');
  assert.equal(r.model, 'google/gemini-3.6-flash:nitro');
  assert.equal(r.reason, 'media-model');
  // The Anthropic fallback gets its own media-capable slug, never the OpenRouter one.
  assert.equal(r.models.anthropic, 'claude-sonnet-5');
  assert.equal(r.models.openrouter, 'google/gemini-3.6-flash:nitro');
});

test('an already-multimodal OpenRouter primary keeps its slug for an image turn', () => {
  const r = resolveMediaRoute({
    kinds: ['image'], primary: primary('openrouter', 'openai/gpt-5.6-luna:nitro'),
    env: {}, configured: can(['openrouter']),
  });
  assert.equal(r.provider, 'openrouter');
  assert.equal(r.model, 'openai/gpt-5.6-luna:nitro');
  assert.equal(r.reason, 'primary-lane');
  assert.equal(r.changed, false);
});

test('an unconfigured OpenRouter lane is not chosen when another lane has a key', () => {
  const r = resolveMediaRoute({
    kinds: ['video'], primary: primary('anthropic', 'claude-sonnet-5'),
    env: {}, configured: can(['anthropic']),
  });
  assert.equal(r.provider, 'anthropic');
  assert.equal(r.capabilities.video, false, 'the planner leaves video unviewable rather than routing to a keyless lane');
});

test('with no lane configured at all, planning is by capability (test/injected-call path)', () => {
  const r = resolveMediaRoute({
    kinds: ['video'], primary: primary('anthropic', 'claude-sonnet-5'),
    env: {}, configured: none,
  });
  assert.equal(r.provider, 'openrouter');
  assert.equal(r.capabilities.video, true);
});

test('CONVO_MEDIA_PROVIDER forces the lane, and the model env overrides per lane', () => {
  const r = resolveMediaRoute({
    kinds: ['image'], primary: primary('anthropic', 'claude-sonnet-5'),
    env: { CONVO_MEDIA_PROVIDER: 'openai', CONVO_MEDIA_MODEL_OPENAI: 'gpt-4o-vision' },
    configured: can(['anthropic']),
  });
  assert.equal(r.provider, 'openai');
  assert.equal(r.model, 'gpt-4o-vision');
  assert.equal(r.reason, 'explicit-lane');
});

test('a media model env set to inherit keeps the primary model on that lane', () => {
  const r = resolveMediaRoute({
    kinds: ['image'], primary: primary('openrouter', 'deepseek/deepseek-v4-flash'),
    env: { CONVO_MEDIA_MODEL_OPENROUTER: 'inherit' }, configured: can(['openrouter']),
  });
  assert.equal(r.provider, 'openrouter');
  assert.equal(r.model, 'deepseek/deepseek-v4-flash');
});

test('mediaModelFor: Anthropic and OpenAI follow the primary on their lane; OpenRouter defaults to Gemini', () => {
  const p = primary('anthropic', 'claude-sonnet-5');
  assert.equal(mediaModelFor('anthropic', ['image'], p, {}), 'claude-sonnet-5');
  assert.equal(mediaModelFor('openai', ['image'], p, {}), 'gpt-5.6-luna');
  assert.equal(mediaModelFor('openrouter', ['video'], p, {}), 'google/gemini-3.6-flash:nitro');
  assert.equal(looksMultimodal('google/gemini-2.5-flash'), true);
  assert.equal(looksMultimodal('deepseek/deepseek-v4-flash'), false);
});

test('mediaRequestRoute carries per-lane models and allows document fallback', () => {
  const r = resolveMediaRoute({
    kinds: ['image'], primary: primary('anthropic', 'claude-sonnet-5'),
    env: {}, configured: can(['anthropic', 'openrouter']),
  });
  const q = mediaRequestRoute(r);
  assert.equal(q.providerOverride, 'anthropic');
  assert.equal(q.modelOverride, 'claude-sonnet-5');
  assert.equal(q.modelOverrides.openrouter, 'google/gemini-3.6-flash:nitro');
  assert.equal(q.allowDocumentFallback, true);
});

test('an unconfigured primary lane never wins over a configured lane', () => {
  // Keyless openrouter primary on an Anthropic-only box must pick anthropic (leaving video
  // honestly unviewable) rather than attaching video on a keyless lane whose fallback is blocked.
  const vid = resolveMediaRoute({
    kinds: ['video'], primary: primary('openrouter', 'deepseek/deepseek-v4-flash'),
    env: {}, configured: can(['anthropic']),
  });
  assert.equal(vid.provider, 'anthropic');
  assert.equal(vid.capabilities.video, false);

  // Keyless anthropic primary on an OpenRouter-only box routes straight to openrouter.
  const img = resolveMediaRoute({
    kinds: ['image'], primary: primary('anthropic', 'claude-sonnet-5'),
    env: {}, configured: can(['openrouter']),
  });
  assert.equal(img.provider, 'openrouter');
  assert.equal(img.model, 'google/gemini-3.6-flash:nitro');
});

test('a text-only openai-compatible host model does not claim vision unless overridden', () => {
  // Host engine running deepseek-chat on openai lane with anthropic available → route image to anthropic.
  const switched = resolveMediaRoute({
    kinds: ['image'], primary: primary('openai', 'deepseek-chat'),
    env: {}, configured: can(['openai', 'anthropic']),
  });
  assert.equal(switched.provider, 'anthropic');
  assert.equal(switched.capabilities.image, true);

  // Only text-only openai lane configured → honest image: false instead of 400ing the host endpoint.
  const onlyText = resolveMediaRoute({
    kinds: ['image'], primary: primary('openai', 'deepseek-chat'),
    env: {}, configured: can(['openai']),
  });
  assert.equal(onlyText.provider, 'openai');
  assert.equal(onlyText.capabilities.image, false);

  // Explicit CONVO_MEDIA_MODEL_OPENAI override restores vision capability on the openai lane.
  const pinned = resolveMediaRoute({
    kinds: ['image'], primary: primary('openai', 'deepseek-chat'),
    env: { CONVO_MEDIA_MODEL_OPENAI: 'gpt-4o' }, configured: can(['openai']),
  });
  assert.equal(pinned.provider, 'openai');
  assert.equal(pinned.model, 'gpt-4o');
  assert.equal(pinned.capabilities.image, true);
});
