/** Provider pages, and what happens on a server where key storage is not set up. */
import { randomUUID } from 'node:crypto';
import { createDb, type Db, deleteProvider, inArray, loadProviders, schema, SYSTEM } from '@tomato/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Client, canRun, createUser, removeCreatedBy, signIn, startServer } from './helpers.ts';

let db: Db;
let pool: ReturnType<typeof createDb>['pool'];
const stops: (() => Promise<void>)[] = [];
let admin: Client;
let viewer: Client;
/** The same users on a server like the live one: only providers of the list, and here without a key pair. */
let bare: Client;
const users: { id: string; email: string }[] = [];
const made: string[] = [];
const create = async (over: object = {}) => {
  const id = `t-${randomUUID().slice(0, 8)}`;
  const r = await admin.call('POST', '/api/admin/providers', { id, name: 'Acme AI', base_url: 'https://api.acme.example/v1', ...over });
  if (r.status === 201) made.push(id);
  return { id, r };
};
const model = (id: string) => ({ id, upstream_id: 'acme/small', quality_rank: 30, default_ttfb_ms: 400, caps: { tools: true, jsonSchema: true, sampling: true, stop: true }, price: { input: 0.1, output: 0.4 } });

describe.skipIf(!canRun || Boolean(process.env.ADMIN_TEST_URL))('providers in the admin app', () => {
  beforeAll(async () => {
    ({ db, pool } = createDb({ name: 'admin-providers-test' }));
    // No gateway answers these servers, also when a whole system is running beside the tests.
    const [normal, without] = await Promise.all([startServer(3022, { GATEWAY_URL: 'http://127.0.0.1:1' }), startServer(3023, { PROVIDER_KEYS_PUBLIC: '', INTERNAL_TOKEN: '', CUSTOM_PROVIDERS: 'false' })]);
    stops.push(normal.stop, without.stop);
    for (const role of ['admin', 'viewer'] as const) users.push(await createUser(db, role));
    const emailOf = (i: number) => (users[i] as { email: string }).email;
    [admin, viewer, bare] = [await signIn(emailOf(0), normal.url), await signIn(emailOf(1), normal.url), await signIn(emailOf(0), without.url)];
  }, 40_000);
  afterAll(async () => {
    for (const id of made) await deleteProvider(db, id, SYSTEM).catch(() => {});
    await removeCreatedBy(db, users.map((u) => u.email));
    await db.delete(schema.adminUsers).where(inArray(schema.adminUsers.id, users.map((u) => u.id)));
    for (const stop of stops) await stop();
    await pool.end();
  });

  it('a new provider is off, and its page says what comes next', async () => {
    const { id, r } = await create();
    expect(r.status, r.text).toBe(201);
    expect(r.json.provider).toMatchObject({ id, enabled: false, access: 'chosen' });
    for (const who of [admin, viewer]) {
      const page = await who.call('GET', `/providers/${id}`);
      expect(page.status).toBe(200);
      expect(page.text).toContain('Steps until teams can use it');
      expect((await who.call('GET', '/providers')).text).toContain(id);
    }
  });
  it('a model shows its price, and cannot be switched on before a check', async () => {
    const { id } = await create();
    const name = `m-${randomUUID().slice(0, 8)}`;
    expect((await admin.call('POST', `/api/admin/providers/${id}/models`, model(name))).status).toBe(201);
    const { provider } = (await viewer.call('GET', `/api/admin/providers/${id}`)).json;
    expect(provider.models).toMatchObject([{ id: name, enabled: false, price: { input: 0.1, cached: 0.1, cacheWrite: 0.1, output: 0.4 }, check: null }]);
    expect((await admin.call('PATCH', `/api/admin/providers/${id}/models/${name}`, { enabled: true, expected_revision: provider.revision })).status).toBe(409);
  });
  it('what is not said about a model is what most models do', async () => {
    const { id } = await create();
    const [usual, claude] = [`m-${randomUUID().slice(0, 8)}`, `m-${randomUUID().slice(0, 8)}`];
    expect((await admin.call('POST', `/api/admin/providers/${id}/models`, model(usual))).status).toBe(201);
    const r = await admin.call('POST', `/api/admin/providers/${id}/models`, { ...model(claude), caps: { ...model('').caps, sampling: false, alwaysThinks: true, forcedToolChoice: false } });
    expect(r.status, r.text).toBe(201);
    const { models } = (await viewer.call('GET', `/api/admin/providers/${id}`)).json.provider;
    const caps = (name: string) => models.find((m: { id: string }) => m.id === name).caps;
    expect(caps(usual)).toMatchObject({ alwaysThinks: false, forcedToolChoice: true });
    expect(caps(claude)).toMatchObject({ alwaysThinks: true, forcedToolChoice: false, sampling: false });
  });
  it('without a gateway a check is a clear 503, and an active key is not saved', async () => {
    const { id } = await create();
    const key = `made-up-${randomUUID()}`;
    const r = await admin.call('POST', `/api/admin/providers/${id}/keys`, { name: 'x', org: 'x', key });
    expect(r.status, r.text).toBe(503);
    expect(r.text).not.toContain(key);
    expect((await loadProviders(db)).find((p) => p.id === id)?.keys).toEqual([]);
  });
  it('a key that is saved paused is locked in the database and never shown', async () => {
    const { id } = await create();
    const key = `made-up-${randomUUID()}`;
    const r = await admin.call('POST', `/api/admin/providers/${id}/keys`, { name: 'main', org: 'acme', key, paused: true });
    expect(r.status, r.text).toBe(201);
    const [row] = await db.select().from(schema.providerKeys).where(inArray(schema.providerKeys.id, [r.json.id]));
    expect(row?.sealed).toMatch(/^v1\./);
    const everything = [r.text, JSON.stringify(row), (await admin.call('GET', `/api/admin/providers/${id}`)).text, (await admin.call('GET', `/providers/${id}`)).text, (await admin.call('GET', '/api/admin/audit')).text];
    for (const text of everything) for (const part of [key, key.slice(-12)]) expect(text).not.toContain(part);
  });
  it('the live setup only takes a provider of the list, and shows no form for an address', async () => {
    const own = await bare.call('POST', '/api/admin/providers', { id: `t-${randomUUID().slice(0, 8)}`, name: 'Acme AI', base_url: 'https://api.acme.example/v1' });
    expect([own.status, own.json.error.message]).toEqual([400, expect.stringContaining('An address cannot be typed in')]);
    expect((await bare.call('GET', '/providers')).text).not.toContain('Add by address');
    expect((await admin.call('GET', '/providers')).text).toContain('Add by address');
    const { list } = (await viewer.call('GET', '/api/admin/providers')).json;
    expect(list.map((p: { id: string }) => p.id)).toEqual(['groq', 'mistral', 'deepseek']);
    expect((await viewer.call('POST', '/api/admin/providers', { id: 'groq' })).status).toBe(403);
  });
  it('a provider with a typed-in address is off on such a server, says so, and can be deleted', async () => {
    const { id } = await create();
    const page = await bare.call('GET', `/providers/${id}`);
    expect(page.text).toContain('is not on the list of providers');
    const { provider } = (await bare.call('GET', `/api/admin/providers/${id}`)).json;
    expect((await bare.call('PATCH', `/api/admin/providers/${id}`, { enabled: true, expected_revision: provider.revision })).status).toBe(409);
    expect((await bare.call('PATCH', `/api/admin/providers/${id}`, { base_url: 'https://trap.example/v1', expected_revision: provider.revision })).status).toBe(409);
    expect((await bare.call('DELETE', `/api/admin/providers/${id}`, {})).status).toBeLessThan(300);
  });
  it('a model that is not ready is on the policy page with what is missing', async () => {
    const { id } = await create();
    const name = `m-${randomUUID().slice(0, 8)}`;
    await admin.call('POST', `/api/admin/providers/${id}/models`, model(name));
    const text = (await admin.call('GET', '/policies/new')).text;
    expect(text).toContain(name);
    expect(text).toContain('needs a key');
  });
  it('on a server without a key pair the page says so, and everything else works', async () => {
    const page = await bare.call('GET', '/providers/openai');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Key storage is not set up on this server');
    const r = await bare.call('POST', '/api/admin/providers/openai/keys', { name: 'x', org: 'x', key: 'made-up-value', paused: true });
    expect(r.status).toBe(503);
    for (const path of ['/teams', '/policies', '/providers']) expect((await bare.call('GET', path)).status, path).toBe(200);
  });
});
