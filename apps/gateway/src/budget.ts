import {
  ApiError, type BudgetPeriodState, type BudgetStatus, formatInr, inrToMc, type Period, PERIODS, periodEnd, periodKey, secondsUntil, type TeamConfig,
} from '@tomato/shared';
import { settings } from './settings.ts';

interface Spend {
  mc: number;
  tokens: number;
}
export interface Grant {
  mc: number | null;
  tokens: number | null;
}

const when = (d: Date): string =>
  `${d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })} IST`;

/**
 * The budget view of one gateway. Three sources, from slow and exact to fast and rough:
 *   1. the ledger's own balance, pushed over Kafka
 *   2. the shared spend counter in Redis, read in the same Lua call as the rate limit
 *   3. what this gateway spent since (1), so a limit still holds when Kafka and Redis are down
 * Any of them can refuse. Only the ledger decides what a team owes.
 */
export class BudgetGuard {
  /** Spend by this gateway since the last pushed balance, per `<team>:<period key>`. */
  private readonly local = new Map<string, Spend>();
  private readonly pools = { eval: 0, seeded: 0 };
  private poolDay = '';

  constructor(private readonly status: (teamId: string) => BudgetStatus | undefined) {}

  onStatus(b: BudgetStatus): void {
    for (const p of PERIODS) this.local.delete(`${b.team_id}:${b[p].period_key}`);
  }

  /** What a team may spend in the current period, for the Lua call. */
  grants(teamId: string, now = Date.now()): Record<Period, Grant> {
    const s = this.status(teamId);
    const grant = (p: Period): Grant => {
      if (!s) return { mc: null, tokens: null };
      const cur = current(s[p], periodKey(p, now));
      return { mc: cur.grant_mc, tokens: cur.grant_tokens };
    };
    return { daily: grant('daily'), monthly: grant('monthly') };
  }

  /** Sources 1 and 3. No I/O. */
  check(team: TeamConfig, now = Date.now()): void {
    const s = this.status(team.id);
    if (s) {
      for (const period of PERIODS) {
        const cur = current(s[period], periodKey(period, now));
        const own = this.local.get(`${team.id}:${cur.period_key}`) ?? { mc: 0, tokens: 0 };
        if (cur.grant_mc !== null && cur.spent_mc + own.mc >= cur.grant_mc) throw this.exceeded(team.id, period, 'inr', now);
        if (cur.grant_tokens !== null && cur.spent_tokens + own.tokens >= cur.grant_tokens) throw this.exceeded(team.id, period, 'tokens', now);
      }
    }
    const pool = poolOf(team);
    if (this.poolDay === periodKey('daily', now) && this.pools[pool] >= inrToMc(settings.dailyCapInr[pool])) {
      throw new ApiError('budget_exceeded', `The platform's daily spending cap of ₹${settings.dailyCapInr[pool]} is reached. It resets at ${when(periodEnd('daily', now))}.`, {
        retryAfterS: secondsUntil(periodEnd('daily', now), now),
      });
    }
  }

  exceeded(teamId: string, period: Period, kind: 'inr' | 'tokens', now = Date.now()): ApiError {
    const g = this.grants(teamId, now)[period];
    const limit = kind === 'inr' ? formatInr(g.mc ?? 0) : `${(g.tokens ?? 0).toLocaleString('en-IN')} tokens`;
    const end = periodEnd(period, now);
    const name = period === 'daily' ? 'daily' : 'monthly';
    return new ApiError('budget_exceeded', `This team's ${name} budget of ${limit} is used up. It resets on ${when(end)}, or ask an admin for a top-up.`, {
      retryAfterS: secondsUntil(end, now),
      extra: { period, limit, resets_at: end.toISOString() },
    });
  }

  record(team: TeamConfig, mc: number, tokens: number, at: number): void {
    for (const p of PERIODS) {
      const id = `${team.id}:${periodKey(p, at)}`;
      const own = this.local.get(id) ?? { mc: 0, tokens: 0 };
      this.local.set(id, { mc: own.mc + mc, tokens: own.tokens + tokens });
    }
    if (this.poolDay !== periodKey('daily', at)) this.setPools(periodKey('daily', at), 0, 0);
    this.pools[poolOf(team)] += mc;
  }

  /** Platform-wide totals, read from Redis about once a second. */
  setPools(day: string, evalMc: number, seededMc: number): void {
    this.poolDay = day;
    this.pools.eval = evalMc;
    this.pools.seeded = seededMc;
  }

  /** How much of today's shared cap for normal teams is used, from 0 to 1 and above. */
  seededShare(now = Date.now()): number {
    if (this.poolDay !== periodKey('daily', now)) return 0;
    return settings.dailyCapInr.seeded > 0 ? this.pools.seeded / inrToMc(settings.dailyCapInr.seeded) : Number.POSITIVE_INFINITY;
  }

  /** Drops counters of past periods. */
  prune(now = Date.now()): void {
    const live = new Set(PERIODS.map((p) => periodKey(p, now)));
    for (const id of this.local.keys()) if (!live.has(id.slice(id.lastIndexOf(':') + 1))) this.local.delete(id);
  }
}

export const poolOf = (t: TeamConfig): 'eval' | 'seeded' => (t.created_via_eval_hook ? 'eval' : 'seeded');

/**
 * At midnight the pushed balance still belongs to yesterday for a moment. Until the new one arrives,
 * the new period starts empty with yesterday's overshoot taken off, which is what the ledger will do.
 */
function current(s: BudgetPeriodState, key: string): BudgetPeriodState {
  if (s.period_key === key) return s;
  const less = (grant: number | null, spent: number) => (grant === null ? null : grant - Math.max(0, spent - grant));
  return { period_key: key, grant_mc: less(s.grant_mc, s.spent_mc), spent_mc: 0, grant_tokens: less(s.grant_tokens, s.spent_tokens), spent_tokens: 0 };
}
