/** Custom routing policies: lists, the live preview, and what a team may not use of them. */
import 'server-only';
import { and, asc, eq, isNull, loadCatalogue, loadPricing, policyUsers, schema } from '@tomato/db';
import { readLatencies } from '@tomato/redis';
import { ApiError, type Catalogue, isPolicyId, type LeftOutReason, orderModels, type PolicyDefinition, policyModels, selectCard } from '@tomato/shared';
import { db, redis } from './clients.ts';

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

export interface PolicyOption {
  id: string;
  name: string;
  /** Models of the policy that this team may not use. */
  blocked: string[];
}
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
