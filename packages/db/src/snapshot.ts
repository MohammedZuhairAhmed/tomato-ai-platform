/** Read side for the gateway: the whole config at boot, and one key's config on a cache miss. */
import {
  type BudgetStatus, GLOBAL_KEY, type GlobalConfig, type KeyConfig, type PolicyConfig, type PromptConfig, type PromptVersion, type ProviderConfig, type RateCard, type TeamConfig,
} from '@tomato/shared';
import { and, eq, gt, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { toStatus } from './balance.ts';
import type { Db } from './client.ts';
import { loadProviders, toKeyConfig, toPolicyConfig, toRateCard, toTeamConfig } from './control.ts';
import { apiKeys, balances, platformSettings, prompts, promptVersions, providerKeys, rateCards, routingPolicies, teams } from './schema.ts';

export interface TeamBundle {
  key: KeyConfig;
  team: TeamConfig;
  budget: BudgetStatus | null;
}

export interface Snapshot {
  teams: TeamConfig[];
  keys: KeyConfig[];
  prompts: PromptConfig[];
  pricing: RateCard[];
  budgets: BudgetStatus[];
  global: GlobalConfig;
  policies: PolicyConfig[];
  providers: ProviderConfig[];
}

/** One status per team, in one pass: looking through all balances for each team took seconds with 10,000 teams. */
function statuses(teamIds: string[], rows: (typeof balances.$inferSelect)[]): BudgetStatus[] {
  const byTeam = new Map<string, typeof rows>();
  for (const r of rows) byTeam.set(r.teamId, [...(byTeam.get(r.teamId) ?? []), r]);
  return teamIds.flatMap((id) => toStatus(byTeam.get(id) ?? []) ?? []);
}

export async function loadPricing(db: Db): Promise<RateCard[]> {
  return (await db.select().from(rateCards)).map(toRateCard);
}

export const loadPolicies = async (db: Db): Promise<PolicyConfig[]> => (await db.select().from(routingPolicies)).map(toPolicyConfig);

export async function loadPrompts(db: Db): Promise<PromptConfig[]> {
  const rows = await db
    .select()
    .from(prompts)
    .leftJoin(promptVersions, and(eq(promptVersions.promptId, prompts.id), eq(promptVersions.version, prompts.liveVersion)));
  return rows.map(({ prompts: p, prompt_versions: v }) => ({
    prompt_id: p.id,
    name: p.name,
    revision: p.revision,
    live: v ? { version: v.version, template: v.template, variables: v.variables } : null,
    revoked: p.revokedVersions,
  }));
}

/**
 * Teams made by the public eval hook are left out: there can be many, most are never used again, and
 * their keys are read through on first use.
 */
export async function loadSnapshot(db: Db): Promise<Snapshot> {
  const live = and(isNull(teams.deletedAt), eq(teams.createdViaEvalHook, false));
  const [teamRows, keyRows, promptConfigs, pricing, balanceRows, settings, policies, providers] = await Promise.all([
    db.select().from(teams).where(live),
    db.select({ k: apiKeys }).from(apiKeys).innerJoin(teams, eq(teams.id, apiKeys.teamId)).where(live),
    loadPrompts(db),
    loadPricing(db),
    db.select({ b: balances }).from(balances).innerJoin(teams, eq(teams.id, balances.teamId)).where(live),
    db.select().from(platformSettings).where(eq(platformSettings.key, GLOBAL_KEY)),
    loadPolicies(db),
    loadProviders(db),
  ]);
  return {
    teams: teamRows.map(toTeamConfig),
    keys: keyRows.map((r) => toKeyConfig(r.k)),
    prompts: promptConfigs,
    pricing,
    budgets: statuses(teamRows.map((t) => t.id), balanceRows.map((r) => r.b)),
    global: {
      id: GLOBAL_KEY,
      revision: settings[0]?.revision ?? 1,
      cache_epoch: (settings[0]?.value as { cache_epoch?: number } | undefined)?.cache_epoch ?? 1,
    },
    policies,
    providers,
  };
}

/** Everything needed to serve a key the gateway has not seen yet, in one round trip. */
export async function loadByKeyHash(db: Db, keyHash: string): Promise<TeamBundle | null> {
  const rows = await db
    .select()
    .from(apiKeys)
    .innerJoin(teams, eq(teams.id, apiKeys.teamId))
    .leftJoin(balances, eq(balances.teamId, teams.id))
    .where(eq(apiKeys.keyHash, keyHash));
  const first = rows[0];
  if (!first) return null;
  return {
    key: toKeyConfig(first.api_keys),
    team: toTeamConfig(first.teams),
    budget: toStatus(rows.flatMap((r) => (r.balances ? [r.balances] : []))),
  };
}

/** Current state of teams the gateway already knows. Used by the periodic reconcile. */
export async function loadTeams(db: Db, ids: string[]): Promise<{ teams: TeamConfig[]; budgets: BudgetStatus[]; keys: KeyConfig[] }> {
  if (ids.length === 0) return { teams: [], budgets: [], keys: [] };
  const [t, b, k] = await Promise.all([
    db.select().from(teams).where(inArray(teams.id, ids)),
    db.select().from(balances).where(inArray(balances.teamId, ids)),
    db.select().from(apiKeys).where(inArray(apiKeys.teamId, ids)),
  ]);
  return {
    teams: t.map(toTeamConfig),
    budgets: statuses(t.map((x) => x.id), b),
    keys: k.map(toKeyConfig),
  };
}

export async function loadPromptVersion(db: Db, promptId: string, version: number): Promise<PromptVersion | null> {
  const [v] = await db
    .select()
    .from(promptVersions)
    .where(and(eq(promptVersions.promptId, promptId), eq(promptVersions.version, version)));
  return v ? { version: v.version, template: v.template, variables: v.variables } : null;
}

/** The sealed text of keys a gateway does not have yet. The only place that reads it. */
export async function loadSealedKeys(db: Db, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: providerKeys.id, sealed: providerKeys.sealed }).from(providerKeys).where(and(inArray(providerKeys.id, ids), isNotNull(providerKeys.sealed), isNull(providerKeys.removedAt)));
  return new Map(rows.map((r) => [r.id, r.sealed as string]));
}

export const activeTeam = and(isNull(teams.deletedAt), or(isNull(teams.expiresAt), gt(teams.expiresAt, new Date())));
