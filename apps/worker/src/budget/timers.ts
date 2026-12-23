import { schema } from '@tomato/db';
import { type BudgetStatus, periodKey } from '@tomato/shared';
import { and, eq, inArray, isNull, lt, or, sql } from '@tomato/db';
import type { Deps } from '../deps.ts';
import { lockTeams, NEAR_LIMIT, pairUp, publishStatuses, rollTeam, saveBalances, statusOf } from './balances.ts';

const { balances, teams } = schema;
const PAGE = 500;

const scope = (d: Deps) => (d.config.onlyTeams ? inArray(balances.teamId, d.config.onlyTeams) : undefined);

/**
 * Opens the new day or month for teams whose balance is still in an old one. Driven by a timer, not
 * by traffic: a team on deny sends no usage, so waiting for an event would lock it out for good.
 */
export async function rollDueTeams(d: Deps): Promise<boolean> {
  const now = d.config.now();
  const due = await d.db
    .selectDistinct({ id: balances.teamId })
    .from(balances)
    .innerJoin(teams, eq(teams.id, balances.teamId))
    .where(
      and(
        isNull(teams.deletedAt),
        or(
          and(eq(balances.period, 'daily'), lt(balances.periodKey, periodKey('daily', now))),
          and(eq(balances.period, 'monthly'), lt(balances.periodKey, periodKey('monthly', now))),
        ),
        scope(d),
      ),
    )
    .limit(PAGE);
  for (const { id } of due) {
    const status = await d.db.transaction(async (tx): Promise<BudgetStatus | null> => {
      // A locked row is being rolled by another worker or charged right now: the next round looks again.
      const team = (await lockTeams(tx, [id], true)).get(id);
      if (!team || !(await rollTeam(tx, team, now))) return null;
      await saveBalances(tx, [team.daily, team.monthly]);
      return statusOf(team);
    });
    if (status) await publishStatuses(d, [status]);
  }
  return due.length === PAGE;
}

/**
 * Sends the current status again for every team where a lost message would matter: on deny, close to
 * a limit, or changed recently. This repairs a crash between the commit and the publish. Repeats are
 * harmless, gateways ignore a `seq` they already have.
 */
export async function refreshStatuses(d: Deps, changedWithinS: number): Promise<boolean> {
  const grantMc = sql`(${balances.limitMc} + ${balances.topUpMc} - ${balances.carriedMc})`;
  const grantTokens = sql`(${balances.limitTokens} - ${balances.carriedTokens})`;
  // With a null limit the comparison is null, which counts as false. Every denied team also matches,
  // because its spend is at or above the whole grant; the second test covers a grant of zero or less.
  const ids = await d.db
    .selectDistinct({ id: balances.teamId })
    .from(balances)
    .innerJoin(teams, eq(teams.id, balances.teamId))
    .where(
      and(
        isNull(teams.deletedAt),
        or(
          sql`${balances.updatedAt} > now() - make_interval(secs => ${changedWithinS})`,
          sql`${balances.spentMc} > ${NEAR_LIMIT}::float8 * ${grantMc}`,
          sql`${balances.spentMc} >= ${grantMc}`,
          sql`${balances.spentTokens} > ${NEAR_LIMIT}::float8 * ${grantTokens}`,
          sql`${balances.spentTokens} >= ${grantTokens}`,
        ),
        scope(d),
      ),
    );
  let ok = true;
  for (let i = 0; i < ids.length; i += PAGE) {
    const page = ids.slice(i, i + PAGE).map((r) => r.id);
    const rows = await d.db.select().from(balances).where(inArray(balances.teamId, page));
    ok = (await publishStatuses(d, [...pairUp(rows).values()].map(statusOf))) && ok;
  }
  return ok;
}

/**
 * The refresh as a timer. The window starts two minutes before the last success, not two minutes
 * before now, so a top-up is not forgotten when Kafka was away for longer than that. After a restart
 * the last success is unknown, so the first round looks back a day.
 */
export function refreshRound(d: Deps): () => Promise<boolean> {
  let lastSuccess = Date.now() - 86_400_000;
  return async () => {
    const started = Date.now();
    if (!(await refreshStatuses(d, 120 + (started - lastSuccess) / 1000))) throw new Error('some budget statuses were not published');
    lastSuccess = started;
    return false;
  };
}
