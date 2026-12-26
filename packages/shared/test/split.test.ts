import { describe, expect, it } from 'vitest';
import { armOf, defaultRateCard, findModel, type ModelInfo, orderModels, type PolicyDefinition, policyDefinitionSchema, policyModels, type SplitArm } from '../src/index.ts';

const arms = (first: number): [SplitArm, SplitArm] => [{ model: 'gpt-6-luna', percent: first }, { model: 'claude-haiku-5-5', percent: 100 - first }];
const split = (over: object = {}) => ({ kind: 'split', arms: arms(80), others: true, ...over });
const users = Array.from({ length: 20_000 }, (_, i) => `user-${i}`);
const P = 'policy_01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('sides', () => {
  it.each([1, 20, 50, 80, 99])('%i percent is right within one point over 20,000 callers', (percent) => {
    const share = users.filter((u) => armOf(arms(percent), P, u) === 0).length / users.length;
    expect(Math.abs(share * 100 - percent)).toBeLessThan(1);
  });
  it('a caller stays on one side, and another policy splits independently', () => {
    expect(users.map((u) => armOf(arms(50), P, u))).toEqual(users.map((u) => armOf(arms(50), P, u)));
    const both = users.filter((u) => armOf(arms(50), P, u) === 0 && armOf(arms(50), 'policy_other', u) === 0).length / users.length;
    expect(Math.abs(both - 0.25)).toBeLessThan(0.01);
  });
  it('a new share moves callers in one direction only', () => {
    const before = users.map((u) => armOf(arms(80), P, u));
    const after = users.map((u) => armOf(arms(50), P, u));
    const moved = users.map((_, i) => `${before[i]}>${after[i]}`);
    expect(moved.filter((m) => m === '1>0')).toHaveLength(0);
    expect(Math.abs(moved.filter((m) => m === '0>1').length / users.length - 0.3)).toBeLessThan(0.01);
  });
});

it.each([
  [split(), true],
  [split({ arms: [{ model: 'a', percent: 50 }, { model: 'a', percent: 50 }] }), false],
  [split({ arms: [{ model: 'a', percent: 50 }, { model: 'b', percent: 49 }] }), false],
  [split({ arms: [{ model: 'a', percent: 100 }, { model: 'b', percent: 0 }] }), false],
  [split({ arms: [{ model: 'a', percent: 33.5 }, { model: 'b', percent: 66.5 }] }), false],
  [split({ arms: [{ model: 'a', percent: 100 }] }), false],
  [split({ max_usd_per_m: 1 }), false],
])('%j can be saved: %s', (d, ok) => expect(policyDefinitionSchema.safeParse(d).success).toBe(ok));

it('the order starts with the side, then the other side, then the others, cheapest first', () => {
  const models = ['gpt-6-luna', 'claude-haiku-5-5', 'gpt-6-sol', 'claude-sonnet-5-6'].map((id) => findModel(id) as ModelInfo);
  const run = (d: PolicyDefinition, arm?: 0 | 1) => orderModels(d, models, { card: defaultRateCard(90), latencyMs: () => undefined, ...(arm === undefined ? {} : { arm }) }).order.map((o) => o.model.id);
  const d = split() as PolicyDefinition;
  expect(run(d, 0)).toEqual(['gpt-6-luna', 'claude-haiku-5-5', 'claude-sonnet-5-6', 'gpt-6-sol']);
  expect(run(d, 1)).toEqual(['claude-haiku-5-5', 'gpt-6-luna', 'claude-sonnet-5-6', 'gpt-6-sol']);
  // Without a side: in the order of the list.
  expect(run(d)[0]).toBe('gpt-6-luna');
  expect(run({ ...d, others: false } as PolicyDefinition, 1)).toEqual(['claude-haiku-5-5', 'gpt-6-luna']);
  expect(policyModels(d)).toEqual(['gpt-6-luna', 'claude-haiku-5-5']);
});
