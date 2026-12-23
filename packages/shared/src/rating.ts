import { z } from 'zod';
import { EMBEDDING_MODEL, MODELS } from './catalogue.ts';
import { MC_PER_INR } from './money.ts';
import type { Usage } from './openai.ts';

const usdRates = z.object({
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  output: z.number().nonnegative(),
});

export const rateCardSchema = z.object({
  pricing_version: z.string(),
  effective_from: z.string(),
  /** Rupees per US dollar, frozen for the life of this version. */
  fx_usd_inr: z.number().positive(),
  markup: z.number().nonnegative(),
  /** USD per 1M tokens. */
  models: z.record(
    z.string(),
    z.object({
      provider: z.string(),
      usd: usdRates,
      longPrompt: z.object({ overTokens: z.number(), usd: usdRates }).optional(),
    }),
  ),
});
export type RateCard = z.infer<typeof rateCardSchema>;

/**
 * Cost of one provider call in millicredits. Pure: the gateway uses it for provisional numbers and
 * the budget aggregator uses the same function for the ledger, so the two agree by construction.
 */
export function rate(usage: Usage, model: string, card: RateCard): number {
  const entry = card.models[model];
  if (!entry) return 0;
  const { cached_tokens: cached, cache_write_tokens: written } = usage.prompt_tokens_details;
  const usd =
    entry.longPrompt && usage.prompt_tokens > entry.longPrompt.overTokens ? entry.longPrompt.usd : entry.usd;
  const plainInput = Math.max(0, usage.prompt_tokens - cached - written);
  const usdMillionths =
    plainInput * usd.input + cached * usd.cached + written * usd.cacheWrite + usage.completion_tokens * usd.output;
  // toFixed removes binary floating point dust (0.1 + 0.2) before rounding up.
  const mc = (usdMillionths / 1_000_000) * card.fx_usd_inr * MC_PER_INR * (1 + card.markup);
  return Math.ceil(Number(mc.toFixed(6)));
}

/** The newest version already in force at `ts`; the oldest version for events before all of them. */
export function selectCard(cards: readonly RateCard[], ts: number): RateCard {
  const sorted = [...cards].sort((a, b) => Date.parse(b.effective_from) - Date.parse(a.effective_from));
  const card = sorted.find((c) => Date.parse(c.effective_from) <= ts) ?? sorted.at(-1);
  if (!card) throw new Error('no rate card loaded');
  return card;
}

/** Price used to order models for the `cheapest` policy: 3 input tokens to 1 output token. */
export function blendedUsd(model: string, card: RateCard): number {
  const u = card.models[model]?.usd;
  return u ? (3 * u.input + u.output) / 4 : Number.POSITIVE_INFINITY;
}

export function defaultRateCard(fx: number): RateCard {
  const models: RateCard['models'] = {
    [EMBEDDING_MODEL.id]: {
      provider: EMBEDDING_MODEL.provider,
      usd: { input: EMBEDDING_MODEL.usdPerM, cached: 0, cacheWrite: 0, output: 0 },
    },
  };
  for (const m of MODELS) {
    models[m.id] = { provider: m.provider, usd: m.usd, ...(m.longPrompt ? { longPrompt: m.longPrompt } : {}) };
  }
  return {
    pricing_version: '2026-12-23',
    effective_from: '2026-12-01T00:00:00.000Z',
    fx_usd_inr: fx,
    markup: 0,
    models,
  };
}
