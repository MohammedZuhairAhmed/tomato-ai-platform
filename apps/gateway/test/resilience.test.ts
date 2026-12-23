import type { Redis } from '@tomato/redis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCredentials, ProviderCredentials } from '../src/providers/credentials.ts';
import { parseRetryAfter } from '../src/providers/http.ts';
import { LocalBreaker } from '../src/resilience/breaker.ts';
import { LocalLimiter, RetryBudget, Slots } from '../src/resilience/limiter.ts';

beforeEach(() => void vi.useFakeTimers({ now: 1_000_000_000 }));
afterEach(() => void vi.useRealTimers());

describe('local rate limiter', () => {
  it('rpm 5: five pass, the sixth waits for the rest of the minute', () => {
    const l = new LocalLimiter();
    expect([1, 2, 3, 4, 5].map(() => l.take('k', 5))).toEqual([0, 0, 0, 0, 0]);
    expect(l.take('k', 5)).toBe(60_000);
    vi.advanceTimersByTime(12_000);
    expect(l.take('k', 5)).toBe(48_000);
    vi.advanceTimersByTime(48_000);
    expect([1, 2, 3, 4, 5].map(() => l.take('k', 5))).toEqual([0, 0, 0, 0, 0]);
    expect(l.take('other', 5)).toBe(0);
  });
});

describe('circuit breaker rules', () => {
  const fail = (b: LocalBreaker, n: number) => { for (let i = 0; i < n; i++) b.report('fail'); };
  it('opens at 5 failures and half of at least 8 calls, not before', () => {
    const b = new LocalBreaker();
    fail(b, 7);
    expect(b.state).toBe('closed');
    fail(b, 1);
    expect(b.state).toBe('open');
    expect(b.acquire()).toBe(false);
  });
  it('stays closed when most calls work', () => {
    const b = new LocalBreaker();
    for (let i = 0; i < 20; i++) b.report('ok');
    fail(b, 10);
    expect(b.state).toBe('closed');
  });
  it('forgets failures after 30 seconds', () => {
    const b = new LocalBreaker();
    fail(b, 7);
    vi.advanceTimersByTime(31_000);
    fail(b, 7);
    expect(b.state).toBe('closed');
  });
  it('after 20 seconds lets two trial calls through and follows their result', () => {
    const b = new LocalBreaker();
    fail(b, 8);
    vi.advanceTimersByTime(20_000);
    expect([b.acquire(), b.acquire(), b.acquire()]).toEqual([true, true, false]);
    b.report('fail');
    expect(b.state).toBe('open');
    vi.advanceTimersByTime(20_000);
    expect(b.acquire()).toBe(true);
    b.report('ok');
    expect(b.state).toBe('closed');
  });
});

it('retry budget: at least 3, then a fifth of the calls', () => {
  const r = new RetryBudget({ ratio: 0.2, floor: 3, windowMs: 10_000 });
  r.call('p');
  expect([1, 2, 3, 4].map(() => r.tryRetry('p'))).toEqual([true, true, true, false]);
  for (let i = 0; i < 24; i++) r.call('p');
  expect([1, 2, 3].map(() => r.tryRetry('p'))).toEqual([true, true, false]);
  vi.advanceTimersByTime(10_001);
  expect(r.tryRetry('p')).toBe(true);
});

it('slots count what is running', () => {
  const s = new Slots();
  expect([s.tryTake('a', 2), s.tryTake('a', 2), s.tryTake('a', 2), s.tryTake('b', 1)]).toEqual([true, true, false, true]);
  s.release('a');
  expect(s.tryTake('a', 2)).toBe(true);
});

it.each([[{ 'retry-after': '2' }, 2000], [{ 'retry-after-ms': '150', 'retry-after': '9' }, 150], [{ 'retry-after': new Date(1_000_005_000).toUTCString() }, 5000], [{}, undefined]])('retry-after %j', (h, ms) => {
  expect(parseRetryAfter(h)).toBe(ms);
});

describe('provider key pool', () => {
  const saved: Record<string, string> = {};
  const redis = { hset: async (_: string, label: string, v: string) => void (saved[label] = v), hget: async () => null } as unknown as Redis;
  const pool = (keys: string) => new ProviderCredentials(redis, { OPENAI_API_KEYS: keys });
  const label = (c: ReturnType<ProviderCredentials['pick']>) => ('blocked' in c ? c.blocked : c.key);

  it('reads keys and organisations, and makes labels that do not contain the key', () => {
    const [a, b] = parseCredentials('openai', ' sk-secret-1 | org-a , sk-secret-2 ');
    expect(a).toMatchObject({ key: 'sk-secret-1', org: 'org-a' });
    expect(b).toMatchObject({ key: 'sk-secret-2', org: 'default' });
    expect(a?.label).toMatch(/^openai-1-[0-9a-f]{4}$/);
  });
  it('a rate limit of the organisation does not bring a rejected key back', () => {
    const p = pool('k1,k2');
    const k1 = p.list('openai')[0] as never;
    const k2 = p.list('openai')[1] as never;
    p.rejected('openai', k1, 'revoked');
    p.rateLimited('openai', k2, 1000);
    vi.advanceTimersByTime(1100);
    expect(label(p.pick('openai'))).toBe('k2');
  });
  it('a rate-limited key next to a rejected one means "wait", not "broken"', () => {
    const p = pool('k1|a,k2|b');
    p.rejected('openai', p.list('openai')[0] as never, 'revoked');
    p.rateLimited('openai', p.list('openai')[1] as never, 1000);
    expect(label(p.pick('openai'))).toBe('paused');
  });
  it('a rejected key is switched off and the next one takes over', () => {
    const p = pool('k1,k2');
    const first = p.pick('openai');
    if ('blocked' in first) throw new Error('no key');
    p.rejected('openai', first, 'invalid');
    expect(label(p.pick('openai'))).toBe('k2');
    vi.advanceTimersByTime(3600_000);
    expect(label(p.pick('openai'))).toBe('k2');
    expect(JSON.stringify(saved)).not.toMatch(/k1|k2/);
    expect(JSON.parse(saved[first.label] as string)).toMatchObject({ state: 'off', until: null });
  });
  it('the only key is paused, never switched off for good', () => {
    const p = pool('k1');
    const c = p.pick('openai');
    if ('blocked' in c) throw new Error('no key');
    p.rejected('openai', c, 'invalid');
    expect(p.pick('openai')).toMatchObject({ blocked: 'unusable' });
    expect(label(p.pick('openai', true))).toBe('k1');
    vi.advanceTimersByTime(60_001);
    expect(label(p.pick('openai'))).toBe('k1');
  });
  it('a 429 pauses every key of that organisation, because the limit is shared', () => {
    const p = pool('k1|a,k2|a,k3|b');
    const c = p.pick('openai');
    if ('blocked' in c) throw new Error('no key');
    p.rateLimited('openai', c, 2000);
    expect(label(p.pick('openai'))).toBe('k3');
    vi.advanceTimersByTime(2001);
    expect(label(p.pick('openai'))).toBe('k1');
  });
  it('an admin who removes the shared state switches a key back on', () => {
    const p = pool('k1,k2');
    const c = p.pick('openai');
    if ('blocked' in c) throw new Error('no key');
    p.rejected('openai', c, 'x');
    p.setShared({ openai: { [c.label]: JSON.parse(saved[c.label] as string) } });
    vi.advanceTimersByTime(3001);
    p.setShared({ openai: { [c.label]: JSON.parse(saved[c.label] as string) } });
    expect(label(p.pick('openai'))).toBe('k2');
    p.setShared({ openai: {} });
    expect(label(p.pick('openai'))).toBe('k1');
  });
});
