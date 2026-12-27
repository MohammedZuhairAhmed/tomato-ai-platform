/** Custom routing policies through the admin API and its pages. */
import { randomUUID } from 'node:crypto';
import { createClickHouse, insertTraceEvents } from '@tomato/analytics';
import { createDb, type Db, deletePolicy, inArray, schema, SYSTEM } from '@tomato/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { traceEvent } from './fixtures.ts';
import { type Client, canRun, createUser, removeCreatedBy, signIn, startServer } from './helpers.ts';

const PORT = 3021;
let db: Db;
let pool: ReturnType<typeof createDb>['pool'];
let stop = async () => {};
let admin: Client;
let editor: Client;
let viewer: Client;
const users: { id: string; email: string }[] = [];
const policies: string[] = [];
const definition = { kind: 'ordered', models: ['gpt-6-sol', 'claude-haiku-5-5'], others: false, max_usd_per_m: null, max_first_byte_ms: null };
const create = async (by: Client, over: object = {}) => {
  const r = await by.call('POST', '/api/admin/policies', { name: `p-${randomUUID().slice(0, 12)}`, definition, ...over });
  if (r.status === 201) policies.push(r.json.policy.id);
  return r;
};

describe.skipIf(!canRun)('policies in the admin app', () => {
  beforeAll(async () => {
    ({ db, pool } = createDb({ name: 'admin-policies-test' }));
    const server = process.env.ADMIN_TEST_URL ? null : await startServer(PORT);
    if (server) stop = server.stop;
    for (const role of ['admin', 'editor', 'viewer'] as const) users.push(await createUser(db, role));
    [admin, editor, viewer] = await Promise.all(users.map((u) => signIn(u.email, server?.url))) as [Client, Client, Client];
  }, 30_000);
  afterAll(async () => {
    await removeCreatedBy(db, users.map((u) => u.email));
    for (const id of policies) await deletePolicy(db, id, SYSTEM).catch(() => {});
    await db.delete(schema.adminUsers).where(inArray(schema.adminUsers.id, users.map((u) => u.id)));
    await stop();
    await pool.end();
  });

  it('an editor can make one, a viewer gets 403 but can read and preview', async () => {
    expect((await create(viewer)).status).toBe(403);
    const made = await create(editor);
    expect(made.status, made.text).toBe(201);
    expect((await viewer.call('GET', '/api/admin/policies')).json.policies.map((p: { id: string }) => p.id)).toContain(made.json.policy.id);
    expect((await viewer.call('POST', '/api/admin/policies/preview', { definition })).status).toBe(200);
  });
  it('the preview shows the order with price, speed and quality, and why a model is left out', async () => {
    const { preview } = (await viewer.call('POST', '/api/admin/policies/preview', { definition: { ...definition, max_usd_per_m: 1 } })).json;
    expect(preview.order).toEqual([{ id: 'claude-haiku-5-5', provider: 'anthropic', usd: 0.2, ms: expect.any(Number), measured: expect.any(Boolean), quality: 45, score: null, own: true }]);
    expect(preview.one_provider).toBe(true);
    expect(Object.fromEntries(preview.left_out.map((l: { id: string; reason: string }) => [l.id, l.reason]))).toMatchObject({ 'gpt-6-sol': expect.stringMatching(/price limit/), 'gpt-6-luna': expect.stringMatching(/not on the list/) });
  });
  it('the preview for a team leaves out what that team may not use', async () => {
    const t = (await admin.call('POST', '/api/admin/teams', { name: `t-${randomUUID().slice(0, 8)}` })).json.team;
    await admin.call('PATCH', `/api/admin/teams/${t.id}`, { allowed_providers: ['anthropic'] });
    const { preview } = (await viewer.call('POST', '/api/admin/policies/preview', { definition, team_id: t.id })).json;
    expect(preview.order.map((o: { id: string }) => o.id)).toEqual(['claude-haiku-5-5']);
    expect(preview.left_out).toContainEqual({ id: 'gpt-6-sol', reason: 'This team may not use the provider openai' });
  });
  it('a team can use it, its page warns about models it cannot reach, and then it cannot be deleted', async () => {
    const p = (await create(editor)).json.policy;
    const t = (await admin.call('POST', '/api/admin/teams', { name: `t-${randomUUID().slice(0, 8)}`, routing: { default: p.id, routes: { chat: p.id } } })).json.team;
    expect(t.routing.default).toBe(p.id);
    await admin.call('PATCH', `/api/admin/teams/${t.id}`, { allowed_providers: ['anthropic'] });
    const page = await viewer.call('GET', `/teams/${t.id}`);
    expect(page.text).toMatch(/This team cannot use/);
    expect((await viewer.call('GET', '/teams')).text).toContain(p.name);
    const refused = await editor.call('DELETE', `/api/admin/policies/${p.id}`, {});
    expect(refused.status).toBe(409);
    expect(refused.json.error.message).toContain(t.name);
  });
  it('when an A/B test has ended, its page says which model answers now', async () => {
    const split = { kind: 'split', arms: [{ model: 'gpt-6-luna', percent: 50 }, { model: 'claude-haiku-5-5', percent: 50 }], others: false };
    const p = (await create(editor, { definition: split })).json.policy;
    const ch = createClickHouse();
    const event = traceEvent(`team_ab_${p.id}`, 'ab', { policy_id: p.id, policy_version: 1, arm: 'gpt-6-luna' });
    try {
      await insertTraceEvents(ch, [event]);
      expect((await viewer.call('GET', `/policies/${p.id}`)).text).not.toContain('answers now');
      expect((await editor.call('POST', `/api/admin/policies/${p.id}/end`, { model: 'claude-haiku-5-5', expected_revision: p.revision })).status).toBe(200);
      const page = (await viewer.call('GET', `/policies/${p.id}`)).text;
      expect(page).toContain('This test has ended');
      expect(page).toContain('Start a new A/B test');
      expect((await viewer.call('GET', '/policies')).text).toContain('A/B test ended');
      expect(page).toMatch(/gpt-6-luna(<!-- -->)? only steps in when it fails/);
      // The same policy can start another test. It is on the list before its first request, next to the old one.
      const { policy } = (await viewer.call('GET', `/api/admin/policies/${p.id}`)).json;
      expect((await editor.call('PATCH', `/api/admin/policies/${p.id}`, { definition: split, expected_revision: policy.revision })).status).toBe(200);
      const again = (await viewer.call('GET', `/policies/${p.id}`)).text;
      expect(again).toMatch(/Test 2: [^<]*\(running\)[\s\S]*Test 1: /);
      expect(again).toContain('No data yet');
      const old = (await viewer.call('GET', `/policies/${p.id}?version=1`)).text;
      expect(old).toContain('was chosen');
      expect(old).not.toContain('answers now');
    } finally {
      for (const table of ['requests', 'spans', 'payloads']) await ch.command({ query: `DELETE FROM ${table} WHERE trace_id = {id:String}`, query_params: { id: event.summary?.trace_id } });
      await ch.close();
    }
  });
  it('an old form cannot overwrite a newer change, and a wrong definition is a 400', async () => {
    const p = (await create(editor)).json.policy;
    expect((await editor.call('PATCH', `/api/admin/policies/${p.id}`, { description: 'new', expected_revision: 1 })).status).toBe(200);
    expect((await editor.call('PATCH', `/api/admin/policies/${p.id}`, { description: 'old', expected_revision: 1 })).status).toBe(409);
    const scored = { kind: 'scored', weights: { cost: 50, speed: 50, quality: 50 }, models: null, others: true, max_usd_per_m: null, max_first_byte_ms: null };
    expect((await create(editor, { definition: scored })).status).toBe(400);
    expect((await create(editor, { name: 'auto' })).status).toBe(400);
  });
  it('the built-in ones are on the list with their order, and nobody can change them', async () => {
    const list = (await viewer.call('GET', '/policies')).text;
    for (const [id, title] of [['cheapest', 'Cheapest'], ['fastest', 'Fastest'], ['best_quality', 'Best quality']] as const) {
      expect(list).toContain(`href="/policies/${id}"`);
      const page = (await admin.call('GET', `/policies/${id}`)).text;
      expect(page).toContain(title);
      expect(page).toContain('The order right now');
      expect(page).not.toMatch(/Save policy|Delete policy/);
      expect((await admin.call('PATCH', `/api/admin/policies/${id}`, { name: 'mine', expected_revision: 1 })).status).toBe(404);
      expect((await admin.call('DELETE', `/api/admin/policies/${id}`, {})).status).toBe(404);
    }
    const best = (await admin.call('GET', '/policies/best_quality')).text;
    expect(best.indexOf('claude-sonnet-5-6')).toBeLessThan(best.indexOf('gpt-6-luna'));
  });
  it('the pages open for every role', async () => {
    const p = (await create(editor)).json.policy;
    for (const who of [admin, editor, viewer]) for (const path of ['/policies', '/policies/new', `/policies/${p.id}`]) expect((await who.call('GET', path)).status, path).toBe(200);
  });
});
