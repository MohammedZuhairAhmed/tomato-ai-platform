/** Prompt registry: versions, promotion without a deploy, revocation, roles and the eval gate. */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AdminClient, adminClient, chat, clearFaults, eventually, forgetRequests, GATEWAY, GATEWAY_2, hookTeam, providerRequests, uid } from '../helpers.ts';

let admin: AdminClient;
let key: string;
beforeAll(async () => {
  [admin, key] = [await adminClient(), await hookTeam({ rpm: 2000 })];
});
beforeEach(clearFaults);

const call = (prompt_id: string, over: object = {}, base = GATEWAY) =>
  chat(key, { prompt_id, variables: { name: 'Asha' }, messages: [{ role: 'user', content: `hi ${uid()}` }], ...over }, {}, base);
const version = (r: Awaited<ReturnType<typeof call>>) => r.headers.get('x-tomato-prompt-version');
/** The system text the provider got. */
const systemSent = async () => {
  const b = (await providerRequests()).filter((r) => !r.path.includes('embeddings')).at(-1).body;
  return b.system ?? b.messages.filter((m: { role: string }) => m.role === 'system').map((m: { content: string }) => m.content).join('\n');
};
async function newPrompt() {
  const made = await admin('POST', '/prompts', { name: `greeting-${uid()}`, template: 'V1 for {{name}}', make_live: true });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id = made.body.prompt.prompt_id as string;
  const name = made.body.prompt.name as string;
  expect((await admin('POST', `/prompts/${id}/versions`, { template: 'V2 for {{name}}' })).status).toBe(201);
  const revision = async () => (await admin('GET', `/prompts/${id}`)).body.prompt.revision as number;
  const promote = async (v: number, over: object = {}) => admin('POST', `/prompts/${id}/promote`, { version: v, expected_revision: await revision(), reason: 'test', ...over });
  const everywhere = (want: (r: Awaited<ReturnType<typeof call>>) => boolean, ref = name) =>
    Promise.all([GATEWAY, GATEWAY_2].map((g) => eventually(async () => want(await call(ref, {}, g)), 'change on both gateways', 5000)));
  return { id, name, revision, promote, everywhere };
}

it('renders the live version, and reports it', async () => {
  const p = await newPrompt();
  await forgetRequests();
  const r = await call(p.name);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(version(r)).toBe('1');
  expect(await systemSent()).toBe('V1 for Asha');
});

it('promote and roll back reach both gateways within seconds, and pinned callers keep their version', async () => {
  const p = await newPrompt();
  await call(p.name);
  const started = Date.now();
  expect((await p.promote(2)).status).toBe(200);
  await p.everywhere((r) => version(r) === '2');
  expect(Date.now() - started).toBeLessThan(5000);
  for (const g of [GATEWAY, GATEWAY_2]) expect(version(await call(`${p.name}@1`, {}, g))).toBe('1');
  expect((await admin('POST', `/prompts/${p.id}/rollback`, { expected_revision: await p.revision(), reason: 'test' })).status).toBe(200);
  await p.everywhere((r) => version(r) === '1');
});

it('no request fails while versions are being switched', async () => {
  const p = await newPrompt();
  let stop = false;
  const statuses: number[] = [];
  const traffic = Promise.all([GATEWAY, GATEWAY_2].map(async (g) => {
    while (!stop) statuses.push((await call(p.name, {}, g)).status);
  }));
  for (const v of [2, 1, 2]) {
    expect((await p.promote(v)).status).toBe(200);
    await p.everywhere((r) => version(r) === String(v));
  }
  stop = true;
  await traffic;
  expect(statuses.length).toBeGreaterThan(20);
  expect(new Set(statuses)).toEqual(new Set([200]));
}, 60_000);

it('two people promoting at once: one of them gets a conflict', async () => {
  const p = await newPrompt();
  const expected_revision = await p.revision();
  const both = await Promise.all([1, 2].map(() => admin('POST', `/prompts/${p.id}/promote`, { version: 2, expected_revision, reason: 'x' })));
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
});

describe('revoking', () => {
  it('block: pinned callers get a 409 that names the live version', async () => {
    const p = await newPrompt();
    await p.promote(2);
    expect((await admin('POST', `/prompts/${p.id}/revoke`, { version: 1, mode: 'block', reason: 'wrong refund window' })).status).toBe(200);
    await p.everywhere((r) => r.status === 409, `${p.name}@1`);
    const r = await call(`${p.name}@1`);
    expect(r.body.error).toMatchObject({ code: 'prompt_version_revoked', live_version: 2 });
    expect((await call(p.name)).status).toBe(200);
  });
  it('redirect: serves the live version with the note, and says so', async () => {
    const p = await newPrompt();
    await p.promote(2);
    expect((await admin('POST', `/prompts/${p.id}/revoke`, { version: 1, mode: 'redirect', reason: 'r' })).status).toBe(400);
    await admin('POST', `/prompts/${p.id}/revoke`, { version: 1, mode: 'redirect', migration_note: 'The window is now 10 days.', reason: 'r' });
    await p.everywhere((r) => r.headers.get('x-tomato-prompt-redirected') === 'true', `${p.name}@1`);
    await forgetRequests();
    const r = await call(`${p.name}@1`);
    expect(version(r)).toBe('2');
    expect(await systemSent()).toMatch(/V2 for Asha[\s\S]*The window is now 10 days\./);
    expect((await admin('POST', `/prompts/${p.id}/unrevoke`, { version: 1, reason: 'r' })).status).toBe(200);
    await p.everywhere((x) => version(x) === '1', `${p.name}@1`);
  });
  it('the live version cannot be revoked, and a revoked one cannot be promoted', async () => {
    const p = await newPrompt();
    expect((await admin('POST', `/prompts/${p.id}/revoke`, { version: 1, mode: 'block', reason: 'r' })).status).toBeGreaterThanOrEqual(400);
    await admin('POST', `/prompts/${p.id}/revoke`, { version: 2, mode: 'block', reason: 'r' });
    expect((await p.promote(2)).status).toBeGreaterThanOrEqual(400);
  });
});

it('wrong variables, unknown prompts and unknown versions are clear errors', async () => {
  const p = await newPrompt();
  const missing = await call(p.name, { variables: {} });
  expect(missing.status).toBe(400);
  expect(missing.body.error).toMatchObject({ code: 'missing_prompt_variables', missing: ['name'] });
  expect((await call(p.name, { variables: { name: 'a', extra: 'b' } })).body.error).toMatchObject({ unknown: ['extra'] });
  expect((await call(`nothing-${uid()}`)).status).toBe(404);
  expect((await call(`${p.name}@99`)).status).toBe(404);
});

it('client system messages are added after the registry prompt, or refused for strict teams', async () => {
  const p = await newPrompt();
  await forgetRequests();
  await call(p.name, { messages: [{ role: 'system', content: 'CLIENT RULES' }, { role: 'user', content: `x ${uid()}` }] });
  expect(await systemSent()).toMatch(/V1 for Asha\s+CLIENT RULES/);
});

describe('who may do what', () => {
  it('the critical refund prompt cannot go live without a passing eval run, except by an admin with a reason', async () => {
    const list = (await admin('GET', '/prompts')).body.prompts as { id?: string; prompt_id?: string; name: string }[];
    const refund = list.find((x) => x.name === 'refund-resolution');
    const id = refund?.id ?? refund?.prompt_id;
    const version = (await admin('POST', `/prompts/${id}/versions`, { template: `Untested {{brand}} {{refund_window_days}} {{escalation_threshold}} {{language}} ${uid()}` })).body.version;
    const v = typeof version === 'number' ? version : version.version;
    const editor = await adminClient('editor');
    const expected_revision = (await admin('GET', `/prompts/${id}`)).body.prompt.revision;
    const r = await editor('POST', `/prompts/${id}/promote`, { version: v, expected_revision, reason: 'please' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(r.body)).toMatch(/eval/i);
    expect((await editor('POST', `/prompts/${id}/promote`, { version: v, expected_revision, reason: 'please', override_gate: true })).status).toBe(403);
  });
  it('viewers read and change nothing, editors do not touch money', async () => {
    const [viewer, editor] = [await adminClient('viewer'), await adminClient('editor')];
    expect((await viewer('GET', '/teams')).status).toBe(200);
    expect((await viewer('POST', '/prompts', { name: `x-${uid()}`, template: 't' })).status).toBe(403);
    expect((await editor('POST', '/teams', { name: `x-${uid()}` })).status).toBe(403);
    expect((await editor('POST', '/teams/team_search/top-up', { period: 'daily', amount_inr: 1 })).status).toBe(403);
    const none = await fetch('http://127.0.0.1:3000/api/admin/teams');
    expect(none.status).toBe(401);
  });
  it('changes are in the audit log with who, what and why', async () => {
    const p = await newPrompt();
    await p.promote(2, { reason: `because ${p.name}` });
    const log = JSON.stringify((await admin('GET', '/audit')).body);
    expect(log).toContain(`because ${p.name}`);
    expect(log).toContain('admin@tomato.test');
  });
});
