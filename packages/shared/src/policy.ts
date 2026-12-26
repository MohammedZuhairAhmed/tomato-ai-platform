import { z } from 'zod';
import type { ModelInfo } from './catalogue.ts';
import { blendedUsd, type RateCard } from './rating.ts';

/**
 * Custom routing policies: a fixed order of models, or a weighted mix of cost, speed and quality.
 * A policy only puts models in an order. Who may use which model, breakers, retries, keys and fallback
 * stay exactly as they are for the standard policies.
 */
const limits = {
  /** Adds every other model the team may use after the policy's own, cheapest first. */
  others: z.boolean(),
  /** Hard: a dearer model is never used. USD per million tokens, 3 input to 1 output. */
  max_usd_per_m: z.number().positive().max(10_000).nullable(),
  /** A wish: ignored for a request when no model of the policy meets it. */
  max_first_byte_ms: z.number().int().positive().max(60_000).nullable(),
};
const modelIds = (max: number) =>
  z.array(z.string().min(1).max(100)).min(1, 'Choose at least one model').max(max, `At most ${max} models`).refine((a) => new Set(a).size === a.length, 'A model is listed twice');
const weight = z.number().int('Weights are whole numbers').min(0).max(100);

export const policyDefinitionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ordered'), models: modelIds(10), ...limits }),
  z.strictObject({
    kind: z.literal('scored'),
    weights: z.strictObject({ cost: weight, speed: weight, quality: weight }).refine((w) => w.cost + w.speed + w.quality === 100, 'The three weights must add up to 100'),
    /** Null means every model the team may use. */
    models: modelIds(50).nullable(),
    ...limits,
  }),
]);
export type PolicyDefinition = z.infer<typeof policyDefinitionSchema>;

export const policyConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  revision: z.number(),
  definition: policyDefinitionSchema,
  deleted: z.boolean(),
});
export type PolicyConfig = z.infer<typeof policyConfigSchema>;

export interface OrderedModel {
  model: ModelInfo;
  /** False for models that `others` added. */
  own: boolean;
  usd: number;
  ms: number;
  /** False while `ms` is only the expected value, because nobody has measured the model lately. */
  measured: boolean;
  /** 0 to 1. Only for scored policies. */
  score: number | null;
}
export type LeftOutReason = 'not_available' | 'no_price' | 'too_expensive' | 'too_slow' | 'not_listed';
export interface PolicyOrder {
  order: OrderedModel[];
  left_out: { id: string; reason: LeftOutReason }[];
  /** No model was fast enough, so the wish for speed was dropped. */
  speed_ignored: boolean;
}

/** `best / own` for values where less is better. Something free is as good as it gets. */
const share = (best: number, own: number): number => (own <= 0 ? 1 : best / own);
/** Without the dust of floating point, so that a tie is a tie on every gateway. */
const round = (x: number): number => Math.round(x * 1e9) / 1e9;

/**
 * The order in which a policy tries `models`, which are the ones the team may use. Pure: the gateway
 * routes with it and the admin app shows it as a preview, so the two cannot disagree.
 */
export function orderModels(
  definition: PolicyDefinition,
  models: readonly ModelInfo[],
  { card, latencyMs }: { card: RateCard; latencyMs: (m: ModelInfo) => number | undefined },
): PolicyOrder {
  const left_out: PolicyOrder['left_out'] = [];
  const rows: OrderedModel[] = models.flatMap((model) => {
    const usd = blendedUsd(model.id, card);
    // Without a price its use would be missing from the ledger.
    const reason = !Number.isFinite(usd) ? 'no_price' : definition.max_usd_per_m !== null && usd > definition.max_usd_per_m ? 'too_expensive' : null;
    if (reason) {
      left_out.push({ id: model.id, reason });
      return [];
    }
    const measured = latencyMs(model);
    return [{ model, own: true, usd, ms: measured ?? model.defaultTtfbMs, measured: measured !== undefined, score: null }];
  });
  for (const id of definition.models ?? []) if (!models.some((m) => m.id === id)) left_out.push({ id, reason: 'not_available' });

  const listed = definition.models;
  const own = listed ? listed.flatMap((id) => rows.find((r) => r.model.id === id) ?? []) : rows;
  const limit = definition.max_first_byte_ms;
  const fast = limit === null ? own : own.filter((r) => r.ms <= limit);
  const speed_ignored = fast.length === 0 && own.length > 0;
  const first = speed_ignored ? own : fast;
  const chosen = definition.kind === 'scored' ? score(first, definition.weights) : first;

  const rest = rows.filter((r) => !first.includes(r));
  if (!definition.others) for (const r of rest) left_out.push({ id: r.model.id, reason: own.includes(r) ? 'too_slow' : 'not_listed' });
  const others = definition.others ? rest.map((r) => ({ ...r, own: false })).sort((a, b) => a.usd - b.usd || tie(a, b)) : [];
  return { order: [...chosen, ...others], left_out, speed_ignored };
}

/** The better model first, then by name, so that every gateway gets the same order. */
const tie = (a: OrderedModel, b: OrderedModel): number => b.model.qualityRank - a.model.qualityRank || (a.model.id < b.model.id ? -1 : 1);

/** Each value from 0 to 1, compared with the best of the models that are left. */
function score(rows: OrderedModel[], w: { cost: number; speed: number; quality: number }): OrderedModel[] {
  const cheapest = Math.min(...rows.map((r) => r.usd));
  const fastest = Math.min(...rows.map((r) => r.ms));
  const best = Math.max(...rows.map((r) => r.model.qualityRank));
  return rows
    .map((r) => ({ ...r, score: round((w.cost * share(cheapest, r.usd) + w.speed * share(fastest, r.ms) + w.quality * (r.model.qualityRank / best)) / 100) }))
    .sort((a, b) => b.score - a.score || tie(a, b));
}
