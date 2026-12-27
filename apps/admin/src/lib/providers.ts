/** Providers and their key pools, as the admin app shows and changes them. A key is locked here and can never be read back. */
import 'server-only';
import { type Actor, addProviderKey, and, asc, eq, isNull, loadPricing, loadProviders, type ModelInput, removeProviderKey, schema, switchProviderKey } from '@tomato/db';
import { clearAlert, keys } from '@tomato/redis';
import {
  ApiError, type Catalogue, checkFingerprint, type CheckResult, isAllowedProvider, listedModel, listedProvider, type ModelInfo, newUlid, policyModels, PROVIDER_LIST, type ProviderConfig, selectCard, sha256,
} from '@tomato/shared';
import { assertPublicName } from '@tomato/shared/address';
import { isPublicKey, seal, sealContext } from '@tomato/shared/sealing';
import { db, redis } from './clients.ts';
import { askGateway } from './gateway.ts';
import { setKnown } from './schemas.ts';

const { providerKeys, providerModels, providers, routingPolicies, teams } = schema;
/** Gateways write their own keys every 10 seconds. */
const ENV_KEYS_STALE_MS = 60_000;

/** The gateway tests a key before it is used, and only answers with the token. So both settings are needed. */
export const keyStorageReady = (): boolean => isPublicKey(process.env.PROVIDER_KEYS_PUBLIC) && Boolean(process.env.INTERNAL_TOKEN);

/** Brings the checks in schemas.ts up to date. Call it before a body that names a provider or a model is read. */
export const refreshKnown = async (): Promise<Catalogue> => setKnown(await loadProviders(db()));

export interface KeyView {
  /** Null for a key from the server's settings, which can only be changed there. */
  id: string | null;
  name: string;
  label: string;
  org: string;
  /** `paused`: by an admin. `off`: the provider refused it. `resting`: until a time, by itself. */
  state: 'in_use' | 'spare' | 'paused' | 'off' | 'resting';
  until: string | null;
  reason: string;
  added_by: string | null;
  added_at: string | null;
}
interface SharedState {
  state: 'off' | 'paused';
  until: number | null;
  reason: string;
}

const parse = <T>(s: string): T | null => {
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
};

/** Labels and organisations of the keys in the gateways' settings. Two gateways normally have the same. */
async function envKeys(provider: string): Promise<{ label: string; org: string }[]> {
  const all = Object.values(await redis().hgetall(keys.envKeys)).flatMap((v) => {
    const g = parse<{ at: string; keys: { provider: string; label: string; org: string }[] }>(v);
    return g && Date.now() - Date.parse(g.at) < ENV_KEYS_STALE_MS ? g.keys : [];
  });
  return [...new Map(all.filter((k) => k.provider === provider).map((k) => [k.label, { label: k.label, org: k.org }])).values()];
}

/** In the order in which gateways try them. */
export async function listKeys(provider: string): Promise<KeyView[]> {
  const { id, name, label, org, enabled, createdBy, createdAt } = providerKeys;
  const [rows, fromEnv, states] = await Promise.all([
    db().select({ id, name, label, org, enabled, createdBy, createdAt }).from(providerKeys).where(and(eq(providerKeys.providerId, provider), isNull(providerKeys.removedAt))).orderBy(asc(providerKeys.position), asc(id)),
    envKeys(provider),
    redis().hgetall(keys.providerKeys(provider)),
  ]);
  let first = true;
  const state = (l: string, on: boolean): Pick<KeyView, 'state' | 'until' | 'reason'> => {
    if (!on) return { state: 'paused', until: null, reason: '' };
    const s = states[l] ? parse<SharedState>(states[l]) : null;
    if (s && (s.until === null || s.until > Date.now())) return { state: s.state === 'off' ? 'off' : 'resting', until: s.until === null ? null : new Date(s.until).toISOString(), reason: s.reason };
    const usable = first ? 'in_use' : 'spare';
    first = false;
    return { state: usable, until: null, reason: '' };
  };
  return [
    ...rows.map((k) => ({ id: k.id, name: k.name, label: k.label, org: k.org, ...state(k.label, k.enabled), added_by: k.createdBy, added_at: k.createdAt.toISOString() })),
    ...fromEnv.map((k) => ({ id: null, name: '', label: k.label, org: k.org, ...state(k.label, true), added_by: null, added_at: null })),
  ];
}

interface Named {
  id: string;
  name: string;
}
/** With everything a page shows about them: keys, models with prices and checks, and who uses them. */
export async function listProviders() {
  const { id, name, allowedProviders } = teams;
  const { id: modelId, checkedAt, checkResult } = providerModels;
  const [all, checks, cards, teamRows, policies] = await Promise.all([
    loadProviders(db()),
    db().select({ id: modelId, at: checkedAt, result: checkResult }).from(providerModels).where(isNull(providerModels.deletedAt)),
    loadPricing(db()),
    db().select({ id, name, allowed: allowedProviders }).from(teams).where(and(isNull(teams.deletedAt), eq(teams.createdViaEvalHook, false))).orderBy(asc(name)),
    db().select({ id: routingPolicies.id, name: routingPolicies.name, definition: routingPolicies.definition }).from(routingPolicies).where(isNull(routingPolicies.deletedAt)).orderBy(asc(routingPolicies.name)),
  ]);
  const card = selectCard(cards, Date.now());
  const checkOf = new Map(checks.map((c) => [c.id, c]));
  const view = async ({ keys: _k, deleted: _d, ...p }: ProviderConfig) => {
    const ids = new Set(p.models.map((m) => m.id));
    const l = p.kind === 'builtin' ? undefined : listedProvider(p.id);
    return {
      ...p,
      allowed: isAllowedProvider(p),
      /** Null for one that is not on the list in the code. */
      list: l ? { source: l.source, new_models: l.models.filter((m) => !ids.has(m.id)).map((m) => m.id) } : null,
      fx: card.fx_usd_inr,
      keys: await listKeys(p.id),
      models: p.models.map((m) => {
        const check = checkOf.get(m.id);
        const price = card.models[m.id]?.usd ?? null;
        const own = listedModel(p.id, m.id)?.usd;
        /** Only when it is another one than ours. */
        const list_price = own && !(price && samePrice(own, price)) ? own : null;
        return { ...m, price, list_price, checked_at: check?.at?.toISOString() ?? null, check: check?.result ?? null, check_is_current: check?.result?.fingerprint === checkFingerprint(p, m) };
      }),
      /** Teams that name this provider. Those without a list are not here. */
      teams: teamRows.filter((t) => t.allowed?.includes(p.id)).map(({ id, name }): Named => ({ id, name })),
      policies: policies.filter((x) => policyModels(x.definition)?.some((m) => ids.has(m))).map(({ id, name }): Named => ({ id, name })),
    };
  };
  const live = all.filter((p) => !p.deleted);
  // OpenAI and Anthropic first, then the others in the order they were added.
  return Promise.all([...['openai', 'anthropic'].flatMap((id) => live.find((p) => p.id === id) ?? []), ...live.filter((p) => p.kind !== 'builtin')].map(view));
}
export type ProviderView = Awaited<ReturnType<typeof listProviders>>[number];
export type ModelView = ProviderView['models'][number];
const samePrice = (a: ModelInfo['usd'], b: ModelInfo['usd']): boolean => a.input === b.input && a.cached === b.cached && a.cacheWrite === b.cacheWrite && a.output === b.output;

/** What "Add provider" offers. */
export async function providerChoices() {
  const [there, cards] = await Promise.all([loadProviders(db()), loadPricing(db())]);
  const fx = selectCard(cards, Date.now()).fx_usd_inr;
  return PROVIDER_LIST.map((l) => ({ id: l.id, name: l.name, source: l.source, fx, added: there.some((p) => p.id === l.id && !p.deleted), models: l.models.map((m) => ({ id: m.id, usd: m.usd })) }));
}
export type ProviderChoice = Awaited<ReturnType<typeof providerChoices>>[number];

/** Every team that can be chosen for a provider. Those of the test hook come and go by themselves. */
export const teamChoices = (): Promise<Named[]> =>
  db().select({ id: teams.id, name: teams.name }).from(teams).where(and(isNull(teams.deletedAt), eq(teams.createdViaEvalHook, false))).orderBy(asc(teams.name));

/** Throws a clear 400 for a name that points inside our own network. */
export async function checkName(baseUrl: string): Promise<void> {
  await assertPublicName(baseUrl).catch((e: unknown) => {
    throw new ApiError('invalid_request', (e as Error).message, { param: 'base_url' });
  });
}

interface ModelFields {
  upstream_id: string;
  quality_rank: number;
  default_ttfb_ms: number;
  caps: { tools: boolean; jsonSchema: boolean; sampling: boolean; stop: boolean; reasoningEffort?: boolean | undefined; reasoningOff?: boolean | undefined; alwaysThinks?: boolean | undefined; forcedToolChoice?: boolean | undefined };
  price: { input: number; output: number; cached?: number | undefined; cache_write?: number | undefined };
}
/** From the names on the wire to those in the database. Only the fields that were sent. */
export function toModelInput<T extends Partial<ModelFields>>(b: T): Partial<ModelInput> {
  const { reasoningEffort, reasoningOff, alwaysThinks = false, forcedToolChoice = true, ...caps } = b.caps ?? ({} as ModelFields['caps']);
  const all: Partial<ModelInput> = {
    ...(b.upstream_id === undefined ? {} : { upstreamId: b.upstream_id }),
    ...(b.quality_rank === undefined ? {} : { qualityRank: b.quality_rank }),
    ...(b.default_ttfb_ms === undefined ? {} : { defaultTtfbMs: b.default_ttfb_ms }),
    ...(b.caps ? { caps: { ...caps, ...(reasoningEffort ? { reasoningEffort } : {}), ...(reasoningOff ? { reasoningOff } : {}), forcedToolChoice, alwaysThinks } } : {}),
    ...(b.price ? { price: { input: b.price.input, output: b.price.output, cached: b.price.cached, cacheWrite: b.price.cache_write } } : {}),
  };
  return all;
}

/** Asks a gateway to try the model. The admin app itself has no key to try it with. */
export const checkModel = (provider: string, model: string): Promise<CheckResult> => askGateway('/internal/provider-check', { provider, model });

export const getProvider = async (id: string): Promise<ProviderView | null> => (await listProviders()).find((p) => p.id === id) ?? null;

export interface NewKey {
  name: string;
  org: string;
  key: string;
  paused: boolean;
}
/** The key leaves this function only as sealed text. Nothing here may log or return it. */
export async function addKey(provider: string, input: NewKey, actor: Actor): Promise<{ id: string; label: string; revision: number }> {
  const pub = process.env.PROVIDER_KEYS_PUBLIC;
  if (!isPublicKey(pub) || !keyStorageReady()) throw new ApiError('service_unavailable', 'Key storage is not set up on this server');
  const [p] = await db().select({ baseUrl: providers.baseUrl }).from(providers).where(and(eq(providers.id, provider), isNull(providers.deletedAt)));
  if (!p) throw new ApiError('not_found', `No provider with id ${provider}`);
  const id = `pk_${newUlid()}`;
  const label = `${provider}-${id.slice(-6)}-${sha256(input.key).slice(0, 4)}`;
  // For a provider of the list the address is the one in the code, whatever the row says.
  const baseUrl = listedProvider(provider)?.baseUrl ?? p.baseUrl;
  const sealed = seal(input.key, pub, sealContext(provider, id, baseUrl));
  if (!input.paused) {
    const check = await askGateway<CheckResult>('/internal/provider-check', { provider, key: { id, sealed } });
    const failed = check.steps.find((s) => !s.ok);
    if (failed) throw new ApiError('invalid_request', `The key did not work: ${failed.detail}. Enter it again, or save it paused`, { param: 'key' });
  }
  const saved = await addProviderKey(db(), provider, { id, name: input.name, label, org: input.org, sealed, enabled: !input.paused, baseUrl }, actor);
  return { id, label, revision: saved.revision };
}

/** Switching a key on again also forgets why the gateways had taken it out. */
export async function switchKey(provider: string, id: string, enabled: boolean, actor: Actor): Promise<void> {
  const { label } = await switchProviderKey(db(), provider, id, enabled, actor);
  if (enabled) await redis().hdel(keys.providerKeys(provider), label);
}

export async function removeKey(provider: string, id: string, actor: Actor): Promise<void> {
  const { label } = await removeProviderKey(db(), provider, id, actor);
  // The key is gone already. What is left in Redis only names it.
  await Promise.all([redis().hdel(keys.providerKeys(provider), label), clearAlert(redis(), `key:${label}`)]).catch(() => {});
}
