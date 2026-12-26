/** Shadow tests: lists, reports, and the blind comparison of two answers. */
import 'server-only';
import { createHmac } from 'node:crypto';
import { type ShadowPair, shadowOutcomes, shadowPairs, shadowReport, type ShadowSide, tokensOfTeam } from '@tomato/analytics';
import { type Actor, and, desc, eq, isNull, isShadowRunning, loadCatalogue, loadPricing, schema, voteShadow } from '@tomato/db';
import { keys } from '@tomato/redis';
import { ApiError, blendedUsd, makeUsage, mcToInr, periodKey, rate, selectCard } from '@tomato/shared';
import { ch, db, redis } from './clients.ts';

const { shadowTests, shadowVotes, teams } = schema;

const view = (t: typeof shadowTests.$inferSelect, team: string) => ({
  id: t.id, team_id: t.teamId, team, model: t.modelId, percent: t.percent, daily_limit_mc: t.dailyLimitMc, ends_at: t.endsAt.toISOString(), created_by: t.createdBy, created_at: t.createdAt.toISOString(),
  ended_at: t.endedAt?.toISOString() ?? null, running: isShadowRunning(t),
});
export type ShadowView = ReturnType<typeof view>;

export async function listShadowTests(): Promise<ShadowView[]> {
  const rows = await db().select({ t: shadowTests, team: teams.name }).from(shadowTests).innerJoin(teams, eq(teams.id, shadowTests.teamId)).orderBy(desc(shadowTests.createdAt)).limit(100);
  return rows.map((r) => view(r.t, r.team));
}
export async function getShadowTest(id: string): Promise<ShadowView | null> {
  const [r] = await db().select({ t: shadowTests, team: teams.name }).from(shadowTests).innerJoin(teams, eq(teams.id, shadowTests.teamId)).where(eq(shadowTests.id, id));
  return r ? view(r.t, r.team) : null;
}

export interface ShadowChoices {
  teams: { id: string; name: string; allowed: string[] | null; stores_answers: boolean }[];
  models: { id: string; provider: string; provider_name: string; usd: number }[];
}
/** What the form offers. Teams of the test hook are never copied. */
export async function shadowChoices(): Promise<ShadowChoices> {
  const [rows, catalogue, cards] = await Promise.all([
    db().select({ id: teams.id, name: teams.name, allowed: teams.allowedProviders, stores: teams.payloadLogging }).from(teams).where(and(isNull(teams.deletedAt), eq(teams.createdViaEvalHook, false))).orderBy(teams.name),
    loadCatalogue(db()),
    loadPricing(db()),
  ]);
  const card = selectCard(cards, Date.now());
  const nameOf = new Map(catalogue.providers.map((p) => [p.id, p.name]));
  return {
    teams: rows.map((t) => ({ id: t.id, name: t.name, allowed: t.allowed ?? null, stores_answers: t.stores })),
    models: catalogue.policyModels.filter((m) => card.models[m.id]).map((m) => ({ id: m.id, provider: m.provider, provider_name: nameOf.get(m.provider) ?? m.provider, usd: blendedUsd(m.id, card) })),
  };
}

/** The tokens of the last 24 hours at the price of the candidate, times the share. Null without a trace store. */
export async function estimateInr(teamId: string, modelId: string, percent: number): Promise<{ inr: number; requests: number } | null> {
  const cards = await loadPricing(db());
  const now = Date.now();
  const t = await tokensOfTeam(ch(), { from: new Date(now - 86_400_000), to: new Date(now + 1000), teamId }).catch(() => null);
  return t && { inr: (mcToInr(rate(makeUsage(Number(t.tokens_in), Number(t.tokens_out)), modelId, selectCard(cards, now))) * percent) / 100, requests: Math.round((Number(t.requests) * percent) / 100) };
}

export interface ShadowReport {
  sides: ShadowSide[];
  outcomes: { outcome: string; reason: string; n: number }[];
  spent_today_mc: number | null;
  votes: { real: number; shadow: number; same: number };
}
/** `sides` is null when the trace store is away, or has no table for this yet. */
export async function shadowReportOf(t: ShadowView): Promise<Omit<ShadowReport, 'sides'> & { sides: ShadowSide[] | null }> {
  const [sides, outcomes, spent, votes] = await Promise.all([
    shadowReport(ch(), t.id).catch(() => null),
    shadowOutcomes(ch(), t.id).catch(() => []),
    redis().get(keys.shadowSpend(t.id, periodKey('daily', Date.now()))).then((v) => Number(v ?? 0), () => null),
    db().select({ choice: shadowVotes.choice }).from(shadowVotes).where(eq(shadowVotes.testId, t.id)),
  ]);
  const count = (c: string) => votes.filter((v) => v.choice === c).length;
  return { sides, outcomes, spent_today_mc: spent, votes: { real: count('real'), shadow: count('shadow'), same: count('same') } };
}

// ---------- the blind comparison ----------

/**
 * Which answer stands on the left. The same for one person and pair every time, and not to be worked out
 * outside this server. Nothing about it is sent along.
 */
const realIsLeft = (testId: string, traceId: string, voter: string): boolean =>
  (createHmac('sha256', process.env.DATABASE_URL ?? '').update([testId, traceId, voter].join('\n')).digest()[0] as number) % 2 === 0;

const compared = async (testId: string, voter: string): Promise<Set<string>> =>
  new Set((await db().select({ id: shadowVotes.traceId }).from(shadowVotes).where(and(eq(shadowVotes.testId, testId), eq(shadowVotes.voter, voter)))).map((r) => r.id));

export interface BlindPair {
  trace_id: string;
  question: string;
  left: string;
  right: string;
  /** Pairs that this person has not compared yet, this one included. */
  open: number;
}
export async function nextPair(testId: string, actor: Actor): Promise<BlindPair | null> {
  const [pairs, seen] = await Promise.all([pairsOf(testId), compared(testId, actor.name)]);
  const open = pairs.filter((p) => !seen.has(p.trace_id));
  const p = open[0];
  if (!p) return null;
  const [left, right] = realIsLeft(testId, p.trace_id, actor.name) ? [p.real, p.shadow] : [p.shadow, p.real];
  return { trace_id: p.trace_id, question: questionOf(p.input), left, right, open: open.length };
}

const pairsOf = (testId: string): Promise<ShadowPair[]> =>
  shadowPairs(ch(), testId).catch(() => {
    throw new ApiError('service_unavailable', 'The trace store is not reachable');
  });

/** The names come with the answer to the vote, and not before. */
export async function vote(testId: string, traceId: string, choice: 'left' | 'right' | 'same', actor: Actor): Promise<{ left: string; right: string }> {
  const p = (await pairsOf(testId)).find((x) => x.trace_id === traceId);
  if (!p) throw new ApiError('not_found', 'These answers are not stored any more');
  const left = realIsLeft(testId, traceId, actor.name);
  await voteShadow(db(), testId, traceId, choice === 'same' ? 'same' : (choice === 'left') === left ? 'real' : 'shadow', actor);
  return left ? { left: p.real_model, right: p.shadow_model } : { left: p.shadow_model, right: p.real_model };
}

/** The last thing a user said, as plain text. */
function questionOf(input: string): string {
  try {
    const messages = JSON.parse(input) as { role: string; content: string }[];
    return messages.findLast((m) => m.role === 'user')?.content ?? '';
  } catch {
    return input;
  }
}
