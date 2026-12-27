import { byModel, type ClickHouseClient, overview } from '@tomato/analytics';
import { and, type Db, desc, eq, gte, inArray, loadCatalogue, loadPrompts, lt, schema, sql } from '@tomato/db';
import { BREAKER, keys, listAlerts, type Redis } from '@tomato/redis';
import { ApiError, formatInr, mcToInr, PERIODS } from '@tomato/shared';
import { dayRange } from './days.ts';

export interface Stores {
  db: Db;
  ch: ClickHouseClient;
  redis: Redis;
}
const { ledgerEntries, teams, balances, promptEvents, prompts } = schema;

const money = (mc: number) => ({ inr: mcToInr(mc), text: formatInr(mc) });

/** From the ledger, not from traces: this is what teams are really charged. */
export async function topSpendingTeams({ db }: Stores, day: string, limit: number) {
  const { day: date, from, to } = dayRange(day);
  const spent = sql<string>`-sum(${ledgerEntries.amountMc})`;
  const rows = await db
    .select({ team: teams.name, spent, requests: sql<string>`count(distinct ${ledgerEntries.eventId})`, tokens: sql<string>`sum(${ledgerEntries.tokens})` })
    .from(ledgerEntries)
    .innerJoin(teams, eq(teams.id, ledgerEntries.teamId))
    .where(and(eq(ledgerEntries.kind, 'usage'), gte(ledgerEntries.ts, from), lt(ledgerEntries.ts, to)))
    .groupBy(teams.name)
    .orderBy(desc(spent))
    .limit(limit);
  const list = rows.map((r, i) => ({ rank: i + 1, team: r.team, spent: money(Number(r.spent)), requests: Number(r.requests), tokens: Number(r.tokens) }));
  const top = list[0];
  return { day: date, time_zone: 'Asia/Kolkata', answer: top ? `${top.team} spent the most on ${date}: ${top.spent.text} in ${top.requests} requests.` : `No team spent anything on ${date}.`, teams: list };
}

export async function teamUsage({ db, ch }: Stores, name: string, day: string) {
  const { day: date, from, to } = dayRange(day);
  const [team] = await db.select().from(teams).where(eq(teams.name, name));
  if (!team) throw new ApiError('not_found', `There is no team called "${name}"`);
  const range = { from, to, teamId: team.id };
  const [totals, models, budgets] = await Promise.all([overview(ch, range), byModel(ch, range), budgetsOn(db, team.id, date)]);
  return {
    team: name, day: date, requests: totals.requests, errors: totals.errors, refused_429: totals.limited, tokens_in: Number(totals.tokens_in), tokens_out: Number(totals.tokens_out),
    spent_provisional: money(Number(totals.cost_mc)), p50_ms: totals.p50_ms, p95_ms: totals.p95_ms, cache_hits: totals.cache_hits, fallbacks: totals.fallbacks,
    models: models.map((m) => ({ model: m.model, requests: m.requests, spent: money(Number(m.cost_mc)) })),
    budgets,
  };
}

/** What the worker writes into the ledger when a period ends (apps/worker/src/budget/balances.ts). */
interface Closed {
  limit_mc: number | null;
  spent_mc: number;
  spent_tokens: number;
  /** Missing in lines written before 27 December 2026. */
  limit_tokens?: number | null;
}

/**
 * The budgets of the day that was asked for, and of the month around it. `balances` only knows the period
 * that is open now, so an older one comes from its closing line in the ledger. `open` means that the spend
 * can still grow: for a past day, its month is usually still open and shows the month so far.
 */
async function budgetsOn(db: Db, teamId: string, date: string) {
  const wanted = { daily: date, monthly: date.slice(0, 7) };
  const [open, closed] = await Promise.all([
    db.select().from(balances).where(eq(balances.teamId, teamId)),
    db.select({ id: ledgerEntries.eventId, detail: ledgerEntries.detail }).from(ledgerEntries).where(inArray(ledgerEntries.eventId, PERIODS.map((p) => closeId(teamId, p, wanted[p])))),
  ]);
  return PERIODS.flatMap((period) => {
    const period_key = wanted[period];
    const now = open.find((r) => r.period === period && r.periodKey === period_key);
    const then = closed.find((r) => r.id === closeId(teamId, period, period_key))?.detail as Closed | undefined;
    const b = now ? { limit_mc: now.limitMc, spent_mc: now.spentMc, limit_tokens: now.limitTokens, spent_tokens: now.spentTokens } : then;
    if (!b || (b.limit_mc === null && (b.limit_tokens ?? null) === null)) return [];
    return [{
      period, period_key, open: now !== undefined, limit: b.limit_mc === null ? null : money(b.limit_mc), spent: money(b.spent_mc),
      // Left out when it was not recorded. Null would say that there was no limit.
      ...(b.limit_tokens === undefined ? {} : { limit_tokens: b.limit_tokens }), spent_tokens: b.spent_tokens,
    }];
  });
}
const closeId = (teamId: string, period: string, key: string): string => `close:${teamId}:${period}:${key}`;

export async function providerHealth({ db, redis }: Stores) {
  const providers = await Promise.all(
    (await loadCatalogue(db)).providers.map(async ({ id: provider }) => {
      const [state, openedAt] = await redis.hmget(keys.breaker(provider), 'state', 'opened_at');
      return { provider, breaker: state ?? 'closed', opened_at: state === 'open' ? new Date(Number(openedAt) * 1000).toISOString() : null };
    }),
  );
  const alerts = (await listAlerts(redis)).map(({ severity, message, last_at, count }) => ({ severity, message, last_at, count }));
  return { providers, alerts, breaker_rule: `opens at ${BREAKER.minFailures} failures in ${BREAKER.windowS} s with an error rate of ${BREAKER.errorRate * 100}% or more, tries again after ${BREAKER.cooldownS} s` };
}

export async function promptVersions({ db }: Stores, name?: string) {
  const all = (await loadPrompts(db)).filter((p) => !name || p.name === name);
  if (name && all.length === 0) throw new ApiError('not_found', `There is no prompt called "${name}"`);
  const events = await db
    .select({ prompt: prompts.name, action: promptEvents.action, from: promptEvents.fromVersion, to: promptEvents.toVersion, by: promptEvents.actor, reason: promptEvents.reason, at: promptEvents.at })
    .from(promptEvents)
    .innerJoin(prompts, eq(prompts.id, promptEvents.promptId))
    .where(name ? eq(prompts.name, name) : undefined)
    .orderBy(desc(promptEvents.id))
    .limit(20);
  return { prompts: all.slice(0, 50).map((p) => ({ name: p.name, live_version: p.live?.version ?? null, revoked: p.revoked })), recent_changes: events };
}
