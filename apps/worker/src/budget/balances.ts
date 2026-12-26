import { type BalanceRow, rollover, schema, toStatus, type Tx } from '@tomato/db';
import { type BudgetPeriodState, type BudgetStatus, type Period, PERIODS } from '@tomato/shared';
import { inArray, sql } from '@tomato/db';
import type { Deps } from '../deps.ts';
import { describeError, log } from '../log.ts';
import { metrics, published } from '../metrics.ts';

const { balances, ledgerEntries } = schema;

export type TeamBalance = Record<Period, BalanceRow>;
export type LedgerInsert = typeof ledgerEntries.$inferInsert;

/** Above this share of a grant, gateways get a fresh snapshot after every batch. */
export const NEAR_LIMIT = 0.8;

/**
 * Locks and reads the balance rows of these teams. Always in the same order, so two transactions that
 * need the same teams wait for each other instead of deadlocking.
 */
export async function lockTeams(tx: Tx, teamIds: string[], skipLocked = false): Promise<Map<string, TeamBalance>> {
  const rows = await tx
    .select()
    .from(balances)
    .where(inArray(balances.teamId, teamIds))
    .orderBy(balances.teamId, balances.period)
    .for('update', skipLocked ? { skipLocked: true } : undefined);
  return pairUp(rows);
}

export function pairUp(rows: BalanceRow[]): Map<string, TeamBalance> {
  const out = new Map<string, TeamBalance>();
  for (const daily of rows) {
    if (daily.period !== 'daily') continue;
    const monthly = rows.find((r) => r.teamId === daily.teamId && r.period === 'monthly');
    if (monthly) out.set(daily.teamId, { daily, monthly });
  }
  return out;
}

export const statusOf = (t: TeamBalance): BudgetStatus => toStatus([t.daily, t.monthly]) as BudgetStatus;

/**
 * Closes every period of a team that has ended by `now` and writes the ledger entries. The event ids
 * are built from team, period and key, so closing the same period twice changes nothing.
 */
export async function rollTeam(tx: Tx, team: TeamBalance, now: number): Promise<boolean> {
  const entries: LedgerInsert[] = [];
  for (const period of PERIODS) {
    const old = team[period];
    const r = rollover(old, now);
    if (!r) continue;
    const { next, closed } = r;
    const common = { teamId: old.teamId, period, ts: new Date(now), actor: 'system' };
    entries.push({
      ...common,
      eventId: `close:${old.teamId}:${period}:${closed.periodKey}`,
      kind: 'close_period',
      periodKey: closed.periodKey,
      // Closing moves no money. What the period ended with is in `detail`.
      amountMc: 0,
      detail: {
        limit_mc: old.limitMc, limit_tokens: old.limitTokens, top_up_mc: old.topUpMc, carried_mc: old.carriedMc, spent_mc: old.spentMc, spent_tokens: old.spentTokens,
        balance_mc: old.limitMc === null ? null : closed.balanceMc, debt_mc: closed.debtMc, debt_tokens: closed.debtTokens,
      },
    });
    if (next.carriedMc > 0 || next.carriedTokens > 0) {
      entries.push({
        ...common,
        eventId: `carry:${old.teamId}:${period}:${next.periodKey}`,
        kind: 'carry_forward',
        periodKey: next.periodKey,
        amountMc: -next.carriedMc,
        tokens: next.carriedTokens,
        detail: { from: closed.periodKey, debt_mc: closed.debtMc, debt_tokens: closed.debtTokens },
      });
    }
    team[period] = next;
    metrics.rollovers.inc();
  }
  if (entries.length === 0) return false;
  await tx.insert(ledgerEntries).values(entries).onConflictDoNothing();
  return true;
}

/** Writes locked rows back in one statement. */
export async function saveBalances(tx: Tx, rows: BalanceRow[]): Promise<void> {
  if (rows.length === 0) return;
  const from = (column: string) => sql.raw(`excluded.${column}`);
  await tx
    .insert(balances)
    .values(rows)
    .onConflictDoUpdate({
      target: [balances.teamId, balances.period],
      set: {
        periodKey: from('period_key'),
        limitMc: from('limit_mc'),
        limitTokens: from('limit_tokens'),
        topUpMc: from('top_up_mc'),
        carriedMc: from('carried_mc'),
        carriedTokens: from('carried_tokens'),
        spentMc: from('spent_mc'),
        spentTokens: from('spent_tokens'),
        seq: from('seq'),
        // The database clock, because the refresh compares against it.
        updatedAt: sql`now()`,
      },
    });
}

const near = (s: BudgetPeriodState): boolean =>
  (s.grant_mc !== null && s.spent_mc > NEAR_LIMIT * s.grant_mc) ||
  (s.grant_tokens !== null && s.spent_tokens > NEAR_LIMIT * s.grant_tokens);

/** Gateways only need to hear about changes that could alter a decision. */
export function shouldPublish(before: BudgetStatus, after: BudgetStatus): boolean {
  if (before.seq === after.seq) return false;
  const grantChanged = (['daily', 'monthly'] as const).some(
    (p) =>
      before[p].period_key !== after[p].period_key ||
      before[p].grant_mc !== after[p].grant_mc ||
      before[p].grant_tokens !== after[p].grant_tokens,
  );
  return before.status !== after.status || grantChanged || near(after.daily) || near(after.monthly);
}

/**
 * Called after the commit, never before: a gateway must not hear about a balance that was rolled
 * back. A failure here is only logged, because the periodic refresh sends the same state again.
 */
export async function publishStatuses(d: Deps, statuses: BudgetStatus[]): Promise<boolean> {
  const topic = d.config.topics.budgetStatus;
  const results = await Promise.allSettled(statuses.map((s) => d.producer.send(topic, s.team_id, s)));
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) log('warn', 'budget status not published, the refresh will send it', { error: describeError(failed.reason) });
  if (results.some((r) => r.status === 'fulfilled')) published(topic);
  return !failed;
}

