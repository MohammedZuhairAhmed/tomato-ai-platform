/** Providers and their key pools, as the admin app shows and changes them. A key is locked here and can never be read back. */
import 'server-only';
import { type Actor, addProviderKey, and, asc, eq, isNull, loadProviders, removeProviderKey, schema, switchProviderKey } from '@tomato/db';
import { clearAlert, keys } from '@tomato/redis';
import { ApiError, newUlid, sha256 } from '@tomato/shared';
import { isPublicKey, seal, sealContext } from '@tomato/shared/sealing';
import { db, redis } from './clients.ts';

const { providerKeys, providers } = schema;
/** Gateways write their own keys every 10 seconds. */
const ENV_KEYS_STALE_MS = 60_000;

export const keyStorageReady = (): boolean => isPublicKey(process.env.PROVIDER_KEYS_PUBLIC);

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

export async function listProviders() {
  const list = (await loadProviders(db())).filter((p) => !p.deleted);
  // Built-in first, then in the order they were added.
  return Promise.all(
    list.sort((a, b) => Number(b.kind === 'builtin') - Number(a.kind === 'builtin') || (a.kind === 'builtin' ? b.id.localeCompare(a.id) : 0)).map(async ({ keys: _k, deleted: _d, ...p }) => ({ ...p, keys: await listKeys(p.id) })),
  );
}
export type ProviderView = Awaited<ReturnType<typeof listProviders>>[number];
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
  if (!isPublicKey(pub)) throw new ApiError('service_unavailable', 'Key storage is not set up on this server');
  const [p] = await db().select({ baseUrl: providers.baseUrl }).from(providers).where(and(eq(providers.id, provider), isNull(providers.deletedAt)));
  if (!p) throw new ApiError('not_found', `No provider with id ${provider}`);
  const id = `pk_${newUlid()}`;
  const label = `${provider}-${id.slice(-6)}-${sha256(input.key).slice(0, 4)}`;
  const sealed = seal(input.key, pub, sealContext(provider, id, p.baseUrl));
  const saved = await addProviderKey(db(), provider, { id, name: input.name, label, org: input.org, sealed, enabled: !input.paused, baseUrl: p.baseUrl }, actor);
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
