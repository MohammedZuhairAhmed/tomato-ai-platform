/**
 * What the team that owns an eval pack may spend on evals. It is a ceiling inside the team's own budget:
 * evals stop there, and what they do not use stays available for the team's customers.
 */
import { formatInr, inrToMc, type Period, PERIODS, periodEnd, periodKey } from '@tomato/shared';
import { and, eq, like, sql } from 'drizzle-orm';
import type { Executor } from './client.ts';
import { budgets, evalDatasets, ledgerEntries, teams } from './schema.ts';

/** Packs without a team belong to the platform. */
export const PLATFORM_TEAM = 'team_platform';
const SHARE = 10;
const WITHOUT_BUDGET_MC = inrToMc(25);

export const defaultEvalLimitMc = (limitMc: number | null): number | null => (limitMc === null ? null : Math.floor(limitMc / SHARE));

export interface EvalPart {
  period: Period;
  limit_mc: number;
  spent_mc: number;
  /** When it starts again. */
  resets_at: string;
}
export interface EvalBudget {
  team_id: string;
  team: string;
  /** Null means every provider. */
  allowed_providers: string[] | null;
  parts: EvalPart[];
  /** Also for a period without a limit, for the team's page. */
  spent: Record<Period, number>;
}

/** The ledger is 1 to 2 seconds behind, so a run can pass the limit by what is running at that moment. */
export async function evalBudget(db: Executor, teamId: string, now = new Date()): Promise<EvalBudget | null> {
  const [team] = await db.select().from(teams).where(eq(teams.id, teamId));
  if (!team || team.deletedAt) return null;
  const rows = await db.select().from(budgets).where(eq(budgets.teamId, teamId));
  // Lines carry the day they were charged to. A month is all its days.
  const spentIn = async (period: Period): Promise<number> => {
    const [r] = await db
      .select({ mc: sql<string>`coalesce(-sum(${ledgerEntries.amountMc}), 0)` })
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.teamId, teamId), eq(ledgerEntries.purpose, 'eval'), like(ledgerEntries.periodKey, `${periodKey(period, now)}%`)));
    return Number(r?.mc ?? 0);
  };
  const spent = { daily: await spentIn('daily'), monthly: await spentIn('monthly') };
  const part = (period: Period, limit_mc: number): EvalPart => ({ period, limit_mc, spent_mc: spent[period], resets_at: periodEnd(period, now).toISOString() });
  const parts = PERIODS.flatMap((period) => {
    const b = rows.find((r) => r.period === period);
    return b && b.limitMc !== null ? [part(period, Math.min(b.limitMc, b.evalLimitMc ?? defaultEvalLimitMc(b.limitMc) ?? 0))] : [];
  });
  if (team.createdViaEvalHook) return { team_id: team.id, team: team.name, allowed_providers: team.allowedProviders ?? null, parts: [part('daily', 0)], spent };
  return { team_id: team.id, team: team.name, allowed_providers: team.allowedProviders ?? null, parts: parts.length ? parts : [part('daily', WITHOUT_BUDGET_MC)], spent };
}

/** Null while there is something left, otherwise a sentence for people. */
export function evalsStopped(b: EvalBudget): string | null {
  const off = b.parts.find((p) => p.limit_mc === 0);
  if (off) return `Evals are switched off for the team "${b.team}": the part of its ${off.period} budget for evals is ₹0`;
  const used = b.parts.find((p) => p.spent_mc >= p.limit_mc);
  if (!used) return null;
  const at = new Date(used.resets_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  return `The team "${b.team}" has used ${formatInr(used.spent_mc)} of the ${formatInr(used.limit_mc)} of its ${used.period} budget that is for evals. It starts again on ${at} IST. The cases that are finished are kept, and the run can go on then`;
}

/** The team that pays for a run on this dataset. */
export async function payerOfDataset(db: Executor, datasetId: string): Promise<string> {
  const [d] = await db.select({ teamId: evalDatasets.teamId }).from(evalDatasets).where(eq(evalDatasets.id, datasetId));
  return d?.teamId ?? PLATFORM_TEAM;
}
