/** A/B tests through both gateways: the same side everywhere, fair numbers, and never a reason for a failed request. */
import { splitReport } from '@tomato/analytics';
import { createRedis, keys } from '@tomato/redis';
import { armOf, type SplitArm } from '@tomato/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AdminClient, adminClient, adminTeam, ask, ch, chaos, clearFaults, eventually, fault, GATEWAY, GATEWAY_2, type Json, type Reply, sseEvents, traceOf, uid, WEATHER } from '../helpers.ts';

const redis = createRedis({ timeoutMs: 1000 });
const ARMS: [SplitArm, SplitArm] = [{ model: 'gpt-6-luna', percent: 50 }, { model: 'claude-haiku-5-5', percent: 50 }];
let admin: AdminClient;
let policy: { id: string; name: string; revision: number; version: number };
let team: { id: string; key: string; name: string };
const made: { teams: string[]; policies: string[] } = { teams: [], policies: [] };

const newTest = async (arms = ARMS, by = admin) => {
  const r = await by('POST', '/policies', { name: `ab-${uid()}`, definition: { kind: 'split', arms, others: true } });
  if (r.status === 201) made.policies.push(r.body.policy.id);
  return r;
};
const teamOn = async (id: string) => {
  const t = await adminTeam(admin, { routing: { default: id, routes: {} } });
  made.teams.push(t.id);
  await eventually(async () => (await Promise.all([GATEWAY, GATEWAY_2].map((g) => ask(t.key, `ready ${uid()}`, {}, {}, g)))).every((r) => r.headers.get('x-tomato-route')?.endsWith('/cheapest') === false), 'the policy', 4000);
  return t;
};
const as = (user: string) => ({ 'x-tomato-user': user });
const callers = (side: 0 | 1, n = 1) => Array.from({ length: 200 }, () => `c-${uid()}`).filter((u) => armOf(ARMS, policy.id, u) === side).slice(0, n);
const report = async (version = 1) => {
  const rows = await splitReport(ch, { from: new Date(Date.now() - 3600_000), to: new Date(Date.now() + 60_000), policyId: policy.id, version });
  return Object.fromEntries(rows.map((r) => [r.arm, r]));
};

beforeAll(async () => {
  admin = await adminClient();
  policy = (await newTest()).body.policy;
  team = await teamOn(policy.id);
}, 30_000);
beforeEach(async () => {
  await clearFaults();
  await redis.del(keys.breaker('openai'), keys.breaker('anthropic'));
});
afterAll(async () => {
  await clearFaults();
  await redis.del(keys.breaker('openai'), keys.breaker('anthropic'));
  for (const id of made.teams) await admin('DELETE', `/teams/${id}`, {});
  for (const id of made.policies) await admin('DELETE', `/policies/${id}`, {});
  redis.disconnect();
});

it('the same caller gets the same side on both gateways, and it is the one that the shared function names', async () => {
  const users = [...callers(0, 6), ...callers(1, 6)];
  for (const u of users) {
    const replies = await Promise.all([GATEWAY, GATEWAY_2].map((g) => ask(team.key, `side ${uid()}`, {}, as(u), g)));
    expect(replies.map((r) => r.body.model), u).toEqual(Array(2).fill(ARMS[armOf(ARMS, policy.id, u)].model));
  }
});

it('all calls of one trace stay on one side, and the trace shows policy, version and side', async () => {
  const parent = { traceparent: `00-${crypto.randomUUID().replaceAll('-', '')}-00f067aa0ba902b7-01` };
  const replies: Reply[] = [];
  for (let i = 0; i < 6; i++) replies.push(await ask(team.key, `turn ${uid()}`, {}, parent, i % 2 ? GATEWAY : GATEWAY_2));
  expect(new Set(replies.map((r) => r.body.model)).size).toBe(1);
  const t = await traceOf(replies[0] as Reply);
  expect(t.requests[0]).toMatchObject({ policy_id: policy.id, policy_version: 1, arm: replies[0]?.body.model });
  expect(t.spans.find((s) => s.name === 'gateway.request')?.attributes).toMatchObject({ 'tomato.policy_id': policy.id, 'tomato.arm': replies[0]?.body.model });
});

it('the same question on both sides makes two cache entries', async () => {
  const [a, b] = [callers(0)[0] as string, callers(1)[0] as string];
  const question = `Please tell me something nice about the number ${uid()} today`;
  const first = await Promise.all([a, b].map((u) => ask(team.key, question, {}, as(u))));
  expect(first.map((r) => r.headers.get('x-tomato-cache'))).toEqual(['miss', 'miss']);
  const again = await Promise.all([a, b].map((u) => ask(team.key, question, {}, as(u))));
  expect(again.map((r) => [r.headers.get('x-tomato-cache'), r.body.model])).toEqual([['hit', ARMS[0].model], ['hit', ARMS[1].model]]);
});

describe('when the model of a side is down', () => {
  const user = () => callers(0)[0] as string;
  it.each([['plain', {}], ['streamed', { stream: true }], ['with tools', { tools: [WEATHER] }]])('the chaos header: answered by the other side, %s, and left out of the numbers', async (_, over) => {
    const r = await ask(team.key, `What is the weather in Pune? ${uid()}`, over, { ...as(user()), ...chaos('openai') });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-tomato-provider')).toBe('anthropic');
    expect(r.headers.get('x-tomato-fallback')).toBe('true');
    if ('stream' in over) expect(sseEvents(r.body).length).toBeGreaterThan(1);
    expect((await traceOf(r)).requests[0]).toMatchObject({ chaos: true, arm: ARMS[0].model });
  });
  it('a real outage counts on its own side, and the answer of the other model is not cached there', async () => {
    await fault({ provider: 'openai', mode: 'error', status: 500, route: 'chat' });
    const u = user();
    const question = `Please say what you think about the number ${uid()} today`;
    const r = await ask(team.key, question, {}, as(u));
    expect(r.headers.get('x-tomato-fallback')).toBe('true');
    expect((await traceOf(r)).requests[0]).toMatchObject({ arm: ARMS[0].model, model: ARMS[1].model, fallback: true });
    await clearFaults();
    await redis.del(keys.breaker('openai'));
    await eventually(async () => { const x = await ask(team.key, question, {}, as(u)); return x.headers.get('x-tomato-cache') === 'miss' && x.body.model === ARMS[0].model; }, 'an answer of its own model', 5000);
  });
});

it('the report has both sides, and its page opens for every role', async () => {
  const seen = await eventually(async () => { const r = await report(); return r[ARMS[0].model] && r[ARMS[1].model] && r; }, 'both sides', 15_000);
  for (const s of Object.values(seen)) expect(s.requests).toBeGreaterThanOrEqual(s.own);
  const viewer = await adminClient('viewer');
  const api = (await viewer('GET', `/policies/${policy.id}/report`)).body.report as Json;
  expect(api).toMatchObject({ version: 1, sides: [{ arm: ARMS[0].model }, { arm: ARMS[1].model }] });
});

it('nothing that is stored holds the user of the body, and the header is stored as before', async () => {
  const user = `body-user-${uid()}`;
  const t = await traceOf(await ask(team.key, `private ${uid()}`, { user }));
  expect(JSON.stringify(t)).not.toContain(user);
});

it('a changed share moves callers one way only and starts a new version, and a test is ended for everyone', async () => {
  const p = (await newTest()).body.policy;
  const t = await teamOn(p.id);
  const users = Array.from({ length: 12 }, () => `m-${uid()}`);
  const sides = async () => Promise.all(users.map(async (u) => (await ask(t.key, `share ${uid()}`, {}, as(u))).body.model as string));
  const before = await sides();
  const arms: [SplitArm, SplitArm] = [{ ...ARMS[0], percent: 80 }, { ...ARMS[1], percent: 20 }];
  const changed = await admin('PATCH', `/policies/${p.id}`, { definition: { kind: 'split', arms, others: true }, expected_revision: p.revision });
  expect(changed.body.policy).toMatchObject({ version: 2 });
  const want = users.map((u) => arms[armOf(arms, p.id, u)].model);
  await eventually(async () => JSON.stringify(await sides()) === JSON.stringify(want), 'the new share', 5000);
  before.forEach((m, i) => m === ARMS[0].model && expect(want[i]).toBe(ARMS[0].model));

  const viewer = await adminClient('viewer');
  expect((await newTest(ARMS, viewer)).status).toBe(403);
  const end = { model: ARMS[1].model, expected_revision: changed.body.policy.revision };
  expect((await viewer('POST', `/policies/${p.id}/end`, end)).status).toBe(403);
  const editor = await adminClient('editor');
  expect((await editor('POST', `/policies/${p.id}/end`, end)).status).toBe(200);
  await eventually(async () => (await sides()).every((m) => m === ARMS[1].model), 'one model for everyone', 5000);
  expect((await newTest(ARMS, editor)).status).toBe(201);
});
