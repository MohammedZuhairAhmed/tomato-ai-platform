/** A new provider from nothing to an answered request, through the admin API and without a restart. The stand-in plays it. */
import { existsSync } from 'node:fs';
import { createDb, loadPricing, schema } from '@tomato/db';
import { EventProducer } from '@tomato/kafka';
import { createRedis, keys } from '@tomato/redis';
import { envStr, newTraceId, newUlid, rate, selectCard, TOPICS, type UsageEvent } from '@tomato/shared';
import { and, eq } from '@tomato/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AdminClient, adminClient, adminTeam, ask, chaos, chat, clearFaults, eventually, fault, forgetRequests, GATEWAY, GATEWAY_2, hookTeam, type Json, providerRequests, type Reply, sleep, sseEvents, traceOf, uid, WEATHER,
} from '../helpers.ts';

const { db, pool } = createDb({ name: 'e2e-providers', max: 3 });
const redis = createRedis({ timeoutMs: 2000 });
const NATIVE = existsSync('.data/pids/gateway-1');
let admin: AdminClient;
const made: { teams: string[]; providers: string[]; policies: string[] } = { teams: [], providers: [], policies: [] };
/** Ten a minute are allowed, which is too few for this file. */
const moreChecks = async () => {
  const minute = Math.floor(Date.now() / 60_000);
  await redis.del(keys.providerChecks(minute), keys.providerChecks(minute + 1));
};
const ok = (r: { status: number; body: Json }) => {
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body;
};
const caps = { tools: true, jsonSchema: true, sampling: true, stop: true };
const price = { input: 0.01, output: 0.03 };

const newProvider = async (over: object = {}) => {
  const id = `e2e-${uid()}`;
  ok(await admin('POST', '/providers', { id, name: `E2E ${id}`, base_url: `https://${id}.example.com/v1`, ...over }));
  made.providers.push(id);
  return id;
};
const read = async (id: string) => ok(await admin('GET', `/providers/${id}`)).provider as Json;
const newKey = (id: string, key = `e2efake${uid()}${uid()}`) => admin('POST', `/providers/${id}/keys`, { name: 'main', org: `org-${uid()}`, key });
const newModel = async (id: string, over: object = {}) => {
  const model = `m-${uid()}`;
  ok(await admin('POST', `/providers/${id}/models`, { id: model, upstream_id: 'vendor/small-v2', quality_rank: 20, default_ttfb_ms: 300, caps, price, ...over }));
  return model;
};
/** The price travels on its own topic, so the first check can come a moment too early. */
const check = async (id: string, model: string): Promise<Json> => {
  for (let i = 0; ; i++) {
    await moreChecks();
    const c = ok(await admin('POST', `/providers/${id}/models/${model}/check`, {})).check;
    if (i > 20 || c.steps[0].step !== 'price') return c;
    await sleep(200);
  }
};
const switchOn = async (id: string, model: string) => {
  ok(await admin('PATCH', `/providers/${id}/models/${model}`, { enabled: true, expected_revision: (await read(id)).revision }));
  ok(await admin('PATCH', `/providers/${id}`, { enabled: true, expected_revision: (await read(id)).revision }));
};
/** All six steps of the admin app. */
const running = async (over: { settings?: object; upstream_id?: string; price?: object } = {}) => {
  await moreChecks();
  const id = await newProvider(over.settings ? { settings: over.settings } : {});
  ok(await newKey(id));
  const { settings: _s, ...m } = over;
  const model = await newModel(id, m);
  expect(await check(id, model)).toMatchObject({ ok: true });
  await switchOn(id, model);
  return { id, model };
};
const teamWith = async (allowed: string[] | null, over: object = {}) => {
  const t = await adminTeam(admin, over);
  made.teams.push(t.id);
  if (allowed) ok(await admin('PATCH', `/teams/${t.id}`, { allowed_providers: allowed }));
  return t;
};
const onBoth = (run: (g: string) => Promise<Reply>, want: (r: Reply) => boolean, what: string) =>
  Promise.all([GATEWAY, GATEWAY_2].map((g) => eventually(async () => { const r = await run(g); return want(r) && r; }, `${what} on ${g}`, 3000)));
const from = (id: string) => (r: Reply) => r.headers.get('x-tomato-provider') === id;

let shared: { id: string; model: string };
let team: { id: string; key: string; name: string };
beforeAll(async () => {
  admin = await adminClient();
  await clearFaults();
  shared = await running();
  team = await teamWith([shared.id, 'openai', 'anthropic'], { budgets: [{ period: 'monthly', limit_inr: 100, limit_tokens: null }] });
  await onBoth((g) => ask(team.key, `ready ${uid()}`, { model: shared.model }, {}, g), from(shared.id), 'the new provider');
}, 60_000);
beforeEach(async () => {
  await clearFaults();
  await redis.del(keys.breaker(shared.id), keys.breaker('openai'), keys.breaker('anthropic'));
});
afterAll(async () => {
  await clearFaults();
  for (const id of made.teams) await admin('DELETE', `/teams/${id}`, {});
  for (const id of made.policies) await admin('DELETE', `/policies/${id}`, {});
  for (const id of made.providers) await admin('DELETE', `/providers/${id}`, {});
  redis.disconnect();
  await pool.end();
});

describe('requests through an added provider', () => {
  it('plain: our name for the model in the answer, the name of the provider upstream', async () => {
    await forgetRequests();
    const r = await ask(team.key, `plain ${uid()}`, { model: shared.model });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.model).toBe(shared.model);
    const [seen] = (await providerRequests()).filter((x) => x.provider === shared.id);
    expect(seen.body.model).toBe('vendor/small-v2');
    expect(seen.body).not.toHaveProperty('reasoning_effort');
  });
  it('streamed, with usage and [DONE]', async () => {
    const r = await ask(team.key, `stream ${uid()}`, { model: shared.model, stream: true, stream_options: { include_usage: true } });
    expect(r.headers.get('x-tomato-provider')).toBe(shared.id);
    const events = sseEvents(r.body);
    expect(events.map((c) => c.choices[0]?.delta.content ?? '').join('').length).toBeGreaterThan(0);
    expect(events.at(-1).usage.total_tokens).toBeGreaterThan(0);
    expect(r.body).toContain('data: [DONE]');
  });
  it('with tools, and with a JSON schema', async () => {
    const t = await ask(team.key, `What is the weather in Pune? ${uid()}`, { model: shared.model, tools: [WEATHER] });
    expect(t.headers.get('x-tomato-provider')).toBe(shared.id);
    expect(t.body.choices[0].message.tool_calls[0].function.name).toBe('get_weather');
    const schema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false };
    const j = await ask(team.key, `Name a city ${uid()}`, { model: shared.model, response_format: { type: 'json_schema', json_schema: { name: 'c', schema, strict: true } } });
    expect(j.headers.get('x-tomato-provider')).toBe(shared.id);
    expect(JSON.parse(j.body.choices[0].message.content)).toEqual({ city: expect.any(String) });
  });
  it('personal data reaches it only as placeholders, and comes back in the answer', async () => {
    await forgetRequests();
    const r = await ask(team.key, `Please repeat my number 9876543210 ${uid()}`, { model: shared.model });
    expect(r.headers.get('x-tomato-provider')).toBe(shared.id);
    const sent = JSON.stringify((await providerRequests()).filter((x) => x.provider === shared.id));
    expect(sent).toContain('[PHONE_1]');
    expect(sent).not.toContain('9876543210');
    expect(JSON.stringify(r.body)).not.toContain('[PHONE_1]');
  });
  it('the ledger has the exact charge at the price that was set, and the budget goes down by it', async () => {
    const t = await teamWith([shared.id], { budgets: [{ period: 'monthly', limit_inr: 100, limit_tokens: null }] });
    const [r] = await onBoth((g) => ask(t.key, `charge ${uid()}`, { model: shared.model }, {}, g), from(shared.id), 'the team');
    const card = selectCard(await loadPricing(db), Date.now());
    const mc = rate(r?.body.usage, shared.model, card);
    expect(mc).toBeGreaterThan(0);
    // Worked out again without the shared function: USD per million, rupees per dollar, a million thousandths of a credit per rupee.
    const u = r?.body.usage;
    const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
    expect(mc).toBe(Math.ceil(Number(((((u.prompt_tokens - cached) * price.input + cached * price.input + u.completion_tokens * price.output) / 1e6) * card.fx_usd_inr * 1e6).toFixed(6))));
    const line = await eventually(async () => (await db.select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.traceId, r?.headers.get('x-tomato-trace-id') as string)))[0], 'the charge');
    expect(line).toMatchObject({ teamId: t.id, provider: shared.id, model: shared.model, amountMc: -mc });
    const charged = async () => (await db.select().from(schema.ledgerEntries).where(and(eq(schema.ledgerEntries.teamId, t.id), eq(schema.ledgerEntries.kind, 'usage')))).reduce((n, e) => n - e.amountMc, 0);
    await eventually(async () => {
      const b = ok(await admin('GET', `/teams/${t.id}`)).balances.find((x: Json) => x.period === 'monthly');
      return b.spent_mc > 0 && b.spent_mc === (await charged());
    }, 'the budget');
  });
});

describe('who can reach it', () => {
  it('a team that does not list it never gets there with cheapest, although it is the cheapest, and gets a 400 by name', async () => {
    const t = await teamWith(null);
    await forgetRequests();
    for (const g of [GATEWAY, GATEWAY_2]) for (let i = 0; i < 5; i++) expect((await ask(t.key, `not there ${uid()}`, {}, {}, g)).status).toBe(200);
    expect((await providerRequests()).filter((x) => x.provider === shared.id)).toEqual([]);
    const named = await ask(t.key, 'x', { model: shared.model });
    expect(named.status).toBe(400);
    expect(named.body.error.message).toContain(shared.model);
    const models = await (await fetch(`${GATEWAY}/v1/models`, { headers: { authorization: `Bearer ${t.key}` } })).json() as Json;
    expect(models.data.map((m: Json) => m.id)).not.toContain(shared.model);
    // The team that lists it does go there first, because it is the cheapest.
    expect((await ask(team.key, `cheapest ${uid()}`)).headers.get('x-tomato-provider')).toBe(shared.id);
  });
  it("the graders' endpoints answer as before while no provider is open to all teams", async () => {
    expect(await (await fetch(`${GATEWAY}/api/eval/providers`)).json()).toEqual({ providers: ['openai', 'anthropic'] });
    const key = await hookTeam();
    expect((await ask(key, 'x', {}, chaos(shared.id))).status).toBe(400);
    expect((await ask(key, `auto ${uid()}`)).headers.get('x-tomato-route')).toMatch(/\/cheapest$/);
  });
  it('opened to all teams it is on the list of the graders too, and closed again it is gone', async () => {
    const { id } = await running();
    const set = async (access: string) => ok(await admin('PATCH', `/providers/${id}`, { access, expected_revision: (await read(id)).revision }));
    const list = async (g: string) => ((await (await fetch(`${g}/api/eval/providers`)).json()) as { providers: string[] }).providers.includes(id);
    await set('all');
    for (const g of [GATEWAY, GATEWAY_2]) await eventually(() => list(g), 'the open provider', 3000);
    await set('chosen');
    for (const g of [GATEWAY, GATEWAY_2]) await eventually(async () => !(await list(g)), 'the closed provider', 3000);
  });
});

describe('when it fails', () => {
  it('the chaos header takes its name, and the answer comes from another provider', async () => {
    const r = await ask(team.key, `chaos ${uid()}`, { model: shared.model }, chaos(shared.id));
    expect(r.status).toBe(200);
    expect(r.headers.get('x-tomato-fallback')).toBe('true');
    expect(['openai', 'anthropic']).toContain(r.headers.get('x-tomato-provider'));
  });
  it('a team on a custom policy with this provider first still gets an answer: plain, streamed and with tools', async () => {
    const p = ok(await admin('POST', '/policies', { name: `e2e-${uid()}`, definition: { kind: 'ordered', models: [shared.model], others: true, max_usd_per_m: null, max_first_byte_ms: null } })).policy;
    made.policies.push(p.id);
    const t = await teamWith([shared.id, 'openai', 'anthropic'], { routing: { default: p.id, routes: {} } });
    await onBoth((g) => ask(t.key, `first ${uid()}`, {}, {}, g), from(shared.id), 'the policy');
    for (const over of [{}, { stream: true }, { tools: [WEATHER] }]) {
      const r = await ask(t.key, `What is the weather in Pune? ${uid()}`, over, chaos(shared.id));
      expect(r.status).toBe(200);
      expect(r.headers.get('x-tomato-fallback')).toBe('true');
    }
  });
  it('its breaker opens after enough failures, and requests go around it', async () => {
    await fault({ provider: shared.id, mode: 'error', status: 500 });
    await Promise.all(Array.from({ length: 12 }, () => ask(team.key, `down ${uid()}`, { model: shared.model })));
    await eventually(async () => (await redis.hget(keys.breaker(shared.id), 'state')) === 'open', 'the open breaker');
    await sleep(1200);
    await forgetRequests();
    expect((await ask(team.key, `around ${uid()}`, { model: shared.model })).headers.get('x-tomato-fallback')).toBe('true');
    expect((await providerRequests()).filter((x) => x.provider === shared.id)).toEqual([]);
    expect(ok(await admin('GET', '/health')).providers.find((p: Json) => p.provider === shared.id)?.breaker).toBe('open');
  });
  it('a simulated outage works for it like for the others', async () => {
    ok(await admin('POST', '/faults', { provider: shared.id, seconds: 30 }));
    await onBoth((g) => ask(team.key, `outage ${uid()}`, { model: shared.model }, {}, g), (r) => r.headers.get('x-tomato-fallback') === 'true', 'the outage');
    ok(await admin('DELETE', '/faults', { provider: shared.id }));
    await sleep(1200); // until both gateways have seen it, or their failures would open the breaker again
    await redis.del(keys.breaker(shared.id));
    await onBoth((g) => ask(team.key, `outage over ${uid()}`, { model: shared.model }, {}, g), from(shared.id), 'the end of the outage');
  });
});

describe('the check', () => {
  it('shows each step, and is paid by the platform', async () => {
    await moreChecks();
    const c = await check(shared.id, shared.model);
    expect(c).toMatchObject({ ok: true });
    expect(c.steps.map((s: Json) => s.step)).toEqual(['plain answer', 'stream', 'tools', 'JSON schema']);
    await eventually(async () => (await db.select().from(schema.ledgerEntries).where(and(eq(schema.ledgerEntries.teamId, 'team_platform'), eq(schema.ledgerEntries.model, shared.model)))).length >= 4, 'the charges');
  });
  it.each([['no-usage', /how many tokens/], ['redirects', /redirect/], ['leaks-key', /\[key\]/]])('a model that is "%s" does not pass, and cannot be switched on', async (upstream_id, why) => {
    await moreChecks();
    const id = await newProvider();
    const secret = `e2efake${uid()}${uid()}`;
    ok(await newKey(id, secret));
    const model = await newModel(id, { upstream_id });
    const c = await check(id, model);
    expect(c.ok).toBe(false);
    expect(c.steps[0].detail).toMatch(why);
    expect(JSON.stringify(c)).not.toContain(secret);
    const { revision } = await read(id);
    expect((await admin('PATCH', `/providers/${id}/models/${model}`, { enabled: true, expected_revision: revision })).status).toBe(409);
    expect((await admin('PATCH', `/providers/${id}`, { enabled: true, expected_revision: revision })).status).toBe(409);
  });
  it('a key that the provider rejects can only be saved paused', async () => {
    await moreChecks();
    const id = await newProvider();
    const key = `e2efake${uid()}${uid()}`;
    await fault({ provider: id, mode: 'bad_key', key });
    const refused = await newKey(id, key);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toMatch(/does not accept this key/);
    expect((await read(id)).keys).toEqual([]);
    ok(await admin('POST', `/providers/${id}/keys`, { name: 'x', org: 'x', key, paused: true }));
    expect((await read(id)).keys).toMatchObject([{ state: 'paused' }]);
  });
  it('the right name for the output limit is part of it', async () => {
    const { model } = await running({ settings: { max_tokens_field: 'max_completion_tokens' }, upstream_id: 'mct-large' });
    expect(model).toBeTruthy();
    await moreChecks();
    const id = await newProvider();
    ok(await newKey(id));
    expect((await check(id, await newModel(id, { upstream_id: 'mct-large' }))).steps[0].detail).toMatch(/max_tokens/);
  });
  it('the path is closed without the right token', async () => {
    for (const headers of [{}, { 'x-internal-token': 'wrong' }] as Record<string, string>[]) {
      const r = await fetch(`${GATEWAY}/internal/provider-check`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ provider: shared.id, model: shared.model }) });
      expect(r.status).toBe(403);
    }
  });
  it.skipIf(NATIVE)('and never reaches a gateway through the public address, with or without the token', async () => {
    const site = envStr('PUBLIC_URL', 'http://localhost:8000').replace(/\/$/, '');
    await forgetRequests();
    for (const headers of [{}, { 'x-internal-token': envStr('INTERNAL_TOKEN') }] as Record<string, string>[]) {
      const r = await fetch(`${site}/internal/provider-check`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ provider: shared.id, model: shared.model }) });
      // Whatever the admin app says about a page that it does not have. A gateway would answer 200, 400 or 403 in JSON.
      expect([404, 405, 307, 308, 302, 303]).toContain(r.status);
      expect(await r.text()).not.toMatch(/"steps"|for the admin app only/);
    }
    expect((await providerRequests()).filter((x) => x.provider === shared.id)).toEqual([]);
  });
  it('at most ten a minute', async () => {
    await moreChecks();
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await admin('POST', `/providers/${shared.id}/models/${shared.model}/check`, {})).status);
    // The minute can change in the middle, so the last one or none is refused, and never one of the first ten.
    expect(statuses.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 200));
    expect([200, 429]).toContain(statuses[10]);
    await moreChecks();
  });
});

describe('changes', () => {
  it.each(['http://api.example.com/v1', 'https://127.0.0.1/v1', 'https://169.254.169.254/v1', 'https://10.1.2.3/v1', 'https://[::1]/v1', 'https://[::ffff:127.0.0.1]/v1', 'https://2130706433/v1', 'https://localhost/v1', 'https://api.example.com:8443/v1'])(
    'the address %s is refused', async (base_url) => {
      const r = await admin('POST', '/providers', { id: `e2e-${uid()}`, name: 'x', base_url });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
    });
  it('a new address switches it off at once, and the old key is not sent anywhere', async () => {
    const { id, model } = await running();
    const t = await teamWith([id, 'openai']);
    await onBoth((g) => ask(t.key, `before ${uid()}`, { model }, {}, g), from(id), 'the provider');
    ok(await admin('PATCH', `/providers/${id}`, { base_url: `https://moved-${id}.example.com/v1`, expected_revision: (await read(id)).revision }));
    await onBoth((g) => ask(t.key, `after ${uid()}`, { model }, {}, g), from('openai'), 'the way around');
    await forgetRequests();
    const now = await read(id);
    expect(now).toMatchObject({ enabled: false, keys: [] });
    expect((await check(id, model)).steps).toEqual([{ step: 'key', ok: false, detail: 'There is no key for this provider yet' }]);
    await ask(t.key, `later ${uid()}`);
    expect((await providerRequests()).filter((x) => x.provider === id)).toEqual([]);
  });
  it('two price changes at the same moment both survive, and a new price counts from the next request', async () => {
    const [a, b] = [await running(), await running()];
    const set = async (p: { id: string; model: string }, input: number) => admin('PATCH', `/providers/${p.id}/models/${p.model}`, { price: { input, output: 1 }, expected_revision: (await read(p.id)).revision });
    for (const r of await Promise.all([set(a, 0.7), set(b, 0.8)])) ok(r);
    const card = selectCard(await loadPricing(db), Date.now() + 1000);
    expect([card.models[a.model]?.usd.input, card.models[b.model]?.usd.input]).toEqual([0.7, 0.8]);
  });
  it('deleting it keeps old charges, and a late usage event is still charged', async () => {
    const { id, model } = await running();
    const t = await teamWith([id, 'openai']);
    const [r] = await onBoth((g) => ask(t.key, `old ${uid()}`, { model }, {}, g), from(id), 'the provider');
    const trace = r?.headers.get('x-tomato-trace-id') as string;
    // The embedding for the cache has a line of its own under the same trace.
    const lines = () => db.select().from(schema.ledgerEntries).where(and(eq(schema.ledgerEntries.traceId, trace), eq(schema.ledgerEntries.model, model)));
    await eventually(async () => (await lines()).length === 1, 'the first charge');
    ok(await admin('DELETE', `/providers/${id}`, {}));
    await onBoth((g) => ask(t.key, `gone ${uid()}`, { model }, {}, g), from('openai'), 'the way around');
    expect((await lines())[0]).toMatchObject({ provider: id, model });

    const late: UsageEvent = {
      schema_version: 1, kind: 'usage', event_id: newUlid(), ts: new Date().toISOString(), team_id: t.id, key_id: null, trace_id: newTraceId(), status: 'ok', provisional_mc: 0,
      attempts: [{ provider: id, model, estimated: false, usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } } }],
    };
    const producer = new EventProducer();
    await eventually(async () => producer.healthy, 'Kafka');
    await producer.send(TOPICS.usage, t.id, late);
    await producer.close();
    const [line] = await eventually(async () => { const l = await db.select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.eventId, late.event_id)); return l.length > 0 && l; }, 'the late charge');
    expect(line).toMatchObject({ provider: id, model });
    expect(line?.amountMc).toBeLessThan(0);
  });
  it('old traces of a deleted provider still open', async () => {
    const { id, model } = await running();
    const t = await teamWith([id, 'openai']);
    const [r] = await onBoth((g) => ask(t.key, `trace ${uid()}`, { model }, {}, g), from(id), 'the provider');
    await traceOf(r as Reply);
    ok(await admin('DELETE', `/providers/${id}`, {}));
    const shown = ok(await admin('GET', `/traces/${r?.headers.get('x-tomato-trace-id')}`));
    expect(JSON.stringify(shown)).toContain(model);
  });
  it('it cannot be switched off while it is the only provider of a team, and the team is named', async () => {
    const { id } = await running();
    const t = await teamWith([id]);
    const r = await admin('PATCH', `/providers/${id}`, { enabled: false, expected_revision: (await read(id)).revision });
    expect(r.status).toBe(409);
    expect(r.body.error.message).toContain(t.name);
  });
  it('only an admin may change any of it', async () => {
    for (const role of ['editor', 'viewer'] as const) {
      const who = await adminClient(role);
      expect((await who('GET', `/providers/${shared.id}`)).status).toBe(200);
      expect((await who('POST', '/providers', { id: `e2e-${uid()}`, name: 'x', base_url: 'https://a.example.com' })).status).toBe(403);
      expect((await who('PATCH', `/providers/${shared.id}`, { access: 'all', expected_revision: 1 })).status).toBe(403);
      expect((await who('POST', `/providers/${shared.id}/models/${shared.model}/check`, {})).status).toBe(403);
      expect((await who('DELETE', `/providers/${shared.id}`, {})).status).toBe(403);
    }
  });
});

it('a model without tools is left out when a request has tools', async () => {
  const { id, model } = await (async () => {
    await moreChecks();
    const id = await newProvider();
    ok(await newKey(id));
    const model = await newModel(id, { caps: { ...caps, tools: false } });
    expect((await check(id, model)).steps.map((s: Json) => s.step)).toEqual(['plain answer', 'stream', 'JSON schema']);
    await switchOn(id, model);
    return { id, model };
  })();
  const t = await teamWith([id, 'openai']);
  await onBoth((g) => ask(t.key, `cheap ${uid()}`, {}, {}, g), from(id), 'the provider');
  const r = await chat(t.key, { messages: [{ role: 'user', content: 'What is the weather in Pune?' }], tools: [WEATHER] });
  expect(r.headers.get('x-tomato-provider')).toBe('openai');
  expect(r.headers.get('x-tomato-fallback')).toBe('false');
  const named = await ask(t.key, 'x', { model, tools: [WEATHER] });
  expect(named.status).toBe(400);
  expect(named.body.error.message).toMatch(/does not support tools/);
});
