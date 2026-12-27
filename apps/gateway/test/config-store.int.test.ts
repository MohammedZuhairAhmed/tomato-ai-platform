/** What a gateway knows after it has read Postgres, without Kafka. */
import { generateKeyPairSync } from 'node:crypto';
import { type Actor, addProviderKey, createDb, createPolicy, createTeam, deletePolicy, loadProviders, orderProviderKeys, removeProviderKey, switchProviderKey, updatePolicy } from '@tomato/db';
import { newUlid } from '@tomato/shared';
import { seal, sealContext } from '@tomato/shared/sealing';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { ConfigStore } from '../src/config-store.ts';

const { db, pool } = createDb();
const editor: Actor = { name: 'config-store-test', role: 'editor' };
const admin: Actor = { name: 'config-store-test', role: 'admin' };
afterAll(() => pool.end());

it('knows custom policies from the start, and their changes and removal with the next read', async () => {
  const definition = { kind: 'ordered' as const, models: ['gpt-6-luna'], others: true, max_usd_per_m: null, max_first_byte_ms: null };
  const p = await createPolicy(db, { name: `p-${newUlid().toLowerCase()}`, description: '', definition }, editor);
  const store = new ConfigStore(db);
  await store.load();
  expect(store.policy(p.id)).toEqual(p);
  await updatePolicy(db, p.id, { definition: { ...definition, models: ['gpt-6-sol'] } }, 1, editor);
  await store.load();
  expect(store.policy(p.id)).toMatchObject({ revision: 2, definition: { models: ['gpt-6-sol'] } });
  await deletePolicy(db, p.id, editor);
  await store.load();
  expect(store.policy(p.id)).toBeUndefined();
});

it('a team that was made a moment ago is read once by its id, with its budget', async () => {
  const store = new ConfigStore(db);
  await store.load();
  const { team } = await createTeam(db, { name: `cs-${newUlid()}`, routing: { default: 'cheapest', routes: {} }, rpm: 1, budgets: [{ period: 'monthly', limitInr: 7, limitTokens: null }] }, admin);
  expect(store.team(team.id)).toBeUndefined();
  expect(await store.resolveTeam(team.id)).toMatchObject({ id: team.id, name: team.name });
  expect(store.budget(team.id)?.monthly.grant_mc).toBe(7_000_000);
  expect(await store.resolveTeam('team_nobody')).toBeUndefined();
});

describe('stored provider keys', () => {
  const pair = () => {
    const k = generateKeyPairSync('x25519');
    return { pub: k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), priv: k.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') };
  };
  const mine = pair();
  const added: string[] = [];
  const add = async (key: string, pub = mine.pub) => {
    const id = `pk_${newUlid()}`;
    await addProviderKey(db, 'anthropic', { id, name: 'x', label: `anthropic-${id.slice(-6)}-0000`, org: 'x', sealed: seal(key, pub, sealContext('anthropic', id, null)), enabled: true, baseUrl: null }, admin);
    added.push(id);
    return id;
  };
  /** Remembers the pools it is given, like the real one. */
  const recorder = () => {
    const pools = new Map<string, string[]>();
    const broken: string[] = [];
    return { pools, broken, setPool: (p: string, l: { key: string }[]) => void pools.set(p, l.map((c) => c.key)), notOpened: (_: string, label: string) => void broken.push(label) };
  };
  // Only the keys of this test: other tests may leave some in the same database.
  const keysOf = (r: ReturnType<typeof recorder>) => (r.pools.get('anthropic') ?? []).filter((k) => k.startsWith('cs-'));
  afterEach(async () => {
    for (const id of added.splice(0)) await removeProviderKey(db, 'anthropic', id, admin).catch(() => {});
  });

  it('a gateway that only reads Postgres has all keys, in order, and follows pause, order and removal', async () => {
    const [a, b] = [await add('cs-first-key'), await add('cs-second-key')];
    const r = recorder();
    const store = new ConfigStore(db, { credentials: r, privateKey: mine.priv });
    await store.load();
    expect(keysOf(r)).toEqual(['cs-first-key', 'cs-second-key']);
    const now = (await loadProviders(db)).find((p) => p.id === 'anthropic');
    await orderProviderKeys(db, 'anthropic', [b, ...(now?.keys.map((k) => k.id).filter((x) => x !== b) ?? [])], now?.revision as number, admin);
    await store.load();
    expect(keysOf(r)).toEqual(['cs-second-key', 'cs-first-key']);
    await switchProviderKey(db, 'anthropic', b, false, admin);
    await store.load();
    expect(keysOf(r)).toEqual(['cs-first-key']);
    await removeProviderKey(db, 'anthropic', a, admin);
    await store.load();
    expect(keysOf(r)).toEqual([]);
  });

  it('while the new key cannot be read, the known ones go on, and the next read tries again', async () => {
    await add('cs-known-key');
    let away = false;
    // Fails only the query for the sealed text, as when Postgres goes away between two reads.
    const flaky = new Proxy(db, {
      get: (t, k) => (k === 'select' ? (f?: Record<string, unknown>) => { if (away && f && 'sealed' in f) throw new Error('connection lost'); return f ? t.select(f as never) : t.select(); } : Reflect.get(t, k)),
    }) as typeof db;
    const r = recorder();
    const store = new ConfigStore(flaky, { credentials: r, privateKey: mine.priv });
    await store.load();
    away = true;
    const gone = await add('cs-gone-key');
    await add('cs-new-key');
    await removeProviderKey(db, 'anthropic', gone, admin);
    await expect(store.load()).rejects.toThrow('connection lost');
    expect(keysOf(r)).toEqual(['cs-known-key']);
    away = false;
    // The revision is the same as before. It counts as new, because it was never fully applied.
    await store.load();
    expect(keysOf(r)).toEqual(['cs-known-key', 'cs-new-key']);
  });

  it('the same state from two sides at once: whoever waits gets a pool with its key', async () => {
    await add('cs-shared-key');
    const r = recorder();
    const store = new ConfigStore(db, { credentials: r, privateKey: mine.priv });
    // As when a check asks for the newest state while the message about it is being applied.
    const seen = await Promise.all(Array.from({ length: 5 }, async () => { await store.freshProvider('anthropic'); return keysOf(r); }));
    expect(seen).toEqual(Array(5).fill(['cs-shared-key']));
  });

  it('a key that was locked for another server is reported once and never used', async () => {
    const foreign = await add('cs-foreign-key', pair().pub);
    await add('cs-good-key');
    const r = recorder();
    const store = new ConfigStore(db, { credentials: r, privateKey: mine.priv });
    await store.load();
    await store.load();
    expect(keysOf(r)).toEqual(['cs-good-key']);
    // Other stored keys in the same database do not open with the key pair of this test either.
    expect(r.broken.filter((label) => label.includes(foreign.slice(-6)))).toHaveLength(1);
  });

  it('without the private key everything else still works', async () => {
    await add('cs-any-key');
    const r = recorder();
    const store = new ConfigStore(db, { credentials: r });
    await store.load();
    expect(keysOf(r)).toEqual([]);
    expect(store.catalogue.openProviders).toEqual(expect.arrayContaining(['openai', 'anthropic']));
  });
});
