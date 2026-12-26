// Which lane/model answers a turn that carries media, and what each lane can actually ingest.
//
// Convo is one voice, not one model. A turn with only text runs on the configured Convo lane;
// a turn that carries an image, audio, video or PDF needs a lane and a model that can *natively*
// read those blocks. This module owns that decision as a pure function so the media intake
// (agents/convo/mediaInput.ts) and the tests share one truth:
//
//   Anthropic  images + PDFs           (no audio, no video)
//   OpenRouter images + audio + video + PDFs (the media model is the flash-tier multimodal slug)
//   OpenAI     images (the generic OpenAI-compatible lane sends no file/audio/video parts)
//
// The route is only an *override* over the configured Convo lane: when the primary lane already
// covers every media kind present, the run stays on the primary provider and keeps its model
// (unless the current OpenRouter slug is a text-only one, in which case the known media slug is
// substituted for that turn). A different provider is only chosen when it is configured, or when
// the operator explicitly pinned CONVO_MEDIA_PROVIDER. No provider is invented out of thin air.
//
// Env knobs (all optional; operator overrides are read at call time):
//   CONVO_MEDIA_PROVIDER            anthropic | openrouter | openai — force the media turn's lane
//   CONVO_MEDIA_MODEL               Anthropic media model   (default: primary Convo model on the lane)
//   CONVO_MEDIA_MODEL_OPENROUTER    OpenRouter media model  (default: google/gemini-3.6-flash:nitro)
//   CONVO_MEDIA_MODEL_OPENAI        generic OpenAI media model (default: primary model on the lane)
// Any model var set to `inherit` means "use the primary Convo model on that lane".

import { MODELS } from './models.js';
import { isLaneConfigured } from './laneKeys.js';
import type { LlmProvider } from './types.js';

export type MediaKind = 'image' | 'audio' | 'video' | 'document';

export interface MediaCapabilities {
  image: boolean;
  audio: boolean;
  video: boolean;
  document: boolean;
}

/** What each lane can take as a native content block. Kept deliberately conservative: a kind a
 *  lane cannot map would either 400 or silently drop, and an honest fallback (transcript / text /
 *  unviewable note) is better than a silent wrong answer. */
export const LANE_MEDIA_CAPABILITIES: Record<LlmProvider, MediaCapabilities> = {
  anthropic: { image: true, audio: false, video: false, document: true },
  openrouter: { image: true, audio: true, video: true, document: true },
  openai: { image: true, audio: false, video: false, document: false },
};

export interface PrimaryLane {
  provider: LlmProvider;
  model: string;
}

export interface MediaRoutePlan {
  /** Primary lane for this media turn (sent as providerOverride). */
  provider: LlmProvider;
  /** Model to send on `provider`. */
  model: string;
  /** Per-lane models for the request — used if a transient failure falls back to another lane, so
   *  the fallback does not inherit this lane's slug (callLLM resolves modelOverrides per lane). */
  models: Record<LlmProvider, string>;
  capabilities: MediaCapabilities;
  /** True when the route differs from the configured primary lane. */
  changed: boolean;
  /** Stable reason for the turn receipt/tests. */
  reason: 'primary-lane' | 'media-model' | 'media-lane' | 'explicit-lane';
}

export interface ResolveMediaRouteOpts {
  kinds: readonly MediaKind[];
  primary: PrimaryLane;
  env?: NodeJS.ProcessEnv;
  /** Injectable for tests; production is isLaneConfigured. */
  configured?: (provider: LlmProvider) => boolean;
}

const PROVIDERS: readonly LlmProvider[] = ['anthropic', 'openrouter', 'openai'];

const DEFAULT_OPENROUTER_MEDIA_MODEL = 'google/gemini-3.6-flash:nitro';

/** Slugs whose families accept image input on OpenRouter. Deliberately broad: the route planner is
 *  choosing whether to keep an inherited/configured primary slug; a false positive only means the
 *  operator's own multimodal model stays in place, while a false negative swaps in the known media
 *  slug (the safe direction). Audio/video is stricter below — Gemini's family is the known one. */
export function looksMultimodal(slug: string): boolean {
  return /gemini|gpt-4o|gpt-4\.1|gpt-5|claude|vision|(?:^|[-_/])vl(?:$|[-_/])|llava|pixtral/i.test(slug);
}

function parseProvider(raw: string | undefined): LlmProvider | null {
  const v = (raw || '').trim().toLowerCase();
  return v === 'anthropic' || v === 'openrouter' || v === 'openai' ? v : null;
}

function modelEnv(provider: LlmProvider, env: NodeJS.ProcessEnv): string | undefined {
  const name = provider === 'anthropic' ? 'CONVO_MEDIA_MODEL'
    : provider === 'openrouter' ? 'CONVO_MEDIA_MODEL_OPENROUTER'
      : 'CONVO_MEDIA_MODEL_OPENAI';
  const v = (env[name] || '').trim();
  return v || undefined;
}

/** The model this lane should run for a media turn. Reads the operator override first; otherwise
 *  keeps the primary model only when the lane and slug are known to handle the media present, and
 *  falls back to the lane's multimodal default. */
export function mediaModelFor(
  provider: LlmProvider,
  kinds: readonly MediaKind[],
  primary: PrimaryLane,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = modelEnv(provider, env);
  if (override && override.toLowerCase() !== 'inherit') return override;
  if (provider === primary.provider && (override?.toLowerCase() === 'inherit' || provider !== 'openrouter')) {
    return primary.model;
  }
  if (provider === 'openrouter' && provider === primary.provider) {
    const needsAv = kinds.includes('audio') || kinds.includes('video');
    if (!needsAv && looksMultimodal(primary.model)) return primary.model;
    if (needsAv && /gemini/i.test(primary.model)) return primary.model;
  }
  if (provider === 'anthropic') return provider === primary.provider ? primary.model : MODELS.convo.anthropic;
  if (provider === 'openai') return provider === primary.provider ? primary.model : MODELS.convo.openai;
  return DEFAULT_OPENROUTER_MEDIA_MODEL;
}

/** Effective media capabilities for a candidate lane, factoring in whether a generic `openai`
 *  primary runs a model slug known to support vision (unless the operator explicitly pinned the
 *  lane or its media model). */
function effectiveCapabilities(
  candidate: LlmProvider,
  primary: PrimaryLane,
  env: NodeJS.ProcessEnv,
  explicit: LlmProvider | null,
): MediaCapabilities {
  const base = LANE_MEDIA_CAPABILITIES[candidate];
  if (candidate === 'openai' && !explicit && !modelEnv('openai', env)
      && primary.provider === 'openai' && !looksMultimodal(primary.model)) {
    return { ...base, image: false };
  }
  return base;
}

/**
 * Resolve the lane/model for a media turn. PURE.
 *
 * Candidate order is the primary lane first, then the lanes that can carry more media (OpenRouter,
 * Anthropic, OpenAI), so a tie stays on the configured primary. Once ANY lane has credentials, ONLY
 * configured lanes are eligible (including the primary — a keyless primary must never win a media
 * turn and attach blocks it cannot send or block fallback on), unless the operator explicitly pinned
 * CONVO_MEDIA_PROVIDER. The candidate covering the most media kinds wins.
 */
export function resolveMediaRoute(opts: ResolveMediaRouteOpts): MediaRoutePlan {
  const env = opts.env ?? process.env;
  const configured = opts.configured ?? ((p: LlmProvider) => isLaneConfigured(p, env));
  const kinds = [...new Set(opts.kinds)];
  const explicit = parseProvider(env.CONVO_MEDIA_PROVIDER);

  const candidates: LlmProvider[] = explicit
    ? [explicit]
    : [...new Set<LlmProvider>([opts.primary.provider, ...PROVIDERS])];
  // When no lane has a key at all (unit-test / unconfigured box), the key filter is moot — every
  // call is failing or injected — so plan by capability alone. Once ANY lane is configured, only
  // configured lanes are eligible (including an unconfigured primary).
  const anyConfigured = PROVIDERS.some(p => configured(p));

  let chosen: LlmProvider = opts.primary.provider;
  let bestScore = -1;
  for (const candidate of candidates) {
    if (!explicit && anyConfigured && !configured(candidate)) continue;
    const caps = effectiveCapabilities(candidate, opts.primary, env, explicit);
    const score = kinds.reduce((n, k) => n + (caps[k] ? 1 : 0), 0);
    if (score > bestScore) {
      bestScore = score;
      chosen = candidate;
    }
  }
  // An explicit provider is honored even if it supports none of the kinds — the operator asked for
  // it, and the intake planner will degrade the unsupported items honestly.
  if (explicit) chosen = explicit;

  const capabilities = effectiveCapabilities(chosen, opts.primary, env, explicit);
  const models: Record<LlmProvider, string> = {
    anthropic: mediaModelFor('anthropic', kinds, opts.primary, env),
    openrouter: mediaModelFor('openrouter', kinds, opts.primary, env),
    openai: mediaModelFor('openai', kinds, opts.primary, env),
  };
  const model = models[chosen];
  const changed = chosen !== opts.primary.provider || model !== opts.primary.model;
  const reason: MediaRoutePlan['reason'] = explicit
    ? 'explicit-lane'
    : chosen !== opts.primary.provider || model !== opts.primary.model
      ? (chosen !== opts.primary.provider ? 'media-lane' : 'media-model')
      : 'primary-lane';
  return { provider: chosen, model, models, capabilities, changed, reason };
}

/** The request fields that make a Convo call (and every retry pass that goes through it) run on the
 *  media route, including a fallback lane that also knows the media model. Null when no native
 *  media block is actually attached — a text-only turn carries no route override at all. */
export function mediaRequestRoute(plan: MediaRoutePlan): {
  providerOverride: LlmProvider;
  modelOverride: string;
  modelOverrides: Record<LlmProvider, string>;
  allowDocumentFallback: true;
} {
  return {
    providerOverride: plan.provider,
    modelOverride: plan.model,
    modelOverrides: plan.models,
    allowDocumentFallback: true,
  };
}
