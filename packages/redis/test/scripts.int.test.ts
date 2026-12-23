import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRedis, keys, LimiterScripts, type Redis } from '../src/index.ts';

let redis: Redis;
let s: LimiterScripts;
beforeAll(async () => {
  redis = createRedis({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', timeoutMs: 2000 });
  await new Promise((r) => redis.once('ready', r));
  s = new LimiterScripts(redis);
});
afterAll(() => redis.disconnect());

const none = { mc: null, tokens: null };
const k = (team: string) => ({ rpm: keys.rateLimit(team, 'k'), tpm: keys.tokenRate(team), daily: keys.spend(team, 'd'), monthly: keys.spend(team, 'm') });
const admit = (team: string, over: Partial<Parameters<LimiterScripts['admit']>[1]> = {}) =>
  s.admit(k(team), { rpm: 5, tpm: null, tokens: 0, daily: none, monthly: none, ...over });

describe('ADMIT', () => {
  it('rpm 5: exactly five of twenty concurrent requests pass, and the wait is the rest of the minute', async () => {
    const team = randomUUID();
    const r = await Promise.all(Array.from({ length: 20 }, () => admit(team)));
    expect(r.filter((x) => x.code === 0)).toHaveLength(5);
    const refused = r.filter((x) => x.code === 1);
    for (const x of refused) expect(x.retryAfterMs).toBeGreaterThan(59_000);
    for (const x of refused) expect(x.retryAfterMs).toBeLessThanOrEqual(60_000);
  });
  /** Moves the stored state into the past, which is the same as waiting. */
  const wait = async (team: string, ms: number) => {
    const [tat, start, n] = ((await redis.get(k(team).rpm)) as string).split(':').map(Number) as [number, number, number];
    await redis.set(k(team).rpm, `${tat - ms}:${start - ms}:${n}`);
  };
  it('slow callers get no sixth request within the minute either', async () => {
    const team = randomUUID();
    for (let i = 0; i < 5; i++) {
      expect((await admit(team)).code).toBe(0);
      await wait(team, 5000);
    }
    const sixth = await admit(team);
    expect(sixth.code).toBe(1);
    expect(sixth.retryAfterMs).toBeGreaterThan(34_000);
    await wait(team, 35_000);
    expect((await admit(team)).code).toBe(0);
  });
  it('gives no double burst at the edge of two minutes', async () => {
    const team = randomUUID();
    await admit(team);
    await wait(team, 58_000);
    for (let i = 0; i < 4; i++) expect((await admit(team)).code).toBe(0);
    await wait(team, 3000);
    const next = await Promise.all(Array.from({ length: 5 }, () => admit(team)));
    expect(next.filter((r) => r.code === 0).length).toBeLessThanOrEqual(2);
  });
  it('checks budgets first and names the one that is used up', async () => {
    const team = randomUUID();
    await s.spend(k(team).daily, k(team).monthly, 100, 50);
    expect((await admit(team, { monthly: { mc: 100, tokens: null } })).detail).toBe('monthly:inr');
    expect((await admit(team, { daily: { mc: null, tokens: 50 } })).detail).toBe('daily:tokens');
    expect((await admit(team, { daily: { mc: 101, tokens: 51 }, monthly: { mc: 101, tokens: 51 } })).code).toBe(0);
    expect((await admit(team, { daily: { mc: 0, tokens: null } })).code).toBe(2);
  });
  it('limits tokens per minute with the same algorithm', async () => {
    const team = randomUUID();
    expect((await admit(team, { rpm: 100, tpm: 1000, tokens: 800 })).code).toBe(0);
    expect((await admit(team, { rpm: 100, tpm: 1000, tokens: 800 })).detail).toBe('tpm');
    expect((await admit(team, { rpm: 100, tpm: 1000, tokens: 100 })).code).toBe(0);
  });
});

describe('breaker', () => {
  it('opens at 5 failures of 8 calls, half-opens with two probes, then closes or reopens', async () => {
    const key = keys.breaker(randomUUID());
    for (let i = 0; i < 4; i++) expect(await s.report(key, 'ok')).toBe('closed');
    for (let i = 0; i < 4; i++) expect(await s.report(key, 'fail')).toBe('closed'); // 4 failures: not enough
    expect(await s.report(key, 'fail')).toBe('open'); // 5 of 9 = 56%
    expect(await s.acquire(key)).toBe('no');
    await redis.hset(key, 'opened_at', Math.floor(Date.now() / 1000) - 21); // cooldown over
    const slots = await Promise.all([1, 2, 3, 4].map(() => s.acquire(key)));
    expect(slots.filter((x) => x === 'probe')).toHaveLength(2);
    expect(await s.report(key, 'fail')).toBe('open');
    await redis.hset(key, 'opened_at', Math.floor(Date.now() / 1000) - 21);
    expect(await s.acquire(key)).toBe('probe');
    expect(await s.report(key, 'ok')).toBe('closed');
    expect(await s.acquire(key)).toBe('closed');
  });
  it('stays closed below a 50% error rate', async () => {
    const key = keys.breaker(randomUUID());
    for (let i = 0; i < 10; i++) await s.report(key, 'ok');
    for (let i = 0; i < 9; i++) expect(await s.report(key, 'fail')).toBe('closed');
  });
});
