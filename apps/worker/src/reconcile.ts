import { raiseAlert } from '@tomato/redis';
import { inArray, type SQL, sql } from '@tomato/db';
import type { Deps } from './deps.ts';

export interface Drift {
  teamId: string;
  period: string;
  periodKey: string;
  balanceMc: number;
  ledgerMc: number;
  balanceTokens: number;
  ledgerTokens: number;
}

/**
 * Compares each open balance with the usage lines it was built from. Both are written in the same
 * transaction and this is one statement, so any difference is a bug or a manual edit, never timing.
 */
export async function findLedgerDrift(d: Deps): Promise<Drift[]> {
  const teamIds = d.config.onlyTeams;
  const scope: SQL = teamIds ? inArray(sql`b.team_id`, teamIds) : sql`true`;
  // The date limit only keeps old rows out of the scan: a month, plus the 30 days that a dead letter
  // message can wait before someone sends it again.
  const r = await d.db.execute<Record<string, string>>(sql`
    select b.team_id, b.period, b.period_key, b.spent_mc, b.spent_tokens,
           coalesce(-sum(l.amount_mc), 0) as ledger_mc, coalesce(sum(l.tokens), 0) as ledger_tokens
    from balances b
    left join ledger_entries l
      on l.team_id = b.team_id and l.kind = 'usage' and l.ts > now() - interval '70 days'
     and (case b.period when 'daily' then l.period_key else left(l.period_key, 7) end) = b.period_key
    where ${scope}
    group by b.team_id, b.period
    having b.spent_mc <> coalesce(-sum(l.amount_mc), 0) or b.spent_tokens <> coalesce(sum(l.tokens), 0)`);
  return r.rows.map((x) => ({
    teamId: String(x.team_id),
    period: String(x.period),
    periodKey: String(x.period_key),
    balanceMc: Number(x.spent_mc),
    ledgerMc: Number(x.ledger_mc),
    balanceTokens: Number(x.spent_tokens),
    ledgerTokens: Number(x.ledger_tokens),
  }));
}

export async function reconcileLedger(d: Deps): Promise<Drift[]> {
  const drift = await findLedgerDrift(d);
  for (const x of drift) {
    await raiseAlert(d.redis, {
      id: `ledger-drift:${x.teamId}:${x.period}`,
      severity: 'critical',
      message: `Balance and ledger disagree for ${x.teamId}, ${x.period} ${x.periodKey}: balance ${x.balanceMc} mc / ${x.balanceTokens} tokens, ledger ${x.ledgerMc} mc / ${x.ledgerTokens} tokens`,
    });
  }
  return drift;
}

export interface ProviderUsageReport {
  provider: string;
  tokens: number;
}

/** Providers and the ledger cut the day at slightly different moments, so small gaps are normal. */
const PROVIDER_TOLERANCE = 0.02;

/**
 * Compares one UTC day of the ledger with what the providers say they billed. The reports need
 * provider admin keys, which the platform does not hold, so this does nothing until `fetchProviderUsage`
 * is configured.
 */
export async function reconcileProviders(d: Deps, day: string): Promise<string[]> {
  const fetchUsage = d.config.fetchProviderUsage;
  if (!fetchUsage) return [];
  const reports = await fetchUsage(day);
  const r = await d.db.execute<{ provider: string; tokens: string }>(sql`
    select provider, sum(tokens) as tokens from ledger_entries
    where kind = 'usage' and ts >= ${`${day}T00:00:00Z`}::timestamptz and ts < ${`${day}T00:00:00Z`}::timestamptz + interval '1 day'
    group by provider`);
  const gaps: string[] = [];
  for (const { provider, tokens } of reports) {
    const ours = Number(r.rows.find((x) => x.provider === provider)?.tokens ?? 0);
    if (Math.abs(ours - tokens) <= PROVIDER_TOLERANCE * Math.max(ours, tokens)) continue;
    gaps.push(provider);
    await raiseAlert(d.redis, {
      id: `provider-gap:${provider}`,
      severity: 'warning',
      message: `${provider} reports ${tokens} tokens for ${day}, the ledger has ${ours}`,
    });
  }
  return gaps;
}
