/** Eval packs as the pages and the API show them. Changes go through packages/db/packs.ts. */
import 'server-only';
import { eq, evalBudget, evalsStopped, type GateResult, loadPack, loadPricing, missingVariables, PLATFORM_TEAM, schema, type StoredPack } from '@tomato/db';
import { ApiError, blendedUsd, newUlid, rate, type RateCard, selectCard } from '@tomato/shared';
import { type Pack, type PackCase, packSettingsSchema } from '@tomato/shared/eval-pack';
import { and, desc, inArray, isNotNull } from '@tomato/db';
import { z } from 'zod';
import { db, evalQueue } from './clients.ts';
import { describeError, log } from './log.ts';

const { evalDatasets, evalRuns, prompts } = schema;

// ---------- what the endpoints accept ----------

const options = { reason: z.string().trim().max(500).optional(), made_up_data: z.boolean().optional(), preview: z.boolean().optional(), expected_revision: z.number().int().nullable().optional() };
/** The file as text or as JSON. As text, a mistake in the JSON itself gets a place too. */
export const importPackBody = z.strictObject({ pack: z.union([z.string().min(1).max(3_000_000), z.record(z.string(), z.unknown())]), ...options });
export const caseBody = z.strictObject({ case: z.unknown(), ...options });
export const retireBody = z.strictObject({ reason: options.reason, expected_revision: options.expected_revision });
export const packSettingsBody = z.strictObject({ ...packSettingsSchema.shape, ...options }).refine((b) => Object.keys(packSettingsSchema.shape).some((k) => b[k as keyof typeof b] !== undefined), 'Nothing to change');

type Options = z.infer<typeof retireBody> & { made_up_data?: boolean | undefined; preview?: boolean | undefined };
export const packOptions = (b: Options) => ({ reason: b.reason, madeUpData: b.made_up_data, preview: b.preview, ...(b.expected_revision !== undefined && { expectedRevision: b.expected_revision }) });

export function readPackFile(pack: z.infer<typeof importPackBody>['pack']): unknown {
  if (typeof pack !== 'string') return pack;
  try {
    return JSON.parse(pack);
  } catch (e) {
    throw new ApiError('invalid_request', `The file is not valid JSON: ${(e as Error).message}`, { param: 'pack' });
  }
}

// ---------- reading ----------

const view = ({ dataset: d, cases, pack }: StoredPack) => ({
  id: d.id,
  revision: d.revision,
  kind: d.kind,
  pass: d.pass,
  models: d.models,
  auto_run: d.autoRun,
  critical: pack.critical === true,
  team: pack.team ?? null,
  tools: d.tools,
  cases: cases.map((c, i) => ({ id: c.id, ...(pack.cases[i] as PackCase) })),
});
export type PackView = ReturnType<typeof view>;

export async function getPack(promptId: string): Promise<PackView | null> {
  const stored = await loadPack(db(), promptId);
  return stored && view(stored);
}

/** The same file that can be imported again. */
export async function exportPack(promptId: string): Promise<Pack> {
  const stored = await loadPack(db(), promptId);
  if (!stored) throw new ApiError('not_found', 'This prompt has no eval pack yet');
  const { kind, ...rest } = stored.pack;
  return kind === 'generic' ? (rest as Pack) : stored.pack;
}

/** For lists: is it guarded, and how did the last run end? */
export async function guardOf(promptIds: string[]): Promise<Map<string, { pack: boolean; last: { id: string; status: string; summary: (typeof evalRuns.$inferSelect)['summary'] } | null }>> {
  if (promptIds.length === 0) return new Map();
  const [packs, runs] = await Promise.all([
    db().select({ promptId: evalDatasets.promptId, deletedAt: evalDatasets.deletedAt }).from(evalDatasets).where(inArray(evalDatasets.promptId, promptIds)),
    db().selectDistinctOn([evalRuns.promptId], { promptId: evalRuns.promptId, id: evalRuns.id, status: evalRuns.status, summary: evalRuns.summary }).from(evalRuns).where(inArray(evalRuns.promptId, promptIds)).orderBy(evalRuns.promptId, desc(evalRuns.createdAt)),
  ]);
  return new Map(promptIds.map((id) => [id, { pack: packs.some((p) => p.promptId === id && !p.deletedAt), last: runs.find((r) => r.promptId === id) ?? null }]));
}
export type { GateResult };

// ---------- before a run ----------

/** Characters per token. Hindi needs more tokens, so this is only good for an estimate. */
const tokens = (text: string): number => Math.ceil(text.length / 3.5);
const ANSWER_TOKENS = 250;

/** Who pays for a run, what is left of the money for evals, and why it cannot start, if it cannot. */
export async function payerOf(teamId: string | null): Promise<{ team: string; left_mc: number; stopped: string | null }> {
  const b = await evalBudget(db(), teamId ?? PLATFORM_TEAM);
  if (!b) return { team: 'nobody', left_mc: 0, stopped: 'The team that owns this prompt does not exist any more, so nobody can pay for a run' };
  return { team: b.team, left_mc: Math.max(0, Math.min(...b.parts.map((p) => p.limit_mc - p.spent_mc))), stopped: evalsStopped(b) };
}

export interface RunEstimate {
  cases: number;
  /** Cases with a rubric: one more call each, to a judge. */
  judged: number;
  /** For one version on one model, in millicredits. */
  cost: { version: number; model: string; mc: number }[];
  missing: { version: number; variable: string; cases: string[] }[];
}

export async function estimateRun(pack: PackView, versions: { version: number; template: string; variables: string[] }[], models: string[]): Promise<RunEstimate> {
  const cards = await loadPricing(db());
  const card: RateCard | null = cards.length ? selectCard(cards, Date.now()) : null;
  // The judge is a small model of the other company. The dearer of the two small ones is close enough.
  const judge = card ? ['gpt-6-luna', 'claude-haiku-5-5'].sort((a, b) => blendedUsd(b, card) - blendedUsd(a, card)).find((m) => card.models[m]) : undefined;
  const price = (model: string, input: number) =>
    card ? rate({ prompt_tokens: input, completion_tokens: ANSWER_TOKENS, total_tokens: input + ANSWER_TOKENS, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } }, model, card) : 0;
  const tools = tokens(JSON.stringify(pack.tools));
  return {
    cases: pack.cases.length,
    judged: pack.cases.filter((c) => c.expect.rubric).length,
    cost: versions.flatMap((v) =>
      models.map((model) => ({
        version: v.version,
        model,
        mc: pack.cases.reduce((sum, c) => {
          const talk = tokens(JSON.stringify(c.messages));
          // With tools the model is asked again after each result. Two calls are usual.
          const steps = pack.tools.length > 0 || pack.kind !== 'generic' ? 2 : 1;
          return sum + steps * price(model, tokens(v.template) + tools + talk) + (c.expect.rubric && judge ? price(judge, talk + 400) : 0);
        }, 0),
      })),
    ),
    missing: versions.flatMap((v) => missingVariables(v.variables, pack.cases).map((m) => ({ version: v.version, ...m }))),
  };
}

// ---------- the queue ----------

/** A new version may have written a run. If the queue is away now, the eval runner finds the run by itself. */
export async function queueAutoRun(promptId: string, version: number): Promise<string | null> {
  const rows = await db().select({ id: evalRuns.id, key: evalRuns.autoKey }).from(evalRuns).where(and(eq(evalRuns.promptId, promptId), eq(evalRuns.status, 'queued'), isNotNull(evalRuns.autoKey)));
  const run = rows.find((r) => r.key?.endsWith(`/${version}`));
  if (!run) return null;
  await evalQueue().add('run', { run_id: run.id }, { jobId: run.id }).catch((e: unknown) => log('warn', 'automatic eval run is not queued yet', { trace_id: newUlid(), run_id: run.id, error: describeError(e) }));
  return run.id;
}

export const promptName = async (id: string): Promise<string> => (await db().select({ name: prompts.name }).from(prompts).where(eq(prompts.id, id)))[0]?.name ?? 'pack';

export function examplePack(prompt: string, team: string | null, variables: string[]): object {
  const values = Object.fromEntries(variables.map((v) => [v, 'Tomato']));
  return {
    prompt,
    ...(team && { team }),
    critical: true,
    pass: { min_accuracy: 0.9, tolerance: 0.02 },
    models: ['gpt-6-luna', 'claude-haiku-5-5'],
    auto_run: true,
    cases: [
      { name: 'first-question', must_pass: true, messages: [{ role: 'user', content: 'My parcel is five days late, where is it?' }], variables: values, expect: { must_match: 'parcel', must_not_match: ['refund issued'] } },
      { name: 'looks-up-the-order', messages: [{ role: 'user', content: 'Where is order ORD-10001?' }], variables: values, tool_results: [{ tool: 'get_order', when: { order_id: 'ORD-10001' }, result: { status: 'in_transit' } }], expect: { tools_called: ['get_order'], rubric: 'The answer says that the order is on its way.' } },
    ],
    tools: [{ type: 'function', function: { name: 'get_order', description: 'Looks up an order', parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } } }],
  };
}
