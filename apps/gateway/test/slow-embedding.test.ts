/** An embedding that is slow may cost a hit, but never the request, and never the place in the cache. */
import { BUILT_IN } from '@tomato/shared';
import { describe, expect, it } from 'vitest';
import type { Services } from '../src/services.ts';
import { lookUp } from '../src/steps/cache.ts';
import { chat, context } from './helpers.ts';

const services = (delayMs: number, candidates: boolean) => {
  const asked: string[] = [];
  const s = {
    config: { cacheEpoch: () => '1.1', catalogue: BUILT_IN, card: () => ({ pricing_version: 'v', fx_usd_inr: 90, markup: 0, models: {} }), team: () => undefined },
    cacheRedis: { get: async () => null },
    semantic: { hasCandidates: async () => candidates, nearest: async (_t: string, _k: unknown, v: string) => (asked.push(v), null) },
    breakers: { state: () => 'closed' }, shared: { hasFault: () => false }, credentials: { pick: () => ({ key: 'k' }) },
    adapters: new Map([['openai', { embed: (_q: string, o: { signal: AbortSignal }) => new Promise((done, fail) => {
      setTimeout(() => done({ vector: '[1]', tokens: 1 }), delayMs);
      o.signal.addEventListener('abort', () => fail(new Error('aborted')));
    }) }]]),
  } as unknown as Services;
  return { s, asked };
};
const timed = async (delayMs: number, candidates: boolean) => {
  const { s, asked } = services(delayMs, candidates);
  const start = performance.now();
  const r = await lookUp(context(chat('Which spices go into sambar at home?')), s);
  return { ms: performance.now() - start, vector: 'miss' in r ? await r.miss?.vector : 'hit', asked };
};

describe('a slow embedding', () => {
  it('nothing to compare with: no waiting, and the vector still arrives to be stored', async () => {
    const r = await timed(700, false);
    expect(r.ms).toBeLessThan(200);
    expect(r.vector).toBe('[1]');
  });
  it('something to compare with: waits up to the limit, goes on, and still stores', async () => {
    const r = await timed(800, true);
    expect(r.ms).toBeGreaterThan(400);
    expect(r.ms).toBeLessThan(700);
    expect(r.asked).toEqual([]);
    expect(r.vector).toBe('[1]');
  });
  it('fast enough: the stored questions are compared', async () => {
    expect((await timed(20, true)).asked).toEqual(['[1]']);
  });
  it('one that never comes is given up', async () => {
    expect((await timed(5000, false)).vector).toBeNull();
  });
});
