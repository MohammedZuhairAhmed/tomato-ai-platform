import { BUILT_IN, Catalogue, defaultRateCard, type ModelInfo, type PolicyConfig, type PolicyDefinition } from '@tomato/shared';
import { describe, expect, it } from 'vitest';
import { cacheKey } from '../src/cache/keys.ts';
import type { Services } from '../src/services.ts';
import { choosePolicy, route } from '../src/steps/route.ts';
import { chat, context, team } from './helpers.ts';

const ID = 'policy_01ARZ3NDEKTSV4RRFFQ69G5FAV' as const;
const policy = (definition: Partial<PolicyDefinition>, over: Partial<PolicyConfig> = {}): PolicyConfig => ({
  id: ID, name: 'support', revision: 3, version: 1, deleted: false, ...over,
  definition: { kind: 'ordered', models: ['gpt-6-sol'], others: false, max_usd_per_m: null, max_first_byte_ms: null, ...definition } as PolicyDefinition,
});
const services = (p: PolicyConfig | undefined, over: object = {}): Services =>
  ({
    config: { catalogue: BUILT_IN, card: () => defaultRateCard(90), policy: (id: string) => (p?.id === id ? p : undefined) },
    credentials: { configured: () => true }, adapters: new Map([['openai', {}], ['anthropic', {}]]), shared: { latencyMs: () => undefined }, ...over,
  }) as unknown as Services;
const onPolicy = { routing: { default: ID, routes: {} } };

const plan = (p: PolicyConfig | undefined, t: Parameters<typeof team>[0] = onPolicy, model = 'auto', over: object = {}) => {
  const c = context(chat('x', { model }), { team: team(t) });
  const s = services(p, over);
  route(c, s, choosePolicy(c, s));
  return { ctx: c, route: c.route, models: c.candidates.map((x) => x.model.id), span: c.tracer.spans.at(-1)?.attributes };
};

describe('a team on a custom policy', () => {
  it('keeps the written order, two models of one provider next to each other included', () => {
    const r = plan(policy({ models: ['gpt-6-sol', 'gpt-6-luna', 'claude-haiku-5-5'] }));
    expect(r.models).toEqual(['gpt-6-sol', 'gpt-6-luna', 'claude-haiku-5-5']);
    expect(r.route).toBe('a/support');
    expect(r.span).toMatchObject({ 'tomato.policy': 'support', 'tomato.policy_ref': `${ID}@3` });
  });
  it('others follow, cheapest first', () => {
    expect(plan(policy({ models: ['gpt-6-sol'], others: true })).models).toEqual(['gpt-6-sol', 'claude-haiku-5-5', 'gpt-6-luna', 'claude-sonnet-5-6']);
  });
  it('a team that may not use the first model starts with the second, which then is the first choice', () => {
    const r = plan(policy({ models: ['gpt-6-sol', 'claude-sonnet-5-6'] }), { ...onPolicy, allowed_providers: ['anthropic'] });
    expect(r.ctx.candidates[0]?.model.id).toBe('claude-sonnet-5-6');
  });
  it('a model asked for by name goes first, the rest keeps the order', () => {
    const r = plan(policy({ models: ['gpt-6-sol', 'gpt-6-luna'] }), onPolicy, 'claude-haiku-5-5');
    expect(r.models).toEqual(['claude-haiku-5-5', 'gpt-6-sol', 'gpt-6-luna']);
    expect(r.route).toBe('claude-haiku-5-5/support');
  });
  it('works on a named route, and the name of the policy itself means nothing to a caller', () => {
    const t = { routing: { default: 'cheapest' as const, routes: { chat: ID } } };
    expect(plan(policy({}), t, 'chat')).toMatchObject({ route: 'chat/support', models: ['gpt-6-sol'] });
    expect(plan(policy({}), t, 'support').route).toBe('a/cheapest');
    expect(plan(policy({}), t, ID).route).toBe('a/cheapest');
  });
  it('the wish for speed is dropped when nothing meets it, and the trace says so', () => {
    const r = plan(policy({ max_first_byte_ms: 1 }));
    expect(r.models).toEqual(['gpt-6-sol']);
    expect(r.span).toMatchObject({ 'tomato.policy_speed_ignored': true });
  });
  it.each([['not here yet', undefined], ['another one', policy({}, { id: 'policy_01ARZ3NDEKTSV4RRFFQ69G5FAX' })]])('a policy that is %s: cheapest, and the trace says so', (_, p) => {
    const r = plan(p);
    expect(r.models[0]).toBe('claude-haiku-5-5');
    expect(r.route).toBe('a/cheapest');
    expect(r.span).toMatchObject({ 'tomato.policy_unknown': ID });
  });
  it('without a usable model the answer says why', () => {
    expect(() => plan(policy({ models: ['gpt-6-sol'] }), { ...onPolicy, allowed_providers: ['anthropic'] })).toThrow(/"support" has no model/);
  });
});

it('a model that was asked for by name is still found after the catalogue was replaced in between', () => {
  const added = (): Catalogue => new Catalogue([{ id: 'acme', name: 'Acme', kind: 'openai_compatible', access: 'all', enabled: true }], [{ ...(BUILT_IN.find('gpt-6-luna') as ModelInfo), id: 'acme-small', provider: 'acme' }]);
  const card = defaultRateCard(90);
  card.models['acme-small'] = { provider: 'acme', usd: { input: 1, cached: 1, cacheWrite: 1, output: 1 } };
  const config = { catalogue: added(), card: () => card, policy: () => undefined };
  const s = services(undefined, { config, adapters: new Map(['openai', 'anthropic', 'acme'].map((x) => [x, {}])) });
  const c = context(chat('x', { model: 'acme-small' }), { team: team({}) });
  const choice = choosePolicy(c, s);
  config.catalogue = added();
  route(c, s, choice);
  expect(c.candidates[0]?.model.id).toBe('acme-small');
});

it('a model without a price is never used, by no policy and not by name', () => {
  const card = defaultRateCard(90);
  delete card.models['claude-haiku-5-5'];
  const config = { catalogue: BUILT_IN, card: () => card, policy: () => policy({ models: ['claude-haiku-5-5', 'gpt-6-luna'] }) };
  expect(plan(undefined, {}, 'auto', { config }).models).not.toContain('claude-haiku-5-5');
  expect(plan(undefined, onPolicy, 'auto', { config }).models).toEqual(['gpt-6-luna']);
  expect(() => plan(undefined, {}, 'claude-haiku-5-5', { config })).toThrow(/may not use/);
});

it('an edited policy does not reuse answers that were stored under the old one', () => {
  const key = (revision: number) => {
    const c = context(chat('What is the capital of France, please?'), { team: team(onPolicy) });
    choosePolicy(c, services(policy({}, { revision })));
    return cacheKey(c, '1.1')?.exact;
  };
  expect(key(1)).toBe(key(1));
  expect(key(1)).not.toBe(key(2));
});
