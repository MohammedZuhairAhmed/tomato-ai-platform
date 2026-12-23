/** Provider problems, made by the stand-in or by the chaos header. */
import { createRedis, keys } from '@tomato/redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminClient, adminTeam, ask, chaos, chat, clearFaults, client, eventually, fault, forgetRequests, hookTeam, providerRequests, sleep, sseEvents, traceOf, uid, WEATHER } from '../helpers.ts';

const redis = createRedis({ timeoutMs: 1000 });
let key: string;
const PROVIDERS = ['openai', 'anthropic'] as const;
const other = (p: string) => (p === 'openai' ? 'anthropic' : 'openai');
const modelOf = { openai: 'gpt-6-luna', anthropic: 'claude-haiku-5-5' };

/** Forget what earlier tests did to breakers and keys, and wait until the gateways have seen it. */
async function heal(): Promise<void> {
  await clearFaults();
  // A gateway remembers what it did to a key itself for up to 3 seconds, until Redis has confirmed it.
  const touched = (await Promise.all(PROVIDERS.map((p) => redis.exists(keys.providerKeys(p))))).some(Boolean);
  await redis.del(...PROVIDERS.flatMap((p) => [keys.breaker(p), keys.providerKeys(p), keys.fault(p)]));
  await redis.del(keys.alerts);
  await sleep(touched ? 3200 : 1200);
}
beforeAll(async () => {
  key = await hookTeam({ rpm: 2000, budget_inr: 500 });
});
beforeEach(heal);
afterEach(clearFaults);
afterAll(async () => {
  await heal();
  redis.disconnect();
});

describe('chaos header', () => {
  it.each(PROVIDERS)('fail-provider=%s: plain, streamed and tool requests all succeed', async (p) => {
    await forgetRequests();
    const c = client(key, undefined, chaos(p));
    const { response } = await c.chat.completions.create({ model: 'auto', messages: [{ role: 'user', content: `a ${uid()}` }] }).withResponse();
    expect(response.headers.get('x-tomato-provider')).toBe(other(p));
    const s = await c.chat.completions.stream({ model: 'auto', messages: [{ role: 'user', content: `b ${uid()}` }] }).finalChatCompletion();
    expect(s.choices[0]?.message.content).toBeTruthy();
    const t = await c.chat.completions.create({ model: 'auto', messages: [{ role: 'user', content: 'weather in Pune' }], tools: [WEATHER] });
    expect(t.choices[0]?.message.tool_calls).toHaveLength(1);
    // The failing provider was never called, so nothing was spent there.
    expect((await providerRequests()).map((r) => r.provider)).not.toContain(p);
  });
  it.each(PROVIDERS)('a pinned model of %s falls back, says so, and shows the skipped call on the trace', async (p) => {
    const r = await ask(key, `pinned ${uid()}`, { model: modelOf[p] }, chaos(p));
    expect(r.status).toBe(200);
    expect(r.headers.get('x-tomato-fallback')).toBe('true');
    const t = await traceOf(r);
    expect(t.requests[0]).toMatchObject({ chaos: true, fallback: true, provider: other(p) });
    const attempts = t.spans.filter((s) => s.name === 'provider.attempt');
    expect(attempts[0]).toMatchObject({ status: 'error', attributes: { 'gen_ai.system': p, 'tomato.chaos': true } });
    expect(attempts.at(-1)).toMatchObject({ status: 'ok', attributes: { 'gen_ai.system': other(p) } });
  });
  it("a caller's broken tool arguments are the caller's problem and never open a breaker", async () => {
    const messages = [
      { role: 'user', content: `weather ${uid()}` },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city": ' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'sunny' },
    ];
    const bad = () => chat(key, { messages, tools: [WEATHER], model: modelOf.anthropic }, chaos('openai'));
    const all = await Promise.all(Array.from({ length: 12 }, bad));
    expect(all.map((r) => [r.status, r.body.error?.code])).toEqual(Array(12).fill([400, 'invalid_request']));
    expect((await ask(key, `fine ${uid()}`, { model: modelOf.anthropic })).headers.get('x-tomato-provider')).toBe('anthropic');
  });
  it('30 chaos requests in a row work, and leave the shared breaker closed', async () => {
    const all = await Promise.all(Array.from({ length: 30 }, () => ask(key, `burst ${uid()}`, {}, chaos('openai'))));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(await redis.hget(keys.breaker('openai'), 'state')).not.toBe('open');
    expect((await ask(key, `after ${uid()}`, { model: modelOf.openai })).headers.get('x-tomato-provider')).toBe('openai');
  });
});

describe('real provider failures fall back', () => {
  it.each([
    ['500', { mode: 'error', status: 500 }], ['503 overloaded', { mode: 'error', status: 503 }], ['429', { mode: 'rate_limit' }],
    ['rejected key', { mode: 'bad_key' }], ['no credit', { mode: 'no_credit' }], ['model gone', { mode: 'model_not_found' }], ['stream or body cut off at once', { mode: 'break_stream' }],
  ])('%s, on either provider', async (name, f) => {
    for (const p of PROVIDERS) {
      await fault({ provider: p, ...f });
      const r = await ask(key, `fail ${uid()}`, { model: modelOf[p] });
      expect(r.status, `${name} ${p}: ${JSON.stringify(r.body)}`).toBe(200);
      expect(r.headers.get('x-tomato-provider')).toBe(other(p));
      expect(r.headers.get('x-tomato-fallback')).toBe('true');
      if (f.mode !== 'break_stream') {
        const s = await ask(key, `fail ${uid()}`, { model: modelOf[p], stream: true });
        expect(s.headers.get('x-tomato-provider')).toBe(other(p));
        expect(s.body).toContain('[DONE]');
      }
      await heal();
    }
  }, 60_000);

  it('a provider that never answers a stream is left after 8 seconds', async () => {
    await fault({ provider: 'openai', mode: 'timeout' });
    const r = await ask(key, `slow ${uid()}`, { model: modelOf.openai, stream: true });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-tomato-provider')).toBe('anthropic');
    expect(r.ms).toBeGreaterThan(7500);
    expect(r.ms).toBeLessThan(12_000);
  });

  it('a short problem is solved by a retry at the same provider', async () => {
    await fault({ provider: 'openai', mode: 'error', status: 500, count: 1, route: 'chat' });
    const r = await ask(key, `retry ${uid()}`, { model: modelOf.openai });
    expect(r.headers.get('x-tomato-provider')).toBe('openai');
    expect(r.headers.get('x-tomato-fallback')).toBe('false');
    const attempts = (await traceOf(r)).spans.filter((s) => s.name === 'provider.attempt');
    expect(attempts.map((s) => s.status)).toEqual(['error', 'ok']);
  });

  it('a stream that breaks in the middle ends with an error event and is still billed', async () => {
    await fault({ provider: 'openai', mode: 'break_stream', route: 'chat' });
    const r = await ask(key, `Write 100 words about ${uid()}`, { model: modelOf.openai, stream: true });
    expect(r.status).toBe(200);
    expect(sseEvents(r.body).at(-1)).toMatchObject({ error: { code: 'upstream_error' } });
    expect(r.body).not.toContain('[DONE]');
    const t = await traceOf(r);
    expect(t.requests[0]).toMatchObject({ status: 502, usage_estimated: true });
    expect(Number(t.requests[0]?.cost_mc)).toBeGreaterThan(0);
  });

  it('503 with Retry-After when nobody answers, and every attempt is on the trace', async () => {
    await fault({ provider: 'all', mode: 'error', status: 500 });
    const r = await ask(key, `none ${uid()}`);
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('all_providers_unavailable');
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    const providers = (await traceOf(r)).spans.filter((s) => s.name === 'provider.attempt').map((s) => s.attributes['gen_ai.system']);
    expect(new Set(providers)).toEqual(new Set(PROVIDERS));
  });
});

it('a rejected platform key raises an alert that never contains the key', async () => {
  await fault({ provider: 'openai', mode: 'bad_key' });
  await ask(key, `alert ${uid()}`, { model: modelOf.openai });
  const alerts = await eventually(async () => {
    const a = await redis.hgetall(keys.alerts);
    return Object.keys(a).some((k) => k.startsWith('key:openai')) && a;
  }, 'alert');
  expect(JSON.stringify(alerts)).toMatch(/critical/);
  expect(JSON.stringify(alerts)).not.toContain('standin-openai-key');
  const admin = await adminClient('viewer');
  expect(JSON.stringify((await admin('GET', '/health')).body)).toMatch(/rejected the key/);
});

describe('circuit breaker', () => {
  it('opens after real failures, skips the provider, and closes again after a good trial call', async () => {
    await fault({ provider: 'openai', mode: 'error', status: 500, route: 'chat' });
    for (let i = 0; i < 8; i++) await ask(key, `break ${uid()}`, { model: modelOf.openai });
    expect(await redis.hget(keys.breaker('openai'), 'state')).toBe('open');
    await sleep(1200);
    await forgetRequests();
    const skipped = await ask(key, `open ${uid()}`, { model: modelOf.openai });
    expect(skipped.status).toBe(200);
    expect(skipped.headers.get('x-tomato-fallback')).toBe('true');
    expect((await providerRequests()).filter((r) => r.provider === 'openai' && r.path.includes('chat'))).toHaveLength(0);
    const span = (await traceOf(skipped)).spans.find((s) => s.attributes['tomato.skipped']);
    expect(span?.attributes['tomato.skipped']).toBe('breaker open');

    await clearFaults();
    await sleep(20_000);
    expect((await ask(key, `trial ${uid()}`, { model: modelOf.openai })).headers.get('x-tomato-provider')).toBe('openai');
    await eventually(async () => (await redis.hget(keys.breaker('openai'), 'state')) === 'closed', 'closed breaker');
  }, 60_000);

  it('an admin can switch a provider off for a while, and traffic moves away', async () => {
    const admin = await adminClient();
    expect((await admin('POST', '/faults', { provider: 'anthropic', seconds: 60 })).status).toBe(200);
    await sleep(1200);
    const r = await ask(key, `fault ${uid()}`, { model: modelOf.anthropic });
    expect(r.headers.get('x-tomato-provider')).toBe('openai');
    expect((await admin('DELETE', '/faults', { provider: 'anthropic' })).status).toBeLessThan(300);
  });
});

it('named routes and allowed providers of a team are followed', async () => {
  const admin = await adminClient();
  const t = await adminTeam(admin, { routing: { default: 'cheapest', routes: { summaries: 'best_quality' } } });
  const named = await ask(t.key, `x ${uid()}`, { model: 'summaries' });
  expect(named.headers.get('x-tomato-route')).toBe('summaries/best_quality');
  expect(named.body.model).toBe('claude-sonnet-5-6');
  expect((await admin('PATCH', `/teams/${t.id}`, { allowed_providers: ['openai'] })).status).toBe(200);
  await eventually(async () => (await ask(t.key, `y ${uid()}`)).headers.get('x-tomato-provider') === 'openai', 'policy change');
  expect((await ask(t.key, 'z', { model: 'claude-haiku-5-5' })).status).toBe(400);
});

it('a caller who hangs up stops the provider call, and does not count against the provider', async () => {
  const abort = new AbortController();
  const stream = await client(key).chat.completions.create({ model: modelOf.openai, messages: [{ role: 'user', content: 'Write 2000 words about rice' }], stream: true }, { signal: abort.signal });
  for await (const _ of stream) {
    abort.abort();
    break;
  }
  await sleep(500);
  expect(Object.keys(await redis.hgetall(keys.breaker('openai'))).filter((k) => k.startsWith('fail:'))).toEqual([]);
});
