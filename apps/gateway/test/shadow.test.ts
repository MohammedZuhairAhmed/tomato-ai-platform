/** Shadow copies: what is copied, what stops them, and that they touch nothing that real requests depend on. */
import { BUILT_IN, type ChatRequest, type ChatResult, defaultRateCard, findModel, makeUsage, type ModelInfo, type ShadowResult, type TraceEvent, type UsageEvent } from '@tomato/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RequestContext } from '../src/context.ts';
import { type CallOptions, ProviderError } from '../src/providers/types.ts';
import { Slots } from '../src/resilience/limiter.ts';
import type { Services } from '../src/services.ts';
import { ShadowRunner } from '../src/shadow.ts';
import { chat, context, team } from './helpers.ts';

const test = (over: object = {}) => ({ id: 'shadow_1', model: 'claude-haiku-5-5', percent: 100, daily_limit_mc: 1_000_000, ends_at: new Date(Date.now() + 60_000).toISOString(), ...over });
const TOOL = { type: 'function' as const, function: { name: 'get_weather', parameters: {} } };
const answer = (over: object = {}): ChatResult =>
  ({ id: 'x', object: 'chat.completion', created: 1, model: 'claude-haiku-5-5', usage: makeUsage(100, 50), choices: [{ index: 0, message: { role: 'assistant', content: 'the copy', ...over }, finish_reason: 'stop', logprobs: null }] }) as ChatResult;

let sent: ChatRequest[];
let shadows: ShadowResult[];
let usage: UsageEvent[];
let touched: string[];
let redis: Record<string, number>;
beforeEach(() => {
  sent = [];
  shadows = [];
  usage = [];
  touched = [];
  redis = {};
});

const services = (over: Record<string, unknown> = {}, call: (o: CallOptions) => Promise<ChatResult> = async () => answer()): Services => {
  const adapter = {
    name: 'anthropic',
    chat: async (req: ChatRequest, _m: ModelInfo, o: CallOptions) => (sent.push(req), call(o)),
    async *chatStream(req: ChatRequest, _m: ModelInfo, o: CallOptions) {
      sent.push(req);
      const r = await call(o);
      yield { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: r.choices[0]?.message.content }, finish_reason: 'stop' }] };
      yield { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [], usage: r.usage };
    },
  };
  const never = (name: string) => () => void touched.push(name);
  return {
    config: { catalogue: BUILT_IN, card: () => defaultRateCard(90), team: (id: string) => team({ id }), detector: () => ({ find: () => [] }) },
    adapters: new Map([['anthropic', adapter]]),
    credentials: { pick: () => ({ key: 'k', label: 'l', org: 'o' }), rejected: never('rejected'), noCredit: never('noCredit'), rateLimited: never('rateLimited'), modelMissing: never('modelMissing') },
    breakers: { state: () => 'closed', redisUp: true, report: never('breaker'), acquire: never('acquire') },
    shared: { hasFault: () => false, recordLatency: never('latency') },
    retries: { call: never('retry'), tryRetry: never('retry') },
    slots: new Slots(), loopLag: { tooHigh: false },
    budget: { seededShare: () => 0, record: () => {} }, scripts: { spend: async () => {} },
    events: { trace: (e: TraceEvent) => e.shadow && shadows.push(e.shadow as ShadowResult), usage: (e: UsageEvent) => usage.push(e) },
    redis: {
      get: async (k: string) => redis[k] ?? null,
      pipeline: () => { const p = { incrby: (k: string, n: number) => ((redis[k] = (redis[k] ?? 0) + n), p), expire: () => p, exec: async () => [] }; return p; },
    },
    ...over,
  } as unknown as Services;
};
/** A request that was just answered by gpt-6-luna. */
const done = (over: Partial<RequestContext> = {}, req: object = {}, t: object = {}): RequestContext =>
  context(chat('My number is [PHONE_1]', { user: 'ravi@example.com', ...req }), {
    team: team({ shadow: test(), ...t }), status: 200, served: findModel('gpt-6-luna') as ModelInfo, cache: 'miss', redactedOutput: 'the real one',
    attempts: [{ provider: 'openai', model: 'gpt-6-luna', usage: makeUsage(100, 40), estimated: false, open: false, ms: 120 }], ...over,
  });
const run = async (ctx: RequestContext, s = services(), aborted = false) => {
  const r = new ShadowRunner(s, () => 0.5);
  r.offer(ctx, aborted);
  await new Promise((x) => setTimeout(x, 10));
  return r;
};

describe('a copy', () => {
  it('goes to the candidate with placeholders and without the user, and both sides are recorded', async () => {
    await run(done());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'My number is [PHONE_1]' }] });
    expect(shadows).toEqual([expect.objectContaining({ outcome: 'ok', real_model: 'gpt-6-luna', shadow_model: 'claude-haiku-5-5', real_ms: 120, real_tokens_out: 40, shadow_tokens_out: 50, answer: 'the copy', real_json_valid: null, same_tools: null })]);
  });
  it('is charged to the platform with an event of its own, and never to the team', async () => {
    const ctx = done();
    await run(ctx);
    expect(usage).toEqual([expect.objectContaining({ team_id: 'team_platform', own_cost: 'shadow', key_id: null, trace_id: ctx.traceId, attempts: [expect.objectContaining({ model: 'claude-haiku-5-5', usage: makeUsage(100, 50) })] })]);
    expect(usage[0]?.event_id).not.toBe(ctx.requestId);
    // Counted for the test, and for the platform's own daily cap.
    expect(Object.entries(redis).filter(([k]) => k.startsWith('shadow:shadow_1:')).map(([, n]) => n)).toEqual([shadows[0]?.shadow_cost_mc]);
  });
  it('uses the same mode as the real request', async () => {
    await run(done({ stream: true }));
    expect(shadows[0]).toMatchObject({ outcome: 'ok', stream: true, answer: 'the copy' });
  });
  it('compares JSON and tools', async () => {
    const schema = { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] };
    const format = { response_format: { type: 'json_schema', json_schema: { name: 'x', schema } } };
    await run(done({ redactedOutput: '{"a":1}' }, format), services({}, async () => answer({ content: '{"a":"no"}' })));
    expect(shadows.at(-1)).toMatchObject({ real_json_valid: true, shadow_json_valid: false });
    const called = JSON.stringify({ content: null, tool_calls: [{ id: '1', name: 'get_weather', arguments: '{}' }] });
    const same = answer({ content: null, tool_calls: [{ id: '2', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Pune"}' } }] });
    await run(done({ redactedOutput: called }, { tools: [TOOL] }), services({}, async () => same));
    expect(shadows.at(-1)).toMatchObject({ same_tools: true, real_json_valid: null });
    await run(done({ redactedOutput: called }, { tools: [TOOL] }));
    expect(shadows.at(-1)).toMatchObject({ same_tools: false });
  });
  it('after a repair the first answer of the real model is compared, not the repaired one', async () => {
    const format = { response_format: { type: 'json_object' } };
    const call = (ms: number, out: number) => ({ provider: 'openai', model: 'gpt-6-luna', usage: makeUsage(100, out), estimated: false, open: false, ms });
    await run(done({ redactedOutput: '{"a":1}', repaired: true, outputValid: true, attempts: [call(120, 40), call(80, 5)] }, format), services({}, async () => answer({ content: '{"a":1}' })));
    expect(shadows[0]).toMatchObject({ real_ms: 120, real_tokens_out: 40, real_json_valid: false, shadow_json_valid: true });
  });
  it('a copy that is too slow is charged on an estimate, so that the daily limit still works', async () => {
    await run(done(), services({}, async () => { throw new ProviderError('timeout', 'x'); }));
    expect(usage).toEqual([expect.objectContaining({ team_id: 'team_platform', attempts: [expect.objectContaining({ estimated: true })] })]);
    expect(shadows[0]).toMatchObject({ outcome: 'failed', reason: 'timeout' });
    expect(shadows[0]?.shadow_cost_mc).toBeGreaterThan(0);
  });
  it('keeps no answer when the team stores none', async () => {
    await run(done({}, {}, { payload_logging: false }));
    expect(shadows[0]).toMatchObject({ outcome: 'ok', answer: '' });
  });
});

describe('what is never copied, and not counted either', () => {
  it.each<[string, () => RequestContext, boolean?]>([
    ['a cache hit', () => done({ cache: 'hit' })],
    ['a chaos request', () => done({ chaos: 'openai' })],
    ['a failure', () => done({ status: 503, served: null })],
    ['a caller who hung up', () => done(), true],
    ['an answer of the candidate itself', () => done({ served: findModel('claude-haiku-5-5') as ModelInfo })],
    ['a picture', () => done({}, { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x.test/a.png' } }] }] })],
    ['a request that is large in bytes and not in letters', () => done({}, { messages: [{ role: 'user', content: 'न'.repeat(100_000) }] })],
    ['a very large request', () => done({}, { messages: [{ role: 'user', content: 'x'.repeat(300_000) }] })],
    ['a team of the test hook', () => done({}, {}, { created_via_eval_hook: true })],
    ['a test whose time is over', () => done({}, {}, { shadow: test({ ends_at: new Date(Date.now() - 1).toISOString() }) })],
    ['a request outside the share', () => done({}, {}, { shadow: test({ percent: 50 }) })],
    ['a team without a test', () => done({}, {}, { shadow: null })],
  ])('%s', async (_, make, aborted = false) => {
    await run(make(), services(), aborted);
    expect([sent, shadows, usage]).toEqual([[], [], []]);
  });
});

describe('what stops a copy, and is counted as skipped', () => {
  const skipped = (reason: string) => {
    expect(sent).toEqual([]);
    expect(shadows).toEqual([expect.objectContaining({ outcome: 'skipped', reason, shadow_cost_mc: 0 })]);
  };
  it.each<[string, Record<string, unknown>]>([
    ['gateway busy', { loopLag: { tooHigh: true } }],
    ['breaker not closed', { breakers: { state: () => 'open', redisUp: true } }],
    ['Redis is away', { breakers: { state: () => 'closed', redisUp: false } }],
    ['Redis is away', { redis: { get: async () => { throw new Error('gone'); } } }],
    ['simulated outage', { shared: { hasFault: () => true } }],
    ['no usable key', { credentials: { pick: () => ({ blocked: 'paused', reason: 'x' }) } }],
    ['half of the platform cap is used', { budget: { seededShare: () => 0.5 } }],
    ['model is off', { adapters: new Map() }],
  ])('%s', async (reason, over) => {
    await run(done(), services(over));
    skipped(reason);
  });
  it('the list of allowed providers, also when it was changed after the start', async () => {
    await run(done({}, {}, { allowed_providers: ['openai'] }));
    skipped('provider not allowed');
  });
  it('the daily limit', async () => {
    const s = services({ redis: { get: async () => '1000000' } });
    await run(done(), s);
    skipped('daily limit reached');
    expect(s.slots.count('shadow')).toBe(0);
  });
  it('half of the calls to this provider being in use', async () => {
    const s = services();
    for (let i = 0; i < 200; i++) s.slots.tryTake('p:anthropic', 400);
    await run(done(), s);
    skipped('provider busy');
  });
  it('ten copies at once: there is no queue', async () => {
    const s = services({}, () => new Promise(() => {}));
    const r = new ShadowRunner(s, () => 0);
    for (let i = 0; i < 12; i++) r.offer(done(), false);
    expect(shadows.map((x) => x.reason)).toEqual(['too many copies running', 'too many copies running']);
    expect(s.slots.count('shadow')).toBe(10);
  });
});

describe('a candidate that fails harms nobody', () => {
  it.each<[string, ProviderError]>([
    ['unavailable', new ProviderError('unavailable', 'x', { status: 500 })],
    ['rate limited', new ProviderError('rate_limited', 'x', { status: 429 })],
    ['bad key', new ProviderError('bad_key', 'x', { status: 401 })],
    ['no credit', new ProviderError('no_credit', 'x', { status: 402 })],
  ])('%s: one try, and no breaker, key state, retry budget or latency hears of it', async (reason, error) => {
    const s = services({}, async () => { throw error; });
    await run(done(), s);
    expect(sent).toHaveLength(1);
    expect(touched).toEqual([]);
    expect(shadows).toEqual([expect.objectContaining({ outcome: 'failed', reason, shadow_cost_mc: 0 })]);
    expect(usage).toEqual([]);
    expect([s.slots.count('shadow'), s.slots.count('p:anthropic')]).toEqual([0, 0]);
  });
  it('after "too many requests" there are no more copies to that provider for a while', async () => {
    const r = new ShadowRunner(services({}, async () => { throw new ProviderError('rate_limited', 'x'); }), () => 0);
    r.offer(done(), false);
    await new Promise((x) => setTimeout(x, 10));
    r.offer(done(), false);
    expect(shadows.map((x) => x.reason)).toEqual(['rate limited', 'provider rate limit']);
  });
  it('even a broken runner does not throw into the request', () => {
    const r = new ShadowRunner({} as Services, () => 0);
    expect(() => r.offer(done(), false)).not.toThrow();
  });
});

it('stopping ends the running copies, and what they used is still charged', async () => {
  const s = services({}, (o) => new Promise((_, no) => o.signal.addEventListener('abort', () => no(o.signal.reason))));
  const r = await run(done(), s);
  expect(usage).toEqual([]);
  await r.stop();
  expect(usage).toEqual([expect.objectContaining({ team_id: 'team_platform', attempts: [expect.objectContaining({ estimated: true })] })]);
  r.offer(done(), false);
  expect(shadows.at(-1)).toMatchObject({ outcome: 'skipped', reason: 'stopping' });
});
