/** Drives the production build over HTTP. Build first: pnpm --filter @tomato/admin build */
import { randomUUID } from 'node:crypto';
import { type ClickHouseClient, createClickHouse, ensureSchema, insertTraceEvents } from '@tomato/analytics';
import { createDb, type Db, schema } from '@tomato/db';
import { createRedis, keys, raiseAlert, type Redis } from '@tomato/redis';
import { newTraceId, sha256 } from '@tomato/shared';
import { Queue } from 'bullmq';
import { and, desc, eq, inArray, like } from '@tomato/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { traceEvent } from './fixtures.ts';
import { BASE, type Client, canRun, createUser, PASSWORD, post, REDIS_URL, removeCreatedBy, signIn, startServer } from './helpers.ts';

if (!canRun) console.warn('apps/admin is not built, so its integration tests are skipped');

const uid = randomUUID().slice(0, 8);
let db: Db;
let pool: ReturnType<typeof createDb>['pool'];
let redis: Redis;
let ch: ClickHouseClient;
let queue: Queue;
let stop = async () => {};
let admin: Client;
let editor: Client;
let viewer: Client;
let adminEmail = '';
const userIds: string[] = [];
const emails: string[] = [];

/** A new team made through the API. */
const newTeam = async (suffix: string) => {
  const r = await admin.call('POST', '/api/admin/teams', { name: `t-${suffix}-${randomUUID().slice(0, 8)}`, rpm: 60, budgets: [{ period: 'monthly', limit_inr: 100, limit_tokens: null }] });
  expect(r.status, r.text).toBe(201);
  return r.json as { team: { id: string; name: string }; key_id: string; api_key: string };
};
const newPrompt = async (critical = false) => {
  const r = await editor.call('POST', '/api/admin/prompts', { name: `p-${randomUUID().slice(0, 12)}`, template: 'You help {{brand}} customers.', critical, make_live: true });
  expect(r.status, r.text).toBe(201);
  const id = r.json.prompt.prompt_id as string;
  const v = await editor.call('POST', `/api/admin/prompts/${id}/versions`, { template: 'You help {{brand}} customers.\nBe brief.', notes: 'shorter' });
  expect(v.json).toEqual({ version: 2 });
  return id;
};
const revisionOf = async (id: string) => (await viewer.call('GET', `/api/admin/prompts/${id}`)).json.prompt.revision as number;
const lastAudit = async (target: string) => (await db.select().from(schema.auditLog).where(eq(schema.auditLog.target, target)).orderBy(desc(schema.auditLog.id)).limit(1))[0];

describe.skipIf(!canRun)('admin', () => {
  beforeAll(async () => {
    ({ db, pool } = createDb({ name: 'admin-test' }));
    redis = createRedis({ url: REDIS_URL, enableOfflineQueue: true, timeoutMs: 2000 });
    ch = createClickHouse();
    queue = new Queue('evals', { connection: redis });
    await ensureSchema(ch);
    if (!process.env.ADMIN_TEST_URL) stop = (await startServer()).stop;
    const made = [await createUser(db, 'admin'), await createUser(db, 'editor'), await createUser(db, 'viewer')] as const;
    userIds.push(...made.map((u) => u.id));
    emails.push(...made.map((u) => u.email));
    adminEmail = made[0].email;
    [admin, editor, viewer] = [await signIn(made[0].email), await signIn(made[1].email), await signIn(made[2].email)];
  }, 30_000);

  afterAll(async () => {
    await stop();
    await removeCreatedBy(db, emails);
    await db.delete(schema.evalCases).where(eq(schema.evalCases.datasetId, `ds_${uid}`));
    await db.delete(schema.evalDatasets).where(eq(schema.evalDatasets.id, `ds_${uid}`));
    // Sessions go with the users.
    if (userIds.length) await db.delete(schema.adminUsers).where(inArray(schema.adminUsers.id, userIds));
    await queue.close();
    await Promise.all([pool.end(), redis.quit(), ch.close()]);
  });

  describe('sign-in', () => {
    it('sets a safe cookie and stores only its hash', async () => {
      expect(admin.setCookie).toMatch(/HttpOnly/i);
      expect(admin.setCookie).toMatch(/SameSite=lax/i);
      expect(admin.setCookie).toMatch(/Max-Age=43200/i);
      const token = admin.cookie.split('=')[1] ?? '';
      const rows = await db.select().from(schema.adminSessions).where(eq(schema.adminSessions.tokenHash, sha256(token)));
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain(token);
      expect((await admin.call('GET', '/api/admin/me')).json.user).toMatchObject({ email: adminEmail, role: 'admin' });
    });

    it('marks the cookie Secure behind an https proxy', async () => {
      const r = await post('/api/admin/login', { email: adminEmail, password: PASSWORD }, { 'x-forwarded-proto': 'https' });
      expect(r.headers.get('set-cookie')).toMatch(/Secure/i);
    });

    it('answers the same for a wrong password and an unknown email', async () => {
      const ip = { 'x-forwarded-for': `10.1.${Math.floor(Math.random() * 250)}.1` };
      const wrong = await post('/api/admin/login', { email: adminEmail, password: 'nope' }, ip);
      const unknown = await post('/api/admin/login', { email: `nobody-${uid}@test.example`, password: 'nope' }, ip);
      expect([wrong.status, unknown.status]).toEqual([401, 401]);
      // Everything but the trace id, which is new for every answer.
      const [a, b] = (await Promise.all([wrong.json(), unknown.json()])) as { error: { trace_id: string } }[];
      expect({ ...a?.error, trace_id: '' }).toEqual({ ...b?.error, trace_id: '' });
    });

    it('stops guessing after a few tries, for that address and email only', async () => {
      const ip = { 'x-forwarded-for': `10.2.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` };
      const statuses: number[] = [];
      let last: Response | undefined;
      for (let i = 0; i < 9; i++) {
        last = await post('/api/admin/login', { email: adminEmail, password: 'nope' }, ip);
        statuses.push(last.status);
      }
      expect(statuses).toEqual([...Array(8).fill(401), 429]);
      expect(Number(last?.headers.get('retry-after'))).toBeGreaterThan(0);
      // Even the right password waits, or the limit would tell a guesser when they are right.
      expect((await post('/api/admin/login', { email: adminEmail, password: PASSWORD }, ip)).status).toBe(429);
      expect((await post('/api/admin/login', { email: adminEmail, password: PASSWORD })).status).toBe(200);
    });

    it('ends the session on sign-out, and ignores an expired one', async () => {
      const u = await createUser(db, 'viewer');
      userIds.push(u.id);
      const c = await signIn(u.email);
      await c.call('POST', '/api/admin/logout', {});
      expect((await c.call('GET', '/api/admin/me')).status).toBe(401);
      const d = await signIn(u.email);
      await db.update(schema.adminSessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.adminSessions.userId, u.id));
      expect((await d.call('GET', '/api/admin/me')).status).toBe(401);
      expect((await d.call('GET', '/teams')).headers.get('location')).toBe('/login');
    });

    it('needs a session for every read', async () => {
      for (const path of ['teams', 'prompts', 'evals/runs', 'evals/datasets', 'dashboard', 'health', 'traces', 'audit', 'alerts', 'provider-keys', 'faults']) {
        const r = await fetch(`${BASE}/api/admin/${path}`);
        expect(r.status, path).toBe(401);
        expect((await r.json()).error.code).toBe('not_signed_in');
      }
    });
  });

  it('refuses a change that another site sends with the cookie', async () => {
    const body = { name: `csrf-${uid}` };
    const evil = await admin.call('POST', '/api/admin/teams', body, { origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    expect((await admin.call('POST', '/api/admin/teams', body, { origin: 'null' })).status).toBe(403);
    expect((await admin.call('POST', '/api/admin/logout', {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await admin.call('POST', '/api/admin/teams', body, { origin: BASE })).status).toBe(201);
  });

  it('gives each role exactly its writes', async () => {
    const { team, key_id } = await newTeam('roles');
    const t = `/api/admin/teams/${team.id}`;
    const statuses = async (c: Client) => ({
      policy: (await c.call('PATCH', t, { routing: { default: 'fastest', routes: {} } })).status,
      topics: (await c.call('PATCH', t, { blocked_topics: ['politics'] })).status,
      limits: (await c.call('PATCH', t, { rpm: 30 })).status,
      detectorOff: (await c.call('PATCH', t, { pii: { custom: [], allow: [], disabled: ['PAN'] }, reason: 'test' })).status,
      budget: (await c.call('PUT', `${t}/budgets`, { period: 'daily', limit_inr: 5, limit_tokens: null })).status,
      topUp: (await c.call('POST', `${t}/top-up`, { period: 'monthly', amount_inr: 5 })).status,
      purge: (await c.call('POST', `${t}/purge-cache`, {})).status,
      key: (await c.call('POST', `${t}/keys`, { name: 'k' })).status,
      revokeKey: (await c.call('DELETE', `/api/admin/keys/${key_id}`, {})).status,
      createTeam: (await c.call('POST', '/api/admin/teams', { name: `r-${randomUUID().slice(0, 8)}` })).status,
      prompt: (await c.call('POST', '/api/admin/prompts', { name: `r-${randomUUID().slice(0, 8)}`, template: 'x' })).status,
      fault: (await c.call('POST', '/api/admin/faults', { provider: 'nobody', seconds: 5 })).status,
      deleteTeam: (await c.call('DELETE', t, {})).status,
    });
    // An unknown provider is refused with 400 before the role is looked at, so no drill ever starts here.
    expect(await statuses(viewer)).toEqual({
      policy: 403, topics: 403, limits: 403, detectorOff: 403, budget: 403, topUp: 403, purge: 403, key: 403, revokeKey: 403, createTeam: 403, prompt: 403, fault: 400, deleteTeam: 403,
    });
    expect(await statuses(editor)).toEqual({
      policy: 200, topics: 200, limits: 403, detectorOff: 403, budget: 403, topUp: 403, purge: 403, key: 403, revokeKey: 403, createTeam: 403, prompt: 201, fault: 400, deleteTeam: 403,
    });
    expect(await statuses(admin)).toEqual({
      policy: 200, topics: 200, limits: 200, detectorOff: 200, budget: 200, topUp: 200, purge: 200, key: 201, revokeKey: 200, createTeam: 201, prompt: 201, fault: 400, deleteTeam: 200,
    });
    expect((await viewer.call('GET', t)).status).toBe(404);
  });

  it('gives graders an editor who can work on prompts, evals and policies, and cannot touch money, keys or the gate', async () => {
    const { team } = await newTeam('grader');
    const id = await newPrompt(true);
    const promote = async (over: object = {}) => editor.call('POST', `/api/admin/prompts/${id}/promote`, { version: 2, expected_revision: await revisionOf(id), reason: 'better', ...over });
    expect((await promote()).status, 'the gate has not passed').toBe(409);
    expect((await promote({ override_gate: true })).status, 'passing over the gate').toBe(403);

    const name = (await viewer.call('GET', `/api/admin/prompts/${id}`)).json.prompt.name as string;
    const cases = [{ name: 'greets', must_pass: true, messages: [{ role: 'user', content: 'hello' }], variables: { brand: 'Tomato' }, expect: { must_match: 'hi' } }];
    const imported = await editor.call('POST', '/api/admin/packs/import', { pack: { prompt: name, team: team.name, models: ['gpt-6-luna'], cases } });
    expect(imported.status, imported.text).toBe(200);
    const started = await editor.call('POST', '/api/admin/evals/runs', { prompt_id: id, versions: [1, 2], models: ['gpt-6-luna'] });
    expect(started.status, started.text).toBe(201);
    const row = { model: 'gpt-6-luna', passed: 1, total: 1, accuracy: 1, critical_passed: 1, critical_total: 1, p50_ms: 1, p95_ms: 1, mean_cost_mc: 1, errors: 0 };
    await queue.remove(started.json.run_id);
    await db.update(schema.evalRuns).set({ status: 'done', summary: [{ ...row, version: 1 }, { ...row, version: 2 }] }).where(eq(schema.evalRuns.id, started.json.run_id));
    const promoted = await promote();
    expect(promoted.status, promoted.text).toBe(200);

    const policy = await editor.call('POST', '/api/admin/policies', { name: `grader-${uid}`, definition: { kind: 'ordered', models: ['gpt-6-luna', 'claude-haiku-5-5'], others: false, max_usd_per_m: null, max_first_byte_ms: null } });
    expect(policy.status, policy.text).toBe(201);
    expect((await editor.call('DELETE', `/api/admin/policies/${policy.json.policy.id}`, {})).status).toBe(200);
    const event = traceEvent(team.id, team.name);
    await insertTraceEvents(ch, [event]);
    expect((await editor.call('GET', `/api/admin/traces/${event.summary?.trace_id}`)).status, 'a trace of any team').toBe(200);

    const price = { input: 1, output: 1 };
    const provider = { id: `ed-${uid}`, name: 'x', base_url: 'https://models.example.com/v1' };
    const model = { upstream_id: 'x', quality_rank: 1, default_ttfb_ms: 100, caps: { tools: true, jsonSchema: true, streaming: true, contextTokens: 1000, maxOutputTokens: 100 }, price };
    const refused = {
      budget: await editor.call('PUT', `/api/admin/teams/${team.id}/budgets`, { period: 'daily', limit_inr: 5, limit_tokens: null }),
      topUp: await editor.call('POST', `/api/admin/teams/${team.id}/top-up`, { period: 'monthly', amount_inr: 5 }),
      teamKey: await editor.call('POST', `/api/admin/teams/${team.id}/keys`, { name: 'k' }),
      providerKey: await editor.call('POST', '/api/admin/providers/openai/keys', { name: 'k', org: 'o', key: 'not-a-real-key' }),
      provider: await editor.call('POST', '/api/admin/providers', provider),
      model: await editor.call('POST', '/api/admin/providers/openai/models', { id: `m-${uid}`, ...model }),
      price: await editor.call('PATCH', '/api/admin/providers/openai/models/gpt-6-luna', { price, expected_revision: 1 }),
      shadow: await editor.call('POST', '/api/admin/shadow', { team_id: team.id, model: 'claude-haiku-5-5', confirm: true }),
    };
    expect(Object.fromEntries(Object.entries(refused).map(([k, r]) => [k, r.status]))).toEqual(Object.fromEntries(Object.keys(refused).map((k) => [k, 403])));
  });

  it('purges every cache for an admin with a reason, and for nobody else', async () => {
    const path = '/api/admin/cache/purge-all';
    const before = await lastAudit('_global');
    expect((await viewer.call('POST', path, { reason: 'test' })).status).toBe(403);
    expect((await editor.call('POST', path, { reason: 'test' })).status).toBe(403);
    expect((await admin.call('POST', path, {})).status).toBe(400);
    expect((await admin.call('POST', path, { reason: '  ' })).status).toBe(400);
    expect((await lastAudit('_global'))?.id).toBe(before?.id);

    const first = await admin.call('POST', path, { reason: `wrong answers ${uid}` });
    const second = await admin.call('POST', path, { reason: `wrong answers ${uid}` });
    expect([first.status, second.status], first.text).toEqual([200, 200]);
    expect(second.json.cache_epoch).toBe(first.json.cache_epoch + 1);
    expect(await lastAudit('_global')).toMatchObject({ action: 'cache.purge_all', reason: `wrong answers ${uid}` });
  });

  it('shows a key once and stores only its hash', async () => {
    const { team } = await newTeam('keys');
    const made = await admin.call('POST', `/api/admin/teams/${team.id}/keys`, { name: 'prod', rpm: 10 });
    const raw = made.json.api_key as string;
    expect(raw).toMatch(/^tmt_/);
    const [row] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, made.json.key_id));
    expect(row?.keyHash).toBe(sha256(raw));
    for (const path of [`/api/admin/teams/${team.id}`, `/teams/${team.id}`, `/api/admin/audit?target=${made.json.key_id}`]) {
      const r = await admin.call('GET', path);
      expect(r.status).toBe(200);
      expect(r.text).not.toContain(raw);
    }
  });

  it('saves a change with its audit row and its Kafka message, and reports what is wrong with a bad one', async () => {
    const { team } = await newTeam('patch');
    const path = `/api/admin/teams/${team.id}`;
    const r = await admin.call('PATCH', path, { cache: { enabled: true, ttl_s: 60, threshold: 0.9 }, output_schema: { type: 'object' }, allowed_providers: ['openai'] });
    expect(r.json.team).toMatchObject({ revision: 2, cache: { ttl_s: 60, threshold: 0.9 }, output_schema: { type: 'object' }, allowed_providers: ['openai'] });
    const [message] = await db.select().from(schema.configOutbox).where(eq(schema.configOutbox.key, team.id)).orderBy(desc(schema.configOutbox.id)).limit(1);
    expect(message?.payload).toMatchObject({ revision: 2 });
    const audit = await lastAudit(team.id);
    expect(audit).toMatchObject({ actor: adminEmail, action: 'team.update' });
    expect(Object.keys(audit?.after as object).sort()).toEqual(['allowedProviders', 'cacheEnabled', 'cacheThreshold', 'cacheTtlS', 'outputSchema']);

    const bad = await admin.call('PATCH', path, { cache: { enabled: true, ttl_s: -1, threshold: 0.9 } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatchObject({ code: 'invalid_request', param: 'cache.ttl_s', type: 'invalid_request_error' });
    expect((await admin.call('PATCH', path, { pii: { custom: [{ label: 'X_ID', pattern: '(' }], allow: [], disabled: [] } })).status).toBe(400);
    expect((await admin.call('PATCH', path, { pii: { custom: [], allow: [], disabled: ['EMAIL'] } })).json.error.param).toBe('reason');
    const other = await newTeam('taken');
    expect((await admin.call('PATCH', path, { name: other.team.name })).status).toBe(409);
  });

  describe('prompts', () => {
    it('lets only one of two promotions with the same revision win', async () => {
      const id = await newPrompt();
      const revision = await revisionOf(id);
      const promote = () => editor.call('POST', `/api/admin/prompts/${id}/promote`, { version: 2, expected_revision: revision, reason: 'shorter' });
      expect((await promote()).json.prompt.live.version).toBe(2);
      const stale = await promote();
      expect(stale.status).toBe(409);
      expect(stale.json.error).toMatchObject({ code: 'conflict', revision: revision + 1 });
      const back = await editor.call('POST', `/api/admin/prompts/${id}/rollback`, { expected_revision: revision + 1, reason: 'worse' });
      expect(back.json.prompt.live.version).toBe(1);
    });

    it('blocks a critical prompt without an eval; only an admin can override, with a reason', async () => {
      const id = await newPrompt(true);
      const path = `/api/admin/prompts/${id}/promote`;
      const body = { version: 2, expected_revision: await revisionOf(id), reason: '' };
      const blocked = await editor.call('POST', path, body);
      expect(blocked.status).toBe(409);
      expect(blocked.json.error.gate).toMatchObject({ required: true, passed: false });
      expect((await editor.call('POST', path, { ...body, override_gate: true, reason: 'please' })).status).toBe(403);
      expect((await admin.call('POST', path, { ...body, override_gate: true })).json.error.param).toBe('reason');
      expect((await admin.call('POST', path, { ...body, override_gate: true, reason: 'incident' })).status).toBe(200);
      const { prompt } = (await viewer.call('GET', `/api/admin/prompts/${id}`)).json;
      expect(prompt.events[0]).toMatchObject({ action: 'promote', mode: 'gate_overridden', reason: 'incident' });
    });

    it('a description can be added later, by an editor and not by a viewer', async () => {
      const id = await newPrompt();
      const path = `/api/admin/prompts/${id}`;
      expect((await viewer.call('PATCH', path, { description: 'x' })).status).toBe(403);
      expect((await editor.call('PATCH', path, { description: ' Greets customers ' })).status).toBe(200);
      expect((await viewer.call('GET', path)).json.prompt.description).toBe('Greets customers');
      expect((await lastAudit(id))?.action).toBe('prompt.describe');
    });

    it('keeps the revoke rules', async () => {
      const id = await newPrompt();
      const path = `/api/admin/prompts/${id}`;
      const revoke = (c: Client, body: object) => c.call('POST', `${path}/revoke`, { mode: 'block', reason: 'wrong window', ...body });
      expect((await revoke(admin, { version: 1 })).status, 'the live version').toBe(409);
      expect((await revoke(editor, { version: 2 })).status).toBe(403);
      expect((await revoke(admin, { version: 2, reason: '' })).status).toBe(400);
      expect((await revoke(admin, { version: 2, mode: 'redirect' })).json.error.param).toBe('migration_note');
      expect((await revoke(admin, { version: 2 })).json.prompt.revoked).toEqual([{ version: 2, mode: 'block', migration_note: null }]);
      const promote = async () => (await admin.call('POST', `${path}/promote`, { version: 2, expected_revision: await revisionOf(id), reason: '' })).status;
      expect(await promote(), 'a revoked version').toBe(409);
      expect((await admin.call('POST', `${path}/unrevoke`, { version: 2, reason: 'fixed' })).status).toBe(200);
      const both = await admin.call('POST', `${path}/promote`, {
        version: 2, expected_revision: await revisionOf(id), reason: 'new window', revoke_previous: { mode: 'redirect', migration_note: 'The window is 10 days now.' },
      });
      expect(both.json.prompt).toMatchObject({ live: { version: 2 }, revoked: [{ version: 1, mode: 'redirect', migration_note: 'The window is 10 days now.' }] });
      const page = await viewer.call('GET', `/prompts/${id}`);
      expect(page.status).toBe(200);
      expect(page.text).toContain('The window is 10 days now.');
    });
  });

  describe('eval packs', () => {
    const file = (prompt: string, over: object = {}) => ({
      prompt, models: ['gpt-6-luna'], critical: true,
      cases: [{ name: 'greets', must_pass: true, messages: [{ role: 'user', content: 'hello' }], variables: { brand: 'Tomato' }, expect: { must_match: 'hi' } }], ...over,
    });
    const nameOf = async (id: string) => (await viewer.call('GET', `/api/admin/prompts/${id}`)).json.prompt.name as string;

    it('goes in as a file, comes out as the same file, and a viewer only reads it', async () => {
      const id = await newPrompt();
      const pack = file(await nameOf(id));
      const path = '/api/admin/packs/import';
      expect((await viewer.call('POST', path, { pack })).status).toBe(403);
      const broken = await editor.call('POST', path, { pack: '{"prompt": ' });
      expect(broken.json.error).toMatchObject({ param: 'pack', message: expect.stringContaining('not valid JSON') });
      const bad = await editor.call('POST', path, { pack: { ...pack, models: [], cases: [{ name: 'x' }] } });
      expect(bad.json.error.issues.map((i: { path: string }) => i.path)).toEqual(expect.arrayContaining(['models', 'cases.0.messages', 'cases.0.expect']));
      const preview = await editor.call('POST', path, { pack: JSON.stringify(pack), preview: true });
      expect(preview.json.result.changes.added).toEqual(['greets']);
      expect((await viewer.call('GET', `/api/admin/prompts/${id}/pack`)).status, 'a preview stores nothing').toBe(404);
      expect((await editor.call('POST', path, { pack })).json.result.revision).toBe(1);
      const out = (await viewer.call('GET', `/api/admin/prompts/${id}/pack`)).json;
      expect(out.pack).toMatchObject(pack);
      expect((await editor.call('POST', path, { pack: out.pack })).json.result.revision, 'nothing changed').toBe(1);
      expect((await lastAudit(id))?.action).toBe('pack.import');
      for (const page of [`/prompts/${id}`, '/prompts', `/evals?prompt=${id}`]) expect((await viewer.call('GET', page)).status, page).toBe(200);
      expect((await viewer.call('GET', `/prompts/${id}`)).text).toContain('greets');
    });

    it('cases are added, edited and retired one by one; weaker is a 403 for the editor', async () => {
      const id = await newPrompt();
      await editor.call('POST', '/api/admin/packs/import', { pack: file(await nameOf(id)) });
      const path = `/api/admin/prompts/${id}/pack`;
      const kase = { name: 'second', messages: [{ role: 'user', content: 'and you?' }], variables: { brand: 'Tomato' }, expect: { equals: 'fine' } };
      const added = await editor.call('POST', `${path}/cases`, { case: kase });
      expect(added.status, added.text).toBe(201);
      const second = (await viewer.call('GET', path)).json.cases.find((c: { name: string }) => c.name === 'second').id;
      expect((await editor.call('PUT', `${path}/cases/${second}`, { case: { ...kase, must_pass: true } })).status, 'one more mark').toBe(200);
      const now = (await viewer.call('GET', path)).json.cases.find((c: { name: string }) => c.name === 'second').id;
      expect((await editor.call('DELETE', `${path}/cases/${now}`, { reason: 'x' })).status).toBe(403);
      expect((await editor.call('PATCH', path, { critical: false, reason: 'x' })).status).toBe(403);
      expect((await admin.call('DELETE', `${path}/cases/${now}`, {})).json.error.param).toBe('reason');
      expect((await admin.call('DELETE', `${path}/cases/${now}`, { reason: 'asked twice' })).status).toBe(200);
      expect(await lastAudit(id)).toMatchObject({ actor: adminEmail, action: 'pack.retire_case', reason: 'asked twice' });
      expect((await admin.call('DELETE', path, {})).status, 'it guards a critical prompt').toBe(409);
      const phone = await editor.call('POST', `${path}/cases`, { case: { ...kase, name: 'phone', messages: [{ role: 'user', content: 'I am on 98765 43210' }] } });
      expect(phone.json.error).toMatchObject({ param: 'made_up_data', pii: ['PHONE'] });
    });

    it('auto_run: a new version is queued by itself', async () => {
      const id = await newPrompt();
      await editor.call('POST', '/api/admin/packs/import', { pack: file(await nameOf(id), { auto_run: true }) });
      const made = await editor.call('POST', `/api/admin/prompts/${id}/versions`, { template: 'Third for {{brand}}.' });
      expect(made.json).toEqual({ version: 3, run_id: expect.stringMatching(/^run_/) });
      expect(await redis.hget(`bull:evals:${made.json.run_id}`, 'data')).toBe(JSON.stringify({ run_id: made.json.run_id }));
      await queue.remove(made.json.run_id);
    });
  });

  it('queues an eval run, and only an editor or admin may', async () => {
    const promptId = await newPrompt();
    const datasetId = `ds_${uid}`;
    await db.insert(schema.evalDatasets).values({ id: datasetId, name: `admin-test-${uid}` });
    const input = { messages: [{ role: 'user' as const, content: 'refund?' }], variables: {} };
    await db.insert(schema.evalCases).values([1, 2, 3].map((i) => ({ id: `case_${uid}_${i}`, datasetId, name: `case ${i}`, input, expected: { decision: 'eligible' as const } })));
    const body = { dataset_id: datasetId, prompt_id: promptId, versions: [1, 2], models: ['gpt-6-luna', 'claude-haiku-5-5'] };
    expect((await viewer.call('POST', '/api/admin/evals/runs', body)).status).toBe(403);
    expect((await editor.call('POST', '/api/admin/evals/runs', { ...body, versions: [1, 9] })).json.error.param).toBe('versions');
    const started = await editor.call('POST', '/api/admin/evals/runs', body);
    expect(started.status, started.text).toBe(201);
    const runId = started.json.run_id as string;
    expect(await redis.hget(`bull:evals:${runId}`, 'data')).toBe(JSON.stringify({ run_id: runId }));
    await queue.remove(runId);
    const { run } = (await viewer.call('GET', `/api/admin/evals/runs/${runId}`)).json;
    expect(run).toMatchObject({ total: 12, versions: [1, 2] });
    // Every case is there before its first answer, so the page does not grow while the run goes on.
    expect(run.results).toEqual([]);
    expect(run.cases.map((c: { name: string }) => c.name)).toEqual(['case 1', 'case 2', 'case 3']);
    expect((await viewer.call('GET', '/api/admin/evals/datasets')).json.datasets.find((d: { id: string }) => d.id === datasetId).cases).toBe(3);
    expect((await viewer.call('GET', `/evals/${runId}`)).status).toBe(200);
  });

  it('lists, clears and audits alerts and provider keys', async () => {
    const id = `test:${uid}/key 1%`;
    await raiseAlert(redis, { id, severity: 'warning', message: 'Synthetic alert' });
    const path = `/api/admin/alerts/${encodeURIComponent(id)}`;
    expect((await viewer.call('GET', '/api/admin/alerts')).text).toContain('Synthetic alert');
    expect((await viewer.call('DELETE', path, {})).status).toBe(403);
    expect((await editor.call('DELETE', path, {})).status).toBe(200);
    expect((await editor.call('DELETE', path, {})).status).toBe(404);
    expect((await lastAudit(id))?.action).toBe('alert.clear');

    const label = `test-${uid}`;
    await redis.hset(keys.providerKeys('openai'), label, JSON.stringify({ reason: 'invalid_key' }));
    expect((await viewer.call('GET', '/api/admin/provider-keys')).json.keys).toContainEqual({ provider: 'openai', label, state: { reason: 'invalid_key' } });
    const enable = `/api/admin/provider-keys/openai/${label}/enable`;
    expect((await editor.call('POST', enable, {})).status).toBe(403);
    expect((await admin.call('POST', enable, {})).status).toBe(200);
    expect(await redis.hexists(keys.providerKeys('openai'), label)).toBe(0);
  });

  // Writes breaker states, so it only runs against the tests' own Redis database.
  it.skipIf(process.env.ADMIN_TEST_URL)('reports breakers, dead letters and gateways', async () => {
    const now = Math.floor(Date.now() / 1000);
    const breaker = keys.breaker('openai');
    try {
      await redis.hset(breaker, { state: 'open', opened_at: now, changed_at: now });
      await redis.hset('stats:dlq', 'gateway.usage.dlq', 2);
      await redis.hset(keys.gatewayInstances, `gw-${uid}`, JSON.stringify({ at: Date.now(), spool_depth: 7, in_flight: 3 }));
      await redis.hset(keys.gatewayInstances, `old-${uid}`, JSON.stringify({ at: Date.now() - 60_000, spool_depth: 1, in_flight: 0 }));
      const h = (await viewer.call('GET', '/api/admin/health')).json;
      // "mock" is a third one while MOCK_PROVIDER_ENABLED is set.
      expect(h.providers.slice(0, 2)).toMatchObject([{ provider: 'openai', breaker: 'open', probe_due: false }, { provider: 'anthropic', breaker: 'closed' }]);
      expect(h.dlq).toEqual([{ topic: 'gateway.usage.dlq', count: 2 }]);
      expect(h.gateways.filter((g: { id: string }) => g.id.endsWith(uid))).toMatchObject([{ id: `gw-${uid}`, spool_depth: 7, in_flight: 3 }]);
      expect((await viewer.call('GET', '/')).text).toContain('Skipped while it cools down.');
    } finally {
      await redis.del(breaker, 'stats:dlq', keys.gatewayInstances);
    }
  });

  it('starts and ends a simulated outage', async () => {
    expect((await editor.call('POST', '/api/admin/faults', { provider: 'openai', seconds: 5 })).status).toBe(403);
    expect((await admin.call('POST', '/api/admin/faults', { provider: 'openai', seconds: 301 })).status).toBe(400);
    try {
      expect((await admin.call('POST', '/api/admin/faults', { provider: 'openai', seconds: 5 })).status).toBe(200);
      expect(await redis.pttl(keys.fault('openai'))).toBeGreaterThan(3000);
      expect((await viewer.call('GET', '/api/admin/faults')).json.faults[0]).toMatchObject({ provider: 'openai', by: adminEmail });
    } finally {
      expect((await admin.call('DELETE', '/api/admin/faults', { provider: 'openai' })).status).toBe(200);
    }
    expect(await redis.exists(keys.fault('openai'))).toBe(0);
  });

  describe('traces', () => {
    it('feeds the dashboard and the trace pages', async () => {
      const { team } = await newTeam('traces');
      const events = [
        traceEvent(team.id, team.name),
        traceEvent(team.id, team.name, { cache: 'hit', cache_layer: 'exact', provider: '', model: '', cost_mc: 0, latency_ms: 9 }),
        traceEvent(team.id, team.name, { status: 503, error_code: 'all_providers_unavailable', fallback: true, provider: 'anthropic' }),
      ];
      await insertTraceEvents(ch, events);
      const d = (await viewer.call('GET', `/api/admin/dashboard?range=15m&team=${team.id}`)).json;
      expect(d.totals).toMatchObject({ requests: 3, errors: 1, cache_hits: 1, fallbacks: 1, cost_mc: 16_200 });
      expect(d.teams[0].budgets.find((b: { period: string }) => b.period === 'monthly').limit_mc).toBe(100e6);
      expect(d.series.length).toBeGreaterThanOrEqual(30);
      expect(d.platform, 'one team has no part in it').toBeNull();
      const errors = (await viewer.call('GET', `/api/admin/traces?team=${team.id}&errors=1`)).json.traces;
      expect(errors.map((t: { status: number }) => t.status)).toEqual([503]);
      const traceId = events[0]?.summary?.trace_id;
      expect((await viewer.call('GET', `/api/admin/traces/${traceId}`)).json.spans).toHaveLength(8);
      for (const path of [`/?range=15m&team=${team.id}`, `/traces?team=${team.id}`, `/traces/${traceId}`]) {
        const page = await viewer.call('GET', path);
        expect(page.status, path).toBe(200);
      }
      expect((await viewer.call('GET', `/traces/${traceId}`)).text).toContain('provider.attempt');
      expect((await fetch(`${BASE}/t/${traceId}`)).status, "another team's trace").toBe(404);
    });

    it("shows the platform's own cost by reason, next to the teams", async () => {
      const platform = async () => (await viewer.call('GET', '/api/admin/dashboard?range=15m')).json.platform;
      const before = await platform();
      const ts = new Date();
      const line = (n: number, model: string, amountMc: number, purpose: 'cache' | 'shadow' | 'check' | null, teamId = 'team_platform') => ({ eventId: `test-${uid}-${n}`, teamId, kind: 'usage' as const, model, amountMc, purpose, periodKey: '2000-01-01', ts });
      await db.insert(schema.ledgerEntries).values([
        line(1, 'text-embedding-3-small', -1, 'cache'), line(2, 'text-embedding-3-small', -2, null), line(3, 'x', -10, 'shadow'), line(4, 'x', -100, 'check'), line(5, 'x', -1000, null), line(6, 'x', -5000, null, `team_other_${uid}`),
      ]);
      try {
        const after = await platform();
        const more = Object.fromEntries(Object.keys(after).map((k) => [k, after[k] - before[k]]));
        expect(more).toEqual({ cache_mc: 3, shadow_mc: 10, check_mc: 100, other_mc: 1000, total_mc: 1113 });
        const page = (await viewer.call('GET', '/?range=15m')).text;
        for (const text of ['Total bill', 'own cost', 'Embeddings', 'Checks', 'Not labelled']) expect(page).toContain(text);
      } finally {
        await db.delete(schema.ledgerEntries).where(like(schema.ledgerEntries.eventId, `test-${uid}-%`));
      }
    });

    it('opens a refund agent trace to everyone, unless another team is in it', async () => {
      const ours = traceEvent('team_refund_agent', 'refund-agent', { key_prefix: 'tmt_hidden', user: 'user-hidden' });
      const shared = newTraceId();
      await insertTraceEvents(ch, [ours, traceEvent('team_refund_agent', 'refund-agent', { trace_id: shared }), traceEvent(`team_other_${uid}`, 'other', { trace_id: shared })]);
      const open = await fetch(`${BASE}/t/${ours.summary?.trace_id}`);
      expect(open.status).toBe(200);
      const html = await open.text();
      expect(html).toContain('provider.attempt');
      expect(html).not.toMatch(/tmt_hidden|user-hidden/);
      expect((await fetch(`${BASE}/t/${shared}`)).status).toBe(404);
      expect((await fetch(`${BASE}/t/${newTraceId()}`)).status).toBe(404);
      expect((await fetch(`${BASE}/t/not-a-trace`)).status).toBe(404);
      expect((await fetch(`${BASE}/traces/${ours.summary?.trace_id}`, { redirect: 'manual' })).headers.get('location')).toBe('/login');
    });

    it.skipIf(process.env.ADMIN_TEST_URL)('keeps the rest of the app working while ClickHouse is down', async () => {
      const broken = await startServer(3011, { CLICKHOUSE_URL: 'http://127.0.0.1:9' });
      try {
        const c = await signIn(adminEmail, broken.url);
        expect((await c.call('GET', '/api/admin/dashboard')).status).toBe(503);
        expect((await c.call('GET', '/api/admin/health')).status).toBe(200);
        const home = await c.call('GET', '/');
        expect(home.status).toBe(200);
        expect(home.text).toContain('is not reachable right now');
        expect(home.text).toContain('Providers and circuit breakers');
        for (const path of ['/teams', '/prompts', '/evals', '/audit', '/traces']) expect((await c.call('GET', path)).status, path).toBe(200);
      } finally {
        await broken.stop();
      }
    }, 20_000);
  });

  it('pages through the audit log', async () => {
    const first = (await viewer.call('GET', '/api/admin/audit')).json.entries as { id: number }[];
    const next = (await viewer.call('GET', `/api/admin/audit?before=${first.at(-1)?.id}`)).json.entries as { id: number }[];
    if (next[0]) expect(next[0].id).toBeLessThan(first.at(-1)?.id ?? 0);
    const mine = await db.select().from(schema.auditLog).where(and(eq(schema.auditLog.actor, adminEmail), eq(schema.auditLog.action, 'fault.set')));
    expect(mine).toHaveLength(1);
  });
});
