/** A/B tests in the gateway: who is on which side, what counts, and what may be cached. */
import { armOf, Catalogue, defaultRateCard, findModel, type ModelInfo, type PolicyConfig, type SplitArm } from '@tomato/shared';
import { describe, expect, it } from 'vitest';
import { cacheKey } from '../src/cache/keys.ts';
import type { RequestContext } from '../src/context.ts';
import type { Services } from '../src/services.ts';
import { store } from '../src/steps/cache.ts';
import { choosePolicy, route } from '../src/steps/route.ts';
import { chat, context, team } from './helpers.ts';

const ID = 'policy_01ARZ3NDEKTSV4RRFFQ69G5FAV' as const;
const ARMS: [SplitArm, SplitArm] = [{ model: 'gpt-6-luna', percent: 50 }, { model: 'gpt-6-sol', percent: 50 }];
const TOOL = { type: 'function' as const, function: { name: 'f', parameters: {} } };
const weak: ModelInfo = { ...(findModel('gpt-6-sol') as ModelInfo), id: 'weak', provider: 'acme', caps: { ...(findModel('gpt-6-sol') as ModelInfo).caps, tools: false } };
const catalogue = new Catalogue([{ id: 'acme', name: 'Acme', kind: 'openai_compatible', access: 'all', enabled: true }], [weak]);
const card = defaultRateCard(90);
card.models.weak = { provider: 'acme', usd: { input: 1, cached: 1, cacheWrite: 1, output: 1 } };

const services = (arms = ARMS, over: Partial<PolicyConfig> = {}): Services => {
  const p: PolicyConfig = { id: ID, name: 'ab', revision: 4, version: 2, deleted: false, definition: { kind: 'split', arms, others: true }, ...over };
  return {
    config: { catalogue, card: () => card, policy: () => p, detector: () => ({ find: () => [] }) },
    credentials: { configured: () => true }, adapters: new Map(['openai', 'anthropic', 'acme'].map((x) => [x, {}])), shared: { latencyMs: () => undefined }, cacheRedis: { set: async () => void saved++ },
  } as unknown as Services;
};
let saved = 0;
const plan = (over: Partial<RequestContext> = {}, req: object = {}, s = services()) => {
  const c = context(chat('What is the capital of France, please tell me?', req), { team: team({ routing: { default: ID, routes: {} }, ...(over.team ?? {}) }), ...over });
  route(c, s, choosePolicy(c, s));
  return c;
};
const models = (c: RequestContext) => c.candidates.map((x) => x.model.id);
/** A caller that is on this side. */
const onSide = (side: 0 | 1, arms = ARMS) => Array.from({ length: 50 }, (_, i) => `u${i}`).find((u) => armOf(arms, ID, u) === side) as string;

describe('the side of a caller', () => {
  it('starts the order with its own model and is recorded with policy and version', () => {
    const [a, b] = [plan({ userTag: onSide(0) }), plan({ userTag: onSide(1) })];
    expect([models(a).slice(0, 2), models(b).slice(0, 2)]).toEqual([['gpt-6-luna', 'gpt-6-sol'], ['gpt-6-sol', 'gpt-6-luna']]);
    expect(b.policy).toEqual({ id: ID, version: 2, arm: 'gpt-6-sol' });
    expect(b.route).toBe('a/ab');
  });
  it('comes from the header, then from the body, then from the trace', () => {
    expect(plan({ userTag: onSide(1) }, { user: onSide(0) }).policy?.arm).toBe('gpt-6-sol');
    expect(plan({}, { user: onSide(1) }).policy?.arm).toBe('gpt-6-sol');
    const trace = { traceId: 'a'.repeat(32) };
    expect(new Set(Array.from({ length: 5 }, () => plan(trace).policy?.arm)).size).toBe(1);
  });
  it('nothing that is recorded holds the raw user', () => {
    const c = plan({}, { user: 'ravi@example.com' });
    expect(JSON.stringify([c.policy, c.policyRef, c.route, c.tracer.spans])).not.toContain('ravi');
  });
});

describe('only fair requests are part of the test', () => {
  const arms: [SplitArm, SplitArm] = [{ model: 'gpt-6-luna', percent: 50 }, { model: 'weak', percent: 50 }];
  it('a request that one model cannot do is answered in the order of the list and not counted', () => {
    const c = plan({ userTag: onSide(1, arms) }, { tools: [TOOL] }, services(arms));
    expect(models(c)[0]).toBe('gpt-6-luna');
    expect(models(c)).not.toContain('weak');
    expect(c.policy?.arm).toBe('');
    expect(plan({ userTag: onSide(1, arms) }, {}, services(arms)).policy?.arm).toBe('weak');
  });
  it('neither is a team that may use only one of them', () => {
    expect(plan({ userTag: onSide(1, arms), team: team({ routing: { default: ID, routes: {} }, allowed_providers: ['openai'] }) }, {}, services(arms)).policy?.arm).toBe('');
  });
  it('nor a request that names a model', () => {
    const c = plan({ userTag: onSide(1) }, { model: 'claude-haiku-5-5' });
    expect(models(c)[0]).toBe('claude-haiku-5-5');
    expect(c.policy?.arm).toBe('');
  });
});

describe('the cache', () => {
  it('keeps the two sides apart', () => {
    const key = (side: 0 | 1) => cacheKey(plan({ userTag: onSide(side) }), '1.1')?.exact;
    expect(key(0)).toBeDefined();
    expect(key(0)).not.toBe(key(1));
  });
  it("does not store an answer of the other side's model, also when both are at one provider", async () => {
    const answer = { id: 'x', object: 'chat.completion' as const, created: 1, model: 'm', usage: {} as never, choices: [{ index: 0, message: { role: 'assistant' as const, content: 'Paris' }, finish_reason: 'stop' as const, logprobs: null }] };
    const put = async (served: string) => {
      const c = plan({ userTag: onSide(0) });
      c.served = findModel(served) as ModelInfo;
      saved = 0;
      await store(c, services(), { key: cacheKey(c, '1.1') as never, vector: Promise.resolve(null) }, answer as never);
      return saved;
    };
    expect(await put('gpt-6-luna')).toBe(1);
    expect(await put('gpt-6-sol')).toBe(0);
  });
});
