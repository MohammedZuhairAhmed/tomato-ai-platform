/** Semantic cache: when it answers, when it must not, and that teams never share. */
import { createDb, eq, schema } from '@tomato/db';
import { createRedis, keys } from '@tomato/redis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminClient, adminTeam, ask, chat, clearFaults, eventually, fault, GATEWAY_2, hookTeam, type Reply, sleep, sseEvents, traceOf, uid } from '../helpers.ts';

const { db, pool } = createDb({ name: 'e2e' });
const redis = createRedis({ timeoutMs: 1000 });
let key: string;
beforeAll(async () => {
  key = await hookTeam();
});
beforeEach(clearFaults);
afterAll(() => {
  redis.disconnect();
  return pool.end();
});
const cache = (r: Reply) => r.headers.get('x-tomato-cache');
const text = (r: Reply) => r.body.choices[0].message.content;

it('the same question again is a hit at once, also on the other gateway and as a stream', async () => {
  const q = `How do I store fresh coriander for a week? ${uid()}`;
  const first = await ask(key, q);
  const second = await ask(key, q);
  const third = await ask(key, q, {}, {}, GATEWAY_2);
  const stream = await ask(key, q, { stream: true, stream_options: { include_usage: true } });
  expect([first, second, third, stream].map(cache)).toEqual(['miss', 'hit', 'hit', 'hit']);
  expect(text(second)).toBe(text(first));
  expect(second.body.usage).toEqual(first.body.usage);
  const events = sseEvents(stream.body);
  expect(events.map((c) => c.choices[0]?.delta?.content ?? '').join('')).toBe(text(first));
  expect(events.at(-1).usage).toEqual(first.body.usage);
  expect((await traceOf(second)).requests[0]).toMatchObject({ cache: 'hit', cache_layer: 'exact', cost_mc: expect.toSatisfy((v) => Number(v) === 0) });
});

it('other words with the same meaning hit the semantic layer', async () => {
  const tag = uid();
  const first = await ask(key, `Which spices do I need for a classic chicken biryani ${tag}?`);
  // The vector row is written after the answer. The stand-in's embeddings ignore word order and filler words.
  await eventually(async () => (await db.select().from(schema.cacheEntries).where(eq(schema.cacheEntries.question, `Which spices do I need for a classic chicken biryani ${tag}?`))).length === 1, 'cache row');
  const again = await ask(key, `For a classic chicken biryani ${tag}, which spices do I need?`);
  expect(cache(again)).toBe('hit');
  expect(text(again)).toBe(text(first));
  const t = await traceOf(again);
  expect(t.requests[0]?.cache_layer).toBe('semantic');
  expect(t.spans.find((s) => s.name === 'cache.lookup')?.attributes['tomato.cache_similarity']).toBeGreaterThanOrEqual(0.9);
});

describe('never a wrong answer', () => {
  const pair = async (a: object, b: object, k = key) => {
    await chat(k, a);
    await new Promise((r) => setTimeout(r, 150));
    return cache(await chat(k, b));
  };
  const u = (content: string) => ({ messages: [{ role: 'user', content }] });
  it('other numbers', async () => {
    const t = uid();
    expect(await pair(u(`Can I return an opened jar of mango pickle ${t} after 7 days?`), u(`Can I return an opened jar of mango pickle ${t} after 10 days?`))).toBe('miss');
  });
  it('a negation', async () => {
    const t = uid();
    expect(await pair(u(`Which vegetables should be stored in the fridge ${t}?`), u(`Which vegetables should not be stored in the fridge ${t}?`))).toBe('miss');
  });
  it('another system prompt, another earlier turn, another output format, another length limit', async () => {
    const q = `Summarise our delivery promise for customers please ${uid()}`;
    const variants = [
      u(q),
      { messages: [{ role: 'system', content: 'Answer in Hindi' }, ...u(q).messages] },
      { messages: [{ role: 'user', content: 'We deliver in 2 hours' }, { role: 'assistant', content: 'ok' }, ...u(q).messages] },
      { ...u(q), response_format: { type: 'json_object' } },
      { ...u(q), max_tokens: 12 },
      { ...u(q), model: 'gpt-6-luna' },
      { ...u(q), model: 'best_quality' },
    ];
    for (const v of variants) expect(cache(await chat(key, v)), JSON.stringify(v)).toBe('miss');
  });
  it('a high temperature, tools, or personal data', async () => {
    const q = `Suggest a name for a tomato soup ${uid()}`;
    expect(await pair({ ...u(q), temperature: 0.8 }, { ...u(q), temperature: 0.8 })).toBe('miss');
    expect(await pair({ ...u(q), temperature: 0.2 }, { ...u(q), temperature: 0.2 })).toBe('hit');
    const p = `Where is the order for 9876543210 ${uid()}`;
    expect(await pair(u(p), u(p))).toBe('miss');
  });
  it('an answer that was cut short', async () => {
    const q = { ...u(`Write 200 words about jackfruit ${uid()}`), max_tokens: 10 };
    expect(await pair(q, q)).toBe('miss');
  });
});

it('two teams that ask the same thing never share an answer', async () => {
  const q = `What are the opening hours of the Pune warehouse? ${uid()}`;
  const [a, b] = [await hookTeam(), await hookTeam()];
  expect(cache(await ask(a, q))).toBe('miss');
  expect(cache(await ask(a, q))).toBe('hit');
  expect(cache(await ask(b, q))).toBe('miss');
  expect(cache(await ask(b, q))).toBe('hit');
});

it('threshold, TTL, switching off and purging work without a restart', async () => {
  const admin = await adminClient();
  const t = await adminTeam(admin);
  const q = `Is there a delivery fee for large orders of vegetables? ${uid()}`;
  await ask(t.key, q);
  expect(cache(await ask(t.key, q))).toBe('hit');
  expect((await admin('POST', `/teams/${t.id}/purge-cache`, { reason: 'test' })).status).toBeLessThan(300);
  await eventually(async () => cache(await ask(t.key, q)) === 'miss', 'purge');
  expect(cache(await ask(t.key, q))).toBe('hit');

  await admin('PATCH', `/teams/${t.id}`, { cache: { enabled: false, ttl_s: 3600, threshold: 0.95 } });
  await eventually(async () => cache(await ask(t.key, q)) === 'miss' && cache(await ask(t.key, q)) === 'miss', 'cache off');

  await admin('PATCH', `/teams/${t.id}`, { cache: { enabled: true, ttl_s: 2, threshold: 0.95 } });
  const short = `Short lived question about basmati rice prices ${uid()}`;
  await eventually(async () => {
    const x = `${short} ${uid()}`;
    await ask(t.key, x);
    return cache(await ask(t.key, x)) === 'hit';
  }, 'cache on');
  const y = `${short} last`;
  await ask(t.key, y);
  await new Promise((r) => setTimeout(r, 2300));
  expect(cache(await ask(t.key, y))).toBe('miss');
});

it('purging every cache reaches all teams on both gateways, and the caches fill again', async () => {
  const admin = await adminClient();
  const teams = [await hookTeam(), await hookTeam()];
  const q = `How long do fresh curry leaves keep in the fridge? ${uid()}`;
  for (const k of teams) {
    await ask(k, q);
    expect(cache(await ask(k, q))).toBe('hit');
    expect(cache(await ask(k, q, {}, {}, GATEWAY_2))).toBe('hit');
  }
  expect((await admin('POST', '/cache/purge-all', { reason: 'test' })).status).toBe(200);
  // One team per gateway: the first miss stores the answer again, and both gateways share that store.
  await eventually(async () => cache(await ask(teams[0] as string, q)) === 'miss', 'purge on gateway 1');
  await eventually(async () => cache(await ask(teams[1] as string, q, {}, {}, GATEWAY_2)) === 'miss', 'purge on gateway 2');
  for (const k of teams) expect(cache(await ask(k, q))).toBe('hit');
});

it("a stand-in model's answer is not kept under the name of the model that was asked for", async () => {
  // The three errors below must not open the breaker together with those of the tests before.
  await redis.del(keys.breaker('openai'));
  await sleep(1100);
  const key = await hookTeam();
  const q = `Which spices belong in a good sambar powder? ${uid()}`;
  await fault({ provider: 'openai', mode: 'error', status: 500, count: 3, route: 'chat' });
  const first = await ask(key, q, { model: 'gpt-6-sol' });
  await clearFaults();
  expect(first.headers.get('x-tomato-fallback')).toBe('true');
  const second = await ask(key, q, { model: 'gpt-6-sol' });
  expect(second.headers.get('x-tomato-cache')).toBe('miss');
  expect(second.headers.get('x-tomato-provider')).toBe('openai');
});

it('says why the cache was not used', async () => {
  const reason = async (over: object, headers: Record<string, string> = {}) => (await ask(key, `Which tea is good in the rain? ${uid()}`, over, headers)).headers.get('x-tomato-cache-reason');
  expect(await reason({})).toBeNull();
  expect(await reason({}, { 'X-Tomato-Chaos': 'fail-provider=openai' })).toBe('chaos');
  expect(await reason({ temperature: 0.9 })).toBe('temperature');
  const personal = await ask(key, `Call me on 98765 43210 about tea ${uid()}`);
  expect([cache(personal), personal.headers.get('x-tomato-cache-reason')]).toEqual(['miss', 'personal-data']);
});

it('when embeddings fail, answers still come and exact repeats still hit', async () => {
  await fault({ provider: 'openai', mode: 'slow', delay_ms: 3000, route: 'embeddings' });
  const q = `Do you deliver cut flowers in Bengaluru as well? ${uid()}`;
  const first = await ask(key, q);
  expect(first.status).toBe(200);
  expect(first.ms).toBeLessThan(1500);
  expect(cache(await ask(key, q))).toBe('hit');
});

it('an answer whose embedding was slow is still found by other words later', async () => {
  const tag = uid();
  const q = `Which flour do I need for soft homemade naan ${tag}?`;
  // More than a request waits for it (500 ms), less than the call may take (2 s).
  await fault({ provider: 'openai', mode: 'slow', delay_ms: 900, route: 'embeddings' });
  const first = await ask(key, q);
  await clearFaults();
  await eventually(async () => (await db.select().from(schema.cacheEntries).where(eq(schema.cacheEntries.question, q))).length === 1, 'cache row');
  const again = await ask(key, `For soft homemade naan ${tag}, which flour do I need?`);
  expect(cache(again)).toBe('hit');
  expect(text(again)).toBe(text(first));
});
