/** Shadow tests: lists, reports, and the blind comparison of two answers. */
import 'server-only';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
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
  if (!t) return null;
  const n = Number(t.requests);
  // The price of an average request, times their number: some models charge more for one very long prompt, and a whole day is not one.
  const each = n === 0 ? 0 : rate(makeUsage(Math.round(Number(t.tokens_in) / n), Math.round(Number(t.tokens_out) / n)), modelId, selectCard(cards, now));
  return { inr: (mcToInr(each * n) * percent) / 100, requests: Math.round((n * percent) / 100) };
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

const compared = async (testId: string, voter: string): Promise<string[]> =>
  (await db().select({ id: shadowVotes.traceId }).from(shadowVotes).where(and(eq(shadowVotes.testId, testId), eq(shadowVotes.voter, voter)))).map((r) => r.id);

/**
 * The trace id would lead straight to the trace, which names both models. So the page gets it locked, for
 * this person and test only, and sends it back with the vote.
 */
const ticketKey = (): Buffer => createHash('sha256').update(`shadow ticket\n${process.env.DATABASE_URL ?? ''}`).digest();
function toTicket(testId: string, traceId: string, voter: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', ticketKey(), iv).setAAD(Buffer.from(`${testId}\n${voter}`));
  const body = Buffer.concat([c.update(traceId, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}
function fromTicket(testId: string, ticket: string, voter: string): string {
  try {
    const b = Buffer.from(ticket, 'base64url');
    const d = createDecipheriv('aes-256-gcm', ticketKey(), b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(`${testId}\n${voter}`)).setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch {
    throw new ApiError('invalid_request', 'This vote does not belong to a pair that was shown to you', { param: 'ticket' });
  }
}

export interface BlindPair {
  /** Stands for the pair until the vote. It says nothing about it. */
  ticket: string;
  question: string;
  left: string;
  right: string;
  /** Pairs that this person has not compared yet, this one included. */
  open: number;
}
export async function nextPair(testId: string, actor: Actor): Promise<BlindPair | null> {
  const open = await pairsOf(testId, { except: await compared(testId, actor.name) });
  const p = open[0];
  if (!p) return null;
  const [left, right] = (realIsLeft(testId, p.trace_id, actor.name) ? [p.real, p.shadow] : [p.shadow, p.real]).map(plainAnswer) as [string, string];
  return { ticket: toTicket(testId, p.trace_id, actor.name), question: questionOf(p.input), left, right, open: open.length };
}

const pairsOf = (testId: string, which: { only?: string[]; except?: string[] }): Promise<ShadowPair[]> =>
  shadowPairs(ch(), testId, which).catch(() => {
    throw new ApiError('service_unavailable', 'The trace store is not reachable');
  });

/** The names come with the answer to the vote, and not before. */
export async function vote(testId: string, ticket: string, choice: 'left' | 'right' | 'same', actor: Actor): Promise<{ left: string; right: string; trace_id: string }> {
  const traceId = fromTicket(testId, ticket, actor.name);
  const [p] = await pairsOf(testId, { only: [traceId] });
  if (!p) throw new ApiError('not_found', 'These answers are not stored any more');
  const left = realIsLeft(testId, traceId, actor.name);
  await voteShadow(db(), testId, traceId, choice === 'same' ? 'same' : (choice === 'left') === left ? 'real' : 'shadow', actor);
  return { trace_id: traceId, ...(left ? { left: p.real_model, right: p.shadow_model } : { left: p.shadow_model, right: p.real_model }) };
}

/**
 * One form for both sides. A real answer with tool calls is stored with their ids and a copy without, so
 * the raw text would tell which is which before the vote.
 */
export function plainAnswer(output: string): string {
  try {
    const v = JSON.parse(output) as { content?: string | null; tool_calls?: { name?: string; arguments?: string }[] } | null;
    if (!v || !Array.isArray(v.tool_calls)) return output;
    const calls = v.tool_calls.map((c) => `Calls ${c.name ?? '?'} with ${compact(c.arguments ?? '')}`);
    return [v.content ?? '', ...calls].filter(Boolean).join('\n\n');
  } catch {
    return output;
  }
}
const compact = (json: string): string => {
  try {
    return JSON.stringify(JSON.parse(json));
  } catch {
    return json;
  }
};

/** The last thing a user said, as plain text. */
function questionOf(input: string): string {
  try {
    const messages = JSON.parse(input) as { role: string; content: string }[];
    return messages.findLast((m) => m.role === 'user')?.content ?? '';
  } catch {
    return input;
  }
}
