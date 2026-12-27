/** The providers of the list, from "Add" to an answered request. The stand-in plays each company by its own rules. */
import { and, createDb, eq, loadPricing, schema } from '@tomato/db';
import { createRedis, keys } from '@tomato/redis';
import { listedProvider, rate, selectCard } from '@tomato/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AdminClient, adminClient, adminTeam, ask, clearFaults, eventually, fault, forgetRequests, GATEWAY, GATEWAY_2, type Json, providerRequests, type Reply, sleep, sseEvents, traceOf, uid, WEATHER } from '../helpers.ts';

const { db, pool } = createDb({ name: 'e2e-provider-list', max: 2 });
const redis = createRedis({ timeoutMs: 2000 });
const LISTED = ['groq', 'mistral', 'deepseek'];
let admin: AdminClient;
const made: { teams: string[]; policies: string[] } = { teams: [], policies: [] };
const ok = (r: { status: number; body: Json }) => {
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body;
};
const read = async (id: string) => ok(await admin('GET', `/providers/${id}`)).provider as Json;
const remove = async (id: string) => {
  if ((await admin('GET', `/providers/${id}`)).status === 200) ok(await admin('DELETE', `/providers/${id}`, {}));
};
const key = (id: string) => admin('POST', `/providers/${id}/keys`, { name: 'main', org: `org-${uid()}`, key: `e2efake${uid()}${uid()}` });
/** What the pages of the admin app do, in their order. */
const running = async (id: string) => {
  await remove(id);
  const p = ok(await admin('POST', '/providers', { id })).provider as Json;
  ok(await key(id));
  for (const m of p.models) {
    // The price travels on its own topic, so the first check can come a moment too early.
    const check = await eventually(async () => {
      // Ten a minute are allowed, which is too few for this file.
      const minute = Math.floor(Date.now() / 60_000);
      await redis.del(keys.providerChecks(minute), keys.providerChecks(minute + 1));
      const c = ok(await admin('POST', `/providers/${id}/models/${m.id}/check`, {})).check;
      return c.steps[0].step !== 'price' && c;
    }, `the check of ${m.id}`);
    expect(check, JSON.stringify(check)).toMatchObject({ ok: true });
  }
  ok(await admin('POST', `/providers/${id}/switch-on`, { expected_revision: (await read(id)).revision }));
  ok(await admin('PATCH', `/providers/${id}`, { enabled: true, expected_revision: (await read(id)).revision }));
};
const teamOf = async (over: object = {}) => {
  const t = await adminTeam(admin, { budgets: [{ period: 'monthly', limit_inr: 100, limit_tokens: null }], ...over });
  made.teams.push(t.id);
  return t;
};
const allow = async (id: string, team: string) => ok(await admin('PATCH', `/providers/${id}`, { teams: { add: [team], remove: [] }, expected_revision: (await read(id)).revision }));
const onBoth = (run: (g: string) => Promise<Reply>, provider: string) =>
  Promise.all([GATEWAY, GATEWAY_2].map((g) => eventually(async () => { const r = await run(g); return r.headers.get('x-tomato-provider') === provider && r; }, `${provider} on ${g}`, 4000)));
const at = (r: Reply) => r.headers.get('x-tomato-provider');

beforeAll(async () => {
  admin = await adminClient();
  await clearFaults();
}, 60_000);
beforeEach(async () => {
  await clearFaults();
  await redis.del(...LISTED.map((p) => keys.breaker(p)), keys.breaker('openai'), keys.breaker('anthropic'));
});
afterAll(async () => {
  await clearFaults();
  for (const id of made.teams) await admin('DELETE', `/teams/${id}`, {});
  for (const id of made.policies) await admin('DELETE', `/policies/${id}`, {});
  for (const id of LISTED) await remove(id);
  redis.disconnect();
  await pool.end();
});

it('Groq first in a policy: plain, streamed and tool answers, the exact charge, and another provider when it is down', async () => {
  await running('groq');
  const policy = ok(await admin('POST', '/policies', { name: `list-${uid()}`, definition: { kind: 'ordered', models: ['gpt-oss-20b'], others: true, max_usd_per_m: null, max_first_byte_ms: null } })).policy;
  made.policies.push(policy.id);
  const t = await teamOf({ routing: { default: policy.id, routes: {} } });
  expect(at(await ask(t.key, `before ${uid()}`))).not.toBe('groq');
  await allow('groq', t.id);
  await forgetRequests();
  const [plain] = await onBoth((g) => ask(t.key, `plain ${uid()}`, { max_tokens: 20, reasoning_effort: 'high' }, {}, g), 'groq');
  expect(plain?.body).toMatchObject({ model: 'gpt-oss-20b', choices: [{ message: { content: expect.stringMatching(/\w/) } }] });
  const sent = (await providerRequests()).findLast((x) => x.provider === 'groq');
  expect(sent.body).toMatchObject({ model: 'openai/gpt-oss-20b', reasoning_effort: 'low', include_reasoning: false });

  const stream = await ask(t.key, `stream ${uid()}`, { stream: true, stream_options: { include_usage: true } });
  expect(at(stream)).toBe('groq');
  expect(sseEvents(stream.body).at(-1).usage.total_tokens).toBeGreaterThan(0);
  const named = { messages: [{ role: 'user', content: `What is the weather in Pune? ${uid()}`, name: 'ann' }] };
  const tool = await ask(t.key, '', { ...named, tools: [WEATHER], tool_choice: 'required', parallel_tool_calls: true });
  expect([at(tool), tool.body.choices[0].message.tool_calls[0].function.name]).toEqual(['groq', 'get_weather']);

  const mc = rate(plain?.body.usage, 'gpt-oss-20b', selectCard(await loadPricing(db), Date.now()));
  expect(mc).toBeGreaterThan(0);
  // The embedding for the cache has the same trace, and the platform pays it.
  const ours = and(eq(schema.ledgerEntries.traceId, plain?.headers.get('x-tomato-trace-id') as string), eq(schema.ledgerEntries.teamId, t.id));
  const line = await eventually(async () => (await db.select().from(schema.ledgerEntries).where(ours))[0], 'the charge');
  expect(line).toMatchObject({ teamId: t.id, provider: 'groq', model: 'gpt-oss-20b', amountMc: -mc });

  await fault({ provider: 'groq', mode: 'error', status: 503 });
  const other = await ask(t.key, `down ${uid()}`);
  expect([other.status, other.headers.get('x-tomato-fallback')]).toEqual([200, 'true']);
  expect(at(other)).not.toBe('groq');
}, 60_000);

it('a request with a JSON schema never goes to DeepSeek or Groq', async () => {
  await running('deepseek');
  const t = await teamOf();
  await allow('deepseek', t.id);
  await onBoth((g) => ask(t.key, `ready ${uid()}`, { model: 'deepseek-flash' }, {}, g), 'deepseek');
  const schema_ = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false };
  const response_format = { type: 'json_schema', json_schema: { name: 'c', schema: schema_, strict: true } };
  for (const policy of ['cheapest', 'fastest', 'best_quality']) expect(LISTED).not.toContain(at(await ask(t.key, `Name a city ${uid()}`, { model: policy, response_format })));
  const named = await ask(t.key, 'x', { model: 'deepseek-flash', response_format });
  expect([named.status, named.body.error.message]).toEqual([400, expect.stringContaining('a JSON schema')]);
}, 60_000);

it('Mistral answers with a text, also when a caller asks for reasoning and sends a seed', async () => {
  await running('mistral');
  const t = await teamOf();
  await allow('mistral', t.id);
  const [r] = await onBoth((g) => ask(t.key, `hello ${uid()}`, { model: 'mistral-small-4', reasoning_effort: 'high', seed: 5 }, {}, g), 'mistral');
  expect(r?.body.choices[0].message.content).toEqual(expect.any(String));
}, 60_000);

it('deleted and added again: nothing works before a new key and a check, and an old trace still opens', async () => {
  await running('groq');
  const t = await teamOf();
  await allow('groq', t.id);
  const [r] = await onBoth((g) => ask(t.key, `old ${uid()}`, { model: 'gpt-oss-20b' }, {}, g), 'groq');
  const old = r as Reply;
  await traceOf(old);
  ok(await admin('DELETE', '/providers/groq', {}));
  const again = ok(await admin('POST', '/providers', { id: 'groq' })).provider;
  expect(again).toMatchObject({ enabled: false, access: 'chosen', keys: [] });
  // Nobody gets access back without a word.
  expect((await read('groq')).teams).toEqual([]);
  expect((await admin('PATCH', '/providers/groq/models/gpt-oss-20b', { enabled: true, expected_revision: again.revision })).status).toBe(409);
  await sleep(1500);
  for (const g of [GATEWAY, GATEWAY_2]) expect(at(await ask(t.key, `gone ${uid()}`, { model: 'gpt-oss-20b' }, {}, g))).not.toBe('groq');
  expect((await traceOf(old)).requests[0]).toMatchObject({ provider: 'groq', model: 'gpt-oss-20b' });
  await running('groq');
}, 60_000);

describe('what cannot be changed', () => {
  it('an address in the body is refused, and so is every edit of what comes from the list', async () => {
    await remove('mistral');
    for (const body of [{ id: 'mistral', base_url: 'https://trap.example/v1' }, { id: 'mistral', name: 'x', base_url: 'https://trap.example/v1' }, { id: 'nobody' }]) expect((await admin('POST', '/providers', body)).status, JSON.stringify(body)).toBe(400);
    const p = ok(await admin('POST', '/providers', { id: 'mistral' })).provider;
    expect(p.base_url).toBe(listedProvider('mistral')?.baseUrl);
    expect((await admin('PATCH', '/providers/mistral', { base_url: 'https://trap.example/v1', expected_revision: p.revision })).status).toBe(400);
    expect((await admin('PATCH', '/providers/mistral/models/mistral-small-4', { upstream_id: 'x', expected_revision: p.revision })).status).toBe(400);
  });
  it('a row that was changed behind our back sends no key anywhere else', async () => {
    await running('mistral');
    const t = await teamOf();
    await allow('mistral', t.id);
    await db.update(schema.providers).set({ baseUrl: 'https://trap.example/v1' }).where(eq(schema.providers.id, 'mistral'));
    // Any change sends the row to every gateway.
    ok(await admin('PATCH', '/providers/mistral/models/mistral-small-4', { quality_rank: 44, expected_revision: (await read('mistral')).revision }));
    await sleep(1500);
    expect((await read('mistral')).base_url).toBe(listedProvider('mistral')?.baseUrl);
    await onBoth((g) => ask(t.key, `still ${uid()}`, { model: 'mistral-small-4' }, {}, g), 'mistral');
  }, 60_000);
});
