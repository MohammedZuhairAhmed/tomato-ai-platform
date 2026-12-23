/** Pure balance arithmetic. No I/O, so every rule here is covered by fast unit tests. */
import { type BudgetPeriodState, type BudgetStatus, type Period, periodKey } from '@tomato/shared';
import type { BalanceRow } from './schema.ts';

/** Spendable this period = limit + top-ups - debt carried in. Null means no limit. */
export const grantMc = (b: BalanceRow): number | null => (b.limitMc === null ? null : b.limitMc + b.topUpMc - b.carriedMc);
export const grantTokens = (b: BalanceRow): number | null =>
  b.limitTokens === null ? null : b.limitTokens - b.carriedTokens;

export const periodState = (b: BalanceRow): BudgetPeriodState => ({
  period_key: b.periodKey,
  grant_mc: grantMc(b),
  spent_mc: b.spentMc,
  grant_tokens: grantTokens(b),
  spent_tokens: b.spentTokens,
});

/** Which limit is used up, or null. "Balance <= 0" and "spent >= granted" are the same test. */
export function exhausted(s: BudgetPeriodState): 'inr' | 'tokens' | null {
  if (s.grant_mc !== null && s.spent_mc >= s.grant_mc) return 'inr';
  if (s.grant_tokens !== null && s.spent_tokens >= s.grant_tokens) return 'tokens';
  return null;
}

export function toStatus(rows: BalanceRow[]): BudgetStatus | null {
  const daily = rows.find((r) => r.period === 'daily');
  const monthly = rows.find((r) => r.period === 'monthly');
  if (!daily || !monthly) return null;
  const d = periodState(daily);
  const m = periodState(monthly);
  return {
    schema_version: 1,
    team_id: daily.teamId,
    // Both sequences only grow, so their sum does too.
    seq: daily.seq + monthly.seq,
    status: exhausted(d) || exhausted(m) ? 'deny' : 'allow',
    daily: d,
    monthly: m,
  };
}

export interface Rollover {
  next: BalanceRow;
  closed: { periodKey: string; balanceMc: number; debtMc: number; debtTokens: number };
}

/**
 * Closes the period a row is in and opens the one containing `now`. Unspent money does not carry
 * over; debt does. Skipped periods (a team idle for days) pay debt down with each unused limit.
 */
export function rollover(b: BalanceRow, now: number): Rollover | null {
  const key = periodKey(b.period, now);
  if (key <= b.periodKey) return null;
  const debt = (grant: number | null, spent: number) => (grant === null ? 0 : Math.max(0, spent - grant));
  const skipped = countPeriods(b.period, b.periodKey, key) - 1;
  const debtMc = debt(grantMc(b), b.spentMc);
  const debtTokens = debt(grantTokens(b), b.spentTokens);
  const paid = (owed: number, limit: number | null) => Math.max(0, owed - skipped * Math.max(0, limit ?? 0));
  return {
    closed: { periodKey: b.periodKey, balanceMc: (grantMc(b) ?? 0) - b.spentMc, debtMc, debtTokens },
    next: {
      ...b,
      periodKey: key,
      topUpMc: 0,
      carriedMc: paid(debtMc, b.limitMc),
      carriedTokens: paid(debtTokens, b.limitTokens),
      spentMc: 0,
      spentTokens: 0,
      seq: b.seq + 1,
    },
  };
}

export function countPeriods(period: Period, from: string, to: string): number {
  if (period === 'daily') return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
  const months = (k: string) => Number(k.slice(0, 4)) * 12 + Number(k.slice(5, 7));
  return months(to) - months(from);
}
