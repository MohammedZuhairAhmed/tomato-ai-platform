/** Custom routing policies: chosen in the team's settings, live on both gateways, and never a reason for a failed request. */
import { createDb, schema, sql } from '@tomato/db';
import { createRedis, keys } from '@tomato/redis';
import { newUlid } from '@tomato/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AdminClient, adminClient, adminTeam, ask, chaos, clearFaults, eventually, GATEWAY, GATEWAY_2, type Reply, sseEvents, uid, WEATHER } from '../helpers.ts';

const { db, pool } = createDb({ name: 'e2e-policies', max: 2 });
const redis = createRedis({ timeoutMs: 1000 });
let admin: AdminClient;
const made: string[] = [];
const teams: string[] = [];
const ordered = (models: string[], over: object = {}) => ({ kind: 'ordered', models, others: true, max_usd_per_m: null, max_first_byte_ms: null, ...over });

const policy = async (definition: object, by = admin) => {
  const r = await by('POST', '/policies', { name: `e2e-${uid()}`, definition });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  made.push(r.body.policy.id);
  return r.body.policy as { id: string; name: string; revision: number };
};
const teamOn = async (id: string, over: object = {}) => {
  const t = await adminTeam(admin, { routing: { default: id, routes: {} } });
  teams.push(t.id);
  if (Object.keys(over).length) expect((await admin('PATCH', `/teams/${t.id}`, over)).status).toBe(200);
  return t;
};
const served = (r: Reply) => r.body.model as string;
/** Until both gateways answer as expected. A change must be live within 3 seconds. */
const onBoth = (key: string, want: (r: Reply) => boolean, what: string) =>
  Promise.all([GATEWAY, GATEWAY_2].map((g) => eventually(async () => { const r = await ask(key, `both ${uid()}`, {}, {}, g); return r.status === 200 && want(r) && r; }, `${what} on ${g}`, 3000)));

beforeAll(async () => {
  admin = await adminClient();
});
beforeEach(async () => {
  await clearFaults();
  await redis.del(keys.breaker('openai'), keys.breaker('anthropic'));
});
afterAll(async () => {
  for (const id of teams) await admin('DELETE', `/teams/${id}`, {});
  for (const id of made) await admin('DELETE', `/policies/${id}`, {});
  redis.disconnect();
  await pool.end();
});

it('a fixed order is followed, and an edit is live on both gateways within 3 seconds', async () => {
  const p = await policy(ordered(['gpt-6-sol', 'gpt-6-luna']));
  const t = await teamOn(p.id);
  const [first] = await onBoth(t.key, (r) => served(r) === 'gpt-6-sol', 'the policy');
  expect(first?.headers.get('x-tomato-route')).toBe(`${t.name}/${p.name}`);
  expect(first?.headers.get('x-tomato-fallback')).toBe('false');
  const edited = await admin('PATCH', `/policies/${p.id}`, { definition: ordered(['claude-sonnet-5-6']), expected_revision: p.revision });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  await onBoth(t.key, (r) => served(r) === 'claude-sonnet-5-6', 'the edited policy');
});

it('an edited policy does not serve answers that were cached under the old one', async () => {
  const p = await policy(ordered(['gpt-6-luna']));
  const t = await teamOn(p.id);
  const question = `Please tell me something nice about the number ${uid()} today`;
  await onBoth(t.key, (r) => served(r) === 'gpt-6-luna', 'the policy');
  await ask(t.key, question);
  expect((await ask(t.key, question)).headers.get('x-tomato-cache')).toBe('hit');
  await admin('PATCH', `/policies/${p.id}`, { definition: ordered(['gpt-6-sol']), expected_revision: 1 });
  await onBoth(t.key, (r) => served(r) === 'gpt-6-sol', 'the edited policy');
  const again = await ask(t.key, question);
  expect(again.headers.get('x-tomato-cache')).toBe('miss');
  expect(served(again)).toBe('gpt-6-sol');
});

it('a team that may not use the first model gets the second, and that is no fallback', async () => {
  const p = await policy(ordered(['gpt-6-sol', 'claude-haiku-5-5'], { others: false }));
  const t = await teamOn(p.id, { allowed_providers: ['anthropic'] });
  const [r] = await onBoth(t.key, (x) => served(x) === 'claude-haiku-5-5', 'the second model');
  expect(r?.headers.get('x-tomato-fallback')).toBe('false');
});

describe.each(['openai', 'anthropic'])('with fail-provider=%s a team on a custom policy still gets an answer', (down) => {
  const other = down === 'openai' ? 'anthropic' : 'openai';
  let key: string;
  beforeAll(async () => {
    const p = await policy(ordered(down === 'openai' ? ['gpt-6-luna', 'gpt-6-sol'] : ['claude-haiku-5-5', 'claude-sonnet-5-6']));
    key = (await teamOn(p.id)).key;
    await onBoth(key, (r) => r.headers.get('x-tomato-provider') === down, 'the policy');
  });
  const ok = (r: Reply) => {
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get('x-tomato-provider')).toBe(other);
    expect(r.headers.get('x-tomato-fallback')).toBe('true');
  };
  it('plain', async () => ok(await ask(key, `plain ${uid()}`, {}, chaos(down))));
  it('streamed', async () => {
    const r = await ask(key, `stream ${uid()}`, { stream: true }, chaos(down));
    ok(r);
    expect(sseEvents(r.body).map((c) => c.choices[0]?.delta.content ?? '').join('').length).toBeGreaterThan(0);
    expect(r.body).toContain('data: [DONE]');
  });
  it('with tools', async () => {
    const r = await ask(key, `What is the weather in Pune? ${uid()}`, { tools: [WEATHER] }, chaos(down));
    ok(r);
    expect(r.body.choices[0].message.tool_calls?.[0]?.function.name).toBe('get_weather');
  });
});

it('a policy that no gateway knows still answers, with cheapest', async () => {
  const t = await adminTeam(admin);
  teams.push(t.id);
  // Past the API on purpose, which would refuse it. The gateways have not used this key yet, so they read the team now.
  const routing = JSON.stringify({ default: `policy_${newUlid()}`, routes: {} });
  const rows = await db.execute(sql`update ${schema.teams} set routing = ${routing}::jsonb, revision = revision + 1 where id = ${t.id} returning revision`);
  expect(rows.rows).toHaveLength(1);
  for (const g of [GATEWAY, GATEWAY_2]) {
    const r = await ask(t.key, `unknown ${uid()}`, {}, {}, g);
    expect(r.status).toBe(200);
    expect(r.headers.get('x-tomato-route')).toBe(`${t.name}/cheapest`);
  }
});

it('the name or id of a policy means nothing as a model name', async () => {
  const p = await policy(ordered(['gpt-6-sol']));
  const t = await adminTeam(admin);
  teams.push(t.id);
  for (const model of [p.name, p.id]) expect((await ask(t.key, `named ${uid()}`, { model })).headers.get('x-tomato-route')).toBe(`${t.name}/cheapest`);
});

it('an editor can make a policy, a viewer cannot', async () => {
  await policy(ordered(['gpt-6-luna']), await adminClient('editor'));
  const viewer = await adminClient('viewer');
  expect((await viewer('POST', '/policies', { name: `e2e-${uid()}`, definition: ordered(['gpt-6-luna']) })).status).toBe(403);
});
