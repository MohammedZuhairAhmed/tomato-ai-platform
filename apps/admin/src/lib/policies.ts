/** Custom routing policies: lists, the live preview, and what a team may not use of them. */
import 'server-only';
import { and, asc, eq, inArray, isNull, loadCatalogue, loadPricing, policyUsers, schema } from '@tomato/db';
import { readLatencies } from '@tomato/redis';
import { ApiError, blendedUsd, type Catalogue, eachProviderFirst, isPolicyId, type LeftOutReason, orderModels, POLICIES, type Policy, type PolicyDefinition, policyModels, rankStandard, selectCard } from '@tomato/shared';
import { db, redis } from './clients.ts';
import { listProviders } from './providers.ts';

const { routingPolicies, teams } = schema;

const view = (p: typeof routingPolicies.$inferSelect, users: { id: string; name: string }[] = []) => ({
  id: p.id, name: p.name, description: p.description, definition: p.definition, revision: p.revision, version: p.version, created_by: p.createdBy, updated_at: p.updatedAt.toISOString(), teams: users,
});
export type PolicyView = ReturnType<typeof view>;

export async function listPolicies(): Promise<PolicyView[]> {
  const [rows, users] = await Promise.all([db().select().from(routingPolicies).where(isNull(routingPolicies.deletedAt)).orderBy(asc(routingPolicies.name)), policyUsers(db())]);
  return rows.map((p) => view(p, users.get(p.id)));
}
export async function getPolicy(id: string): Promise<PolicyView | null> {
  const [p] = await db().select().from(routingPolicies).where(and(eq(routingPolicies.id, id), isNull(routingPolicies.deletedAt)));
  return p ? view(p, (await policyUsers(db())).get(id)) : null;
}

export interface StandardPolicy {
  id: Policy;
  title: string;
  about: string;
  teams: { id: string; name: string }[];
}
const STANDARD: Record<Policy, [title: string, about: string]> = {
  cheapest: ['Cheapest', 'The lowest price first, counted as 3 input tokens for 1 output token.'],
  fastest: ['Fastest', 'The shortest time to the first byte first, as the gateways measure it. Now and then a model without a recent time is tried first.'],
  best_quality: ['Best quality', 'The highest quality rank first.'],
};
/** They are part of the code: every team can use them, and nobody can change them. */
export async function standardPolicies(): Promise<StandardPolicy[]> {
  const users = await policyUsers(db());
  return POLICIES.map((id) => ({ id, title: STANDARD[id][0], about: STANDARD[id][1], teams: users.get(id) ?? [] }));
}
/** The order right now for a team without a list of its own, made by the same functions that the gateways use. */
export async function previewStandard(policy: Policy): Promise<Preview> {
  const [catalogue, cards] = await Promise.all([loadCatalogue(db()), loadPricing(db())]);
  const card = selectCard(cards, Date.now());
  const open = catalogue.policyModels.filter((m) => catalogue.mayUse(null, m.provider));
  const models = open.filter((m) => card.models[m.id]);
  const times = await readLatencies(redis(), models, 'stream').catch(() => new Map<string, number>());
  const order = eachProviderFirst(rankStandard(models, policy, card, (m) => times.get(m.id)));
  return {
    order: order.map((m) => ({ id: m.id, provider: m.provider, usd: blendedUsd(m.id, card), ms: Math.round(times.get(m.id) ?? m.defaultTtfbMs), measured: times.has(m.id), quality: m.qualityRank, score: null, own: true })),
    left_out: catalogue.policyModels.filter((m) => !models.includes(m)).map((m) => ({ id: m.id, reason: open.includes(m) ? REASONS.no_price : `Only teams that list it may use the provider ${m.provider}` })),
    speed_ignored: false,
    one_provider: new Set(order.map((m) => m.provider)).size === 1,
  };
}

export interface PolicyOption {
  id: string;
  name: string;
  /** Models of the policy that this team may not use. */
  blocked: string[];
}
export interface ModelChoices {
  models: { id: string; provider: string }[];
  /** Models that exist and cannot be chosen yet, with what is missing. */
  later: { id: string; provider: string; reason: string }[];
}
export async function modelChoices(): Promise<ModelChoices> {
  const [providers, catalogue] = await Promise.all([listProviders(), loadCatalogue(db())]);
  const models = catalogue.policyModels.map((m) => ({ id: m.id, provider: m.provider }));
  const later = providers.flatMap((p) => {
    const key = p.keys.some((k) => k.state === 'in_use' || k.state === 'spare');
    return p.models
      .filter((m) => !catalogue.find(m.id))
      .map((m) => ({ id: m.id, provider: p.id, reason: !p.allowed ? 'not on the list of providers' : !key ? 'needs a key' : !(m.check?.ok && m.check_is_current) ? 'not checked yet' : 'switched off' }));
  });
  return { models, later };
}

/** Teams that use the policy and may not use one of its providers. They skip those models. */
export async function teamsThatSkip(policy: PolicyView): Promise<{ id: string; name: string; providers: string[] }[]> {
  const named = policyModels(policy.definition);
  if (!named || policy.teams.length === 0) return [];
  const [catalogue, rows] = await Promise.all([loadCatalogue(db()), db().select({ id: teams.id, allowed: teams.allowedProviders }).from(teams).where(inArray(teams.id, policy.teams.map((t) => t.id)))]);
  const wanted = [...new Set(named.flatMap((m) => catalogue.find(m)?.provider ?? []))];
  return policy.teams.flatMap((t) => {
    const blocked = wanted.filter((p) => !catalogue.mayUse(rows.find((r) => r.id === t.id)?.allowed ?? null, p));
    return blocked.length ? [{ ...t, providers: blocked }] : [];
  });
}

/** For the preview: what a policy leads to depends on the team. */
export const teamNames = (): Promise<{ id: string; name: string }[]> =>
  db().select({ id: teams.id, name: teams.name }).from(teams).where(and(isNull(teams.deletedAt), eq(teams.createdViaEvalHook, false))).orderBy(asc(teams.name)).limit(500);

/** For the selects of a team. Without a team: what a new one would be allowed. */
export async function policyOptions(allowed: string[] | null = null): Promise<PolicyOption[]> {
  const [list, catalogue] = await Promise.all([listPolicies(), loadCatalogue(db())]);
  return list.map((p) => ({ id: p.id, name: p.name, blocked: (policyModels(p.definition) ?? []).filter((id) => !usable(catalogue, id, allowed)) }));
}
const usable = (c: Catalogue, id: string, allowed: string[] | null): boolean => {
  const m = c.find(id);
  return m !== undefined && c.mayUse(allowed, m.provider);
};

/** What to show for the policy of a team: the name of a custom one, not its id. */
export async function policyNames(): Promise<(policy: string) => string> {
  const names = new Map((await listPolicies()).map((p) => [p.id, p.name]));
  return (policy) => (isPolicyId(policy) ? (names.get(policy) ?? 'unknown policy') : policy);
}

const REASONS: Record<Exclude<LeftOutReason, 'not_available'>, string> = {
  no_price: 'It has no price, so its use could not be charged',
  too_expensive: 'It costs more than the price limit',
  too_slow: 'It is slower than the speed limit',
  not_listed: 'It is not on the list, and "other models" is off',
};

export interface Preview {
  order: { id: string; provider: string; usd: number; ms: number; measured: boolean; quality: number; score: number | null; own: boolean }[];
  left_out: { id: string; reason: string }[];
  speed_ignored: boolean;
  /** Everything is at one provider, so an outage there stops the team. */
  one_provider: boolean;
}

/** The order right now, made by the same function that the gateways route with. */
export async function previewPolicy(definition: PolicyDefinition, teamId: string | null): Promise<Preview> {
  let allowed: string[] | null = null;
  if (teamId) {
    const [t] = await db().select({ allowed: teams.allowedProviders }).from(teams).where(and(eq(teams.id, teamId), isNull(teams.deletedAt)));
    if (!t) throw new ApiError('not_found', `No team with id ${teamId}`);
    allowed = t.allowed ?? null;
  }
  const [catalogue, cards] = await Promise.all([loadCatalogue(db()), loadPricing(db())]);
  const mine = catalogue.policyModels.filter((m) => catalogue.mayUse(allowed, m.provider));
  // Without Redis the expected times are shown, as in a gateway that has no samples.
  const times = await readLatencies(redis(), mine, 'stream').catch(() => new Map<string, number>());
  const r = orderModels(definition, mine, { card: selectCard(cards, Date.now()), latencyMs: (m) => times.get(m.id) });

  const who = teamId ? 'This team may not use' : 'Only teams that list it may use';
  const why = (id: string): string => {
    const m = catalogue.find(id);
    return m ? `${who} the provider ${m.provider}` : 'It is switched off or does not exist any more';
  };
  const left_out = r.left_out.map(({ id, reason }) => ({ id, reason: reason === 'not_available' ? why(id) : REASONS[reason] }));
  // A model of a provider that is out of reach would otherwise be missing without a word.
  for (const m of catalogue.policyModels) if (!mine.includes(m) && !left_out.some((l) => l.id === m.id)) left_out.push({ id: m.id, reason: why(m.id) });
  return {
    order: r.order.map((o) => ({ id: o.model.id, provider: o.model.provider, usd: o.usd, ms: Math.round(o.ms), measured: o.measured, quality: o.model.qualityRank, score: o.score, own: o.own })),
    left_out,
    speed_ignored: r.speed_ignored,
    one_provider: new Set(r.order.map((o) => o.model.provider)).size === 1,
  };
}
