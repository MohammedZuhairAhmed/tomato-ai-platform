import { byModel, type ClickHouseClient, overview } from '@tomato/analytics';
import { and, type Db, desc, eq, gte, loadPrompts, lt, schema, sql } from '@tomato/db';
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
  const [totals, models, budgetRows] = await Promise.all([overview(ch, range), byModel(ch, range), db.select().from(balances).where(eq(balances.teamId, team.id))]);
  return {
    team: name, day: date, requests: totals.requests, errors: totals.errors, refused_429: totals.limited, tokens_in: Number(totals.tokens_in), tokens_out: Number(totals.tokens_out),
    spent_provisional: money(Number(totals.cost_mc)), p50_ms: totals.p50_ms, p95_ms: totals.p95_ms, cache_hits: totals.cache_hits, fallbacks: totals.fallbacks,
    models: models.map((m) => ({ model: m.model, requests: m.requests, spent: money(Number(m.cost_mc)) })),
    budgets: PERIODS.flatMap((p) => {
      const b = budgetRows.find((r) => r.period === p);
      if (!b || (b.limitMc === null && b.limitTokens === null)) return [];
      return [{ period: p, period_key: b.periodKey, limit: b.limitMc === null ? null : money(b.limitMc), spent: money(b.spentMc), limit_tokens: b.limitTokens, spent_tokens: b.spentTokens }];
    }),
  };
}

export async function providerHealth({ redis }: Stores) {
  const providers = await Promise.all(
    ['openai', 'anthropic'].map(async (provider) => {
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
