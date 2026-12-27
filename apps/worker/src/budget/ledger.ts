import { schema, type Tx } from '@tomato/db';
import {
  type BudgetCommand, type BudgetStatus, type LedgerEvent, ledgerEventSchema, periodKey, rate, type RateCard, selectCard, type UsageEvent,
} from '@tomato/shared';
import { PoisonError } from '../errors.ts';
import { type LedgerInsert, lockTeams, rollTeam, saveBalances, shouldPublish, statusOf, type TeamBalance } from './balances.ts';

const { ledgerEntries } = schema;

const isCount = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

/** Error texts name the field, never the value: they end up in logs and Kafka headers. */
export function parseLedgerEvent(value: string): { event: LedgerEvent } | { error: string } {
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    return { error: 'not valid JSON' };
  }
  const r = ledgerEventSchema.safeParse(json);
  if (!r.success) return { error: `does not match the usage schema: ${r.error.issues[0]?.path.join('.') || r.error.issues[0]?.code}` };
  const event = r.data;
  if (Number.isNaN(Date.parse(event.ts))) return { error: 'ts is not a date' };
  // A negative count would pay money into the team's balance.
  if (event.kind === 'usage') {
    const ok = event.attempts.every(({ usage: u }) =>
      [u.prompt_tokens, u.completion_tokens, u.prompt_tokens_details.cached_tokens, u.prompt_tokens_details.cache_write_tokens].every(isCount),
    );
    if (!ok) return { error: 'token counts must be whole numbers, zero or more' };
  }
  return { event };
}

/** One ledger line per provider call. `day` is the open day of the team, which is the day charged. */
export function usageLines(e: UsageEvent, cards: readonly RateCard[], day: string): LedgerInsert[] {
  const card = selectCard(cards, Date.parse(e.ts));
  return e.attempts.map((a, line) => {
    // Charging 0 for a model without a price would hide real spend, so the event waits instead.
    if (!card.models[a.model]) throw new PoisonError(`no price for model ${a.model} in rate card ${card.pricing_version}`);
    const late = periodKey('daily', Date.parse(e.ts)) < day;
    return {
      eventId: e.event_id,
      line,
      teamId: e.team_id,
      kind: 'usage',
      purpose: e.purpose ?? e.own_cost ?? null,
      // One line counts for the day and for the month that contains it.
      periodKey: day,
      amountMc: -rate(a.usage, a.model, card),
      tokens: a.usage.prompt_tokens + a.usage.completion_tokens,
      provider: a.provider,
      model: a.model,
      pricingVersion: card.pricing_version,
      traceId: e.trace_id,
      detail: { status: e.status, ...(a.estimated ? { estimated: true } : {}), ...(late ? { late: true } : {}) },
      ts: new Date(e.ts),
    };
  });
}

/**
 * Applies events to the ledger and the balances inside the caller's transaction. Returns the statuses
 * to publish after the commit.
 *
 * Balances are read here, under a row lock, instead of being kept in memory between batches:
 *  - after a rollback or a crash, memory would be ahead of the database and charge twice or not at all;
 *  - the rollover timer, and another worker during a Kafka rebalance, change the same rows.
 */
export async function applyEvents(tx: Tx, events: LedgerEvent[], cards: readonly RateCard[], now: number): Promise<BudgetStatus[]> {
  if (events.length === 0) return [];
  const teamIds = [...new Set(events.map((e) => e.team_id))].sort();
  const teams = await lockTeams(tx, teamIds);
  const unknown = teamIds.find((id) => !teams.has(id));
  if (unknown) throw new PoisonError(`unknown team ${unknown}`);
  const teamOf = (e: { team_id: string }) => teams.get(e.team_id) as TeamBalance;
  const before = new Map([...teams].map(([id, t]) => [id, statusOf(t)]));

  // Just after midnight a batch can hold events of both days. Those of the still open day are charged
  // first, then the day is closed. A clock that runs ahead must not open tomorrow, hence the min.
  const startsNewDay = (e: LedgerEvent) => periodKey('daily', Math.min(Date.parse(e.ts), now)) > teamOf(e).daily.periodKey;
  const later = events.filter(startsNewDay);
  const current = events.filter((e) => !later.includes(e));
  await charge(tx, current, teamOf, cards);
  for (const id of new Set(later.map((e) => e.team_id))) await rollTeam(tx, teams.get(id) as TeamBalance, now);
  await charge(tx, later, teamOf, cards);

  const changed = [...teams].filter(([id, t]) => statusOf(t).seq !== before.get(id)?.seq);
  await saveBalances(tx, changed.flatMap(([, t]) => [t.daily, t.monthly]));
  return changed.map(([, t]) => statusOf(t)).filter((s) => shouldPublish(before.get(s.team_id) as BudgetStatus, s));
}

async function charge(tx: Tx, events: LedgerEvent[], teamOf: (e: { team_id: string }) => TeamBalance, cards: readonly RateCard[]): Promise<void> {
  const lines = events.flatMap((e) => (e.kind === 'usage' ? usageLines(e, cards, teamOf(e).daily.periodKey) : []));
  if (lines.length > 0) {
    // Only lines that were really inserted are added up, so an event delivered twice is charged once.
    const inserted = await tx
      .insert(ledgerEntries)
      .values(lines)
      .onConflictDoNothing()
      .returning({ team_id: ledgerEntries.teamId, amountMc: ledgerEntries.amountMc, tokens: ledgerEntries.tokens });
    for (const l of inserted) {
      const team = teamOf(l);
      for (const row of [team.daily, team.monthly]) {
        row.spentMc -= l.amountMc;
        row.spentTokens += l.tokens;
        row.seq += 1;
      }
    }
  }
  // Admin commands are rare and the last one wins, so they are applied one by one, in order.
  for (const e of events) if (e.kind !== 'usage') await applyCommand(tx, e, teamOf(e));
}

async function applyCommand(tx: Tx, c: BudgetCommand, team: TeamBalance): Promise<void> {
  const row = team[c.period];
  const late = periodKey(c.period, Date.parse(c.ts)) < row.periodKey;
  const [inserted] = await tx
    .insert(ledgerEntries)
    .values({
      eventId: c.event_id,
      teamId: c.team_id,
      kind: c.kind,
      period: c.period,
      periodKey: row.periodKey,
      amountMc: c.kind === 'top_up' ? c.amount_mc : (c.limit_mc ?? 0) - (row.limitMc ?? 0),
      actor: c.actor,
      detail: {
        ...(c.kind === 'limit_change'
          ? { from: { limit_mc: row.limitMc, limit_tokens: row.limitTokens }, to: { limit_mc: c.limit_mc, limit_tokens: c.limit_tokens } }
          : {}),
        ...(late ? { late: true } : {}),
      },
      ts: new Date(c.ts),
    })
    .onConflictDoNothing()
    .returning({ id: ledgerEntries.eventId });
  if (!inserted) return;
  if (c.kind === 'top_up') {
    row.topUpMc += c.amount_mc;
  } else {
    row.limitMc = c.limit_mc;
    row.limitTokens = c.limit_tokens;
  }
  row.seq += 1;
}
