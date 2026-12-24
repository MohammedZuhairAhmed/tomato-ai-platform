import { deleteTeam, schema, SYSTEM } from '@tomato/db';
import { and, eq, isNull, lt, sql } from '@tomato/db';
import type { Deps } from './deps.ts';
import { describeError, log } from './log.ts';
import { metrics } from './metrics.ts';
import { LOCKS } from './outbox.ts';
import { reconcileLedger, reconcileProviders } from './reconcile.ts';

const { apiKeys, balances, budgets, cacheEntries, teams } = schema;
/** Deletes run in pieces, so that no statement holds locks for long. */
const CHUNK = 5000;

/**
 * One round of housekeeping. The advisory lock belongs to one connection, held for the whole round,
 * so only one worker does this at a time and a crash releases it.
 */
export async function runMaintenance(d: Deps): Promise<boolean> {
  const client = await d.pool.connect();
  try {
    const r = await client.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [LOCKS.maintenance]);
    if (!r.rows[0]?.ok) return false;
    try {
      const jobs: [string, () => Promise<unknown>][] = [
        ['expired cache entries', () => deleteExpiredCache(d)],
        ['cache size cap', () => capCache(d)],
        ['published outbox rows', () => deleteOldOutbox(d)],
        ['outbox age', () => measureOutbox(d)],
        ['expired eval teams', () => expireHookTeams(d)],
        ['deleted eval teams', () => removeHookTeams(d)],
        ['reconciliation', () => reconcileOncePerHour(d)],
      ];
      const failed: string[] = [];
      for (const [name, job] of jobs) {
        // One broken job must not stop the others.
        await job().catch((e: unknown) => {
          failed.push(name);
          log('warn', 'maintenance job failed', { job: name, error: describeError(e) });
        });
      }
      if (failed.length) throw new Error(`maintenance jobs failed: ${failed.join(', ')}`);
    } finally {
      await client.query('select pg_advisory_unlock($1)', [LOCKS.maintenance]);
    }
  } finally {
    client.release();
  }
  return false;
}

async function inChunks(run: () => Promise<number | null>): Promise<number> {
  let total = 0;
  for (;;) {
    const n = (await run()) ?? 0;
    total += n;
    if (n < CHUNK) return total;
  }
}

export const deleteExpiredCache = (d: Deps): Promise<number> =>
  inChunks(async () => {
    const r = await d.db.execute(sql`delete from cache_entries where id in (select id from cache_entries where expires_at < now() limit ${CHUNK})`);
    return r.rowCount;
  });

/** Keeps each team, and each group of comparable entries, under its cap: entries with the fewest hits go first, the oldest of those first. */
export async function capCache(d: Deps): Promise<number> {
  let evicted = await capScopes(d);
  const cap = d.config.cacheMaxEntriesPerTeam;
  const over = await d.db
    .select({ teamId: cacheEntries.teamId, n: sql<number>`count(*)::int` })
    .from(cacheEntries)
    .groupBy(cacheEntries.teamId)
    .having(sql`count(*) > ${cap}`);
  for (const { teamId, n } of over) {
    if (d.config.onlyTeams && !d.config.onlyTeams.includes(teamId)) continue;
    const r = await d.db.execute(sql`delete from cache_entries where id in (
      select id from cache_entries where team_id = ${teamId} order by hit_count, created_at limit ${n - cap})`);
    evicted += r.rowCount ?? 0;
  }
  return evicted;
}

/** A lookup compares the question with every entry of its group, so the size of a group decides how long that takes. */
async function capScopes(d: Deps): Promise<number> {
  const scope = sql.raw('team_id, cache_epoch, system_hash, prompt_ref, route, context_hash, params_hash, guard_tokens');
  const only = d.config.onlyTeams ? sql`where team_id = any(${sql.param(d.config.onlyTeams)}::text[])` : sql``;
  const r = await d.db.execute(sql`
    with big as (select ${scope} from cache_entries ${only} group by ${scope} having count(*) > ${d.config.cacheMaxEntriesPerScope}),
    ranked as (select id, row_number() over (partition by ${scope} order by hit_count desc, created_at desc) as place from cache_entries join big using (${scope}))
    delete from cache_entries where id in (select id from ranked where place > ${d.config.cacheMaxEntriesPerScope})`);
  return r.rowCount ?? 0;
}

export const deleteOldOutbox = (d: Deps): Promise<number> =>
  inChunks(async () => {
    const r = await d.db.execute(sql`delete from config_outbox where id in (
      select id from config_outbox where published_at < now() - interval '7 days' limit ${CHUNK})`);
    return r.rowCount;
  });

async function measureOutbox(d: Deps): Promise<void> {
  const r = await d.db.execute<{ n: number; age: number }>(sql`
    select count(*)::int as n, coalesce(extract(epoch from now() - min(created_at)), 0)::float8 as age
    from config_outbox where published_at is null`);
  metrics.outboxPending.set(r.rows[0]?.n ?? 0);
  metrics.outboxAge.set(r.rows[0]?.age ?? 0);
}

/** Uses the same control-plane function as the admin, so gateways hear about it the same way. */
export async function expireHookTeams(d: Deps): Promise<number> {
  const expired = await d.db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.createdViaEvalHook, true), isNull(teams.deletedAt), lt(teams.expiresAt, sql`now()`)))
    .limit(500);
  for (const { id } of expired) await deleteTeam(d.db, id, SYSTEM, 'eval hook team expired');
  return expired.length;
}

/**
 * Removes eval hook teams for good a week after they were deleted. Ledger entries and the audit log
 * stay: they are the financial record, and they do not reference the team row.
 */
export async function removeHookTeams(d: Deps): Promise<number> {
  const old = await d.db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.createdViaEvalHook, true), lt(teams.deletedAt, sql`now() - interval '7 days'`)))
    .limit(500);
  for (const { id } of old) {
    await d.db.transaction(async (tx) => {
      await tx.delete(cacheEntries).where(eq(cacheEntries.teamId, id));
      await tx.delete(balances).where(eq(balances.teamId, id));
      await tx.delete(budgets).where(eq(budgets.teamId, id));
      await tx.delete(apiKeys).where(eq(apiKeys.teamId, id));
      await tx.delete(teams).where(eq(teams.id, id));
    });
  }
  return old.length;
}

/**
 * Hourly instead of daily: the check covers the open day and month, so a run just after midnight
 * would find an empty day. The marker is set after success, so a failed run is repeated.
 */
async function reconcileOncePerHour(d: Deps): Promise<void> {
  const hour = new Date().toISOString().slice(0, 13);
  const marker = `worker:reconciled:${hour}`;
  if (await d.redis.exists(marker)) return;
  await reconcileLedger(d);
  await reconcileProviders(d, new Date(Date.now() - 86_400_000).toISOString().slice(0, 10));
  await d.redis.set(marker, '1', 'EX', 7200);
}
