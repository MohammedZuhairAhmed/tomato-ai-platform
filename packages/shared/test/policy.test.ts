import { describe, expect, it } from 'vitest';
import { defaultRateCard, findModel, type ModelInfo, orderModels, type PolicyDefinition, policyDefinitionSchema, type RateCard, routingSchema } from '../src/index.ts';

const m = (id: string, qualityRank: number, defaultTtfbMs: number, provider = id.split('-')[0] as string): ModelInfo => ({ ...(findModel('gpt-6-luna') as ModelInfo), id, provider, qualityRank, defaultTtfbMs });
/** `usd` is the blended price, because input and output cost the same here. */
const card = (usd: Record<string, number>): RateCard => ({
  ...defaultRateCard(90), models: Object.fromEntries(Object.entries(usd).map(([id, p]) => [id, { provider: 'x', usd: { input: p, cached: p, cacheWrite: p, output: p } }])),
});
const free = { others: false, max_usd_per_m: null, max_first_byte_ms: null };
const ordered = (models: string[], over: object = {}): PolicyDefinition => ({ kind: 'ordered', models, ...free, ...over });
const scored = (cost: number, speed: number, quality: number, over: object = {}): PolicyDefinition => ({ kind: 'scored', weights: { cost, speed, quality }, models: null, ...free, ...over });

const ALL = [m('a-small', 40, 400), m('a-big', 80, 800), m('b-small', 50, 200), m('b-big', 100, 1000)];
const PRICES = card({ 'a-small': 1, 'a-big': 4, 'b-small': 2, 'b-big': 8 });
const run = (d: PolicyDefinition, o: { models?: ModelInfo[]; card?: RateCard; ms?: Record<string, number> } = {}) =>
  orderModels(d, o.models ?? ALL, { card: o.card ?? PRICES, latencyMs: (x) => o.ms?.[x.id] });
const ids = (...a: Parameters<typeof run>) => run(...a).order.map((x) => x.model.id);

describe('a fixed order', () => {
  it('is kept exactly, also with several models of one provider next to each other', () => {
    expect(ids(ordered(['a-big', 'a-small', 'b-big']))).toEqual(['a-big', 'a-small', 'b-big']);
  });
  it('skips what the team may not use and says so', () => {
    const r = run(ordered(['a-big', 'b-small', 'gone']), { models: ALL.filter((x) => x.provider === 'b') });
    expect(r.order.map((x) => x.model.id)).toEqual(['b-small']);
    expect(r.left_out).toEqual(expect.arrayContaining([{ id: 'a-big', reason: 'not_available' }, { id: 'gone', reason: 'not_available' }, { id: 'b-big', reason: 'not_listed' }]));
  });
  it('others: the rest follows, cheapest first, and is marked', () => {
    const r = run(ordered(['b-big'], { others: true }));
    expect(r.order.map((x) => [x.model.id, x.own])).toEqual([['b-big', true], ['a-small', false], ['b-small', false], ['a-big', false]]);
  });
});

describe('a weighted score', () => {
  it('follows an example worked out by hand', () => {
    // cheapest 1, fastest 200 ms, best rank 100. Weights 50 / 30 / 20.
    //   a-small  1/1 -> 0.5     200/400 -> 0.15    40/100 -> 0.08   = 0.73
    //   a-big    1/4 -> 0.125   200/800 -> 0.075   80/100 -> 0.16   = 0.36
    //   b-small  1/2 -> 0.25    200/200 -> 0.3     50/100 -> 0.1    = 0.65
    //   b-big    1/8 -> 0.0625  200/1000 -> 0.06   100/100 -> 0.2   = 0.3225
    expect(run(scored(50, 30, 20)).order.map((x) => [x.model.id, x.score])).toEqual([['a-small', 0.73], ['b-small', 0.65], ['a-big', 0.36], ['b-big', 0.3225]]);
  });
  it('compares only with the models that are left after the limits', () => {
    // Without b-small, 400 ms is the fastest.
    expect(run(scored(0, 100, 0, { models: ['a-small', 'a-big'] })).order.map((x) => x.score)).toEqual([1, 0.5]);
  });
  it('uses measured times once there are some', () => {
    expect(ids(scored(0, 100, 0), { ms: { 'b-big': 50 } })[0]).toBe('b-big');
    expect(run(scored(0, 100, 0), { ms: { 'b-big': 50 } }).order.map((x) => x.measured)).toEqual([true, false, false, false]);
  });
  it('a tie goes to the higher rank, then to the name, in whatever order the models come', () => {
    const same = card({ x: 3, y: 3, z: 3 });
    const models = [m('z', 50, 100), m('y', 50, 100), m('x', 70, 100)];
    expect(ids(scored(100, 0, 0), { models, card: same })).toEqual(['x', 'y', 'z']);
    expect(ids(scored(100, 0, 0), { models: models.toReversed(), card: same })).toEqual(['x', 'y', 'z']);
  });
  it('a price of zero gives the full points and no broken numbers', () => {
    const r = run(scored(100, 0, 0), { card: card({ 'a-small': 0, 'a-big': 4, 'b-small': 0, 'b-big': 8 }) }).order;
    expect(r.map((x) => [x.model.id, x.score])).toEqual([['b-small', 1], ['a-small', 1], ['b-big', 0], ['a-big', 0]]);
  });
});

describe('limits', () => {
  it('the price limit is hard, for the others too', () => {
    expect(ids(ordered(['b-big', 'b-small'], { others: true, max_usd_per_m: 2 }))).toEqual(['b-small', 'a-small']);
    expect(run(ordered(['b-big'], { max_usd_per_m: 2 })).order).toEqual([]);
  });
  it('the speed limit is a wish: a slow model comes later, or not at all without others', () => {
    expect(ids(ordered(['a-big', 'b-small'], { max_first_byte_ms: 300, others: true }))).toEqual(['b-small', 'a-small', 'a-big', 'b-big']);
    const r = run(ordered(['a-big', 'b-small'], { max_first_byte_ms: 300 }));
    expect(r.order.map((x) => x.model.id)).toEqual(['b-small']);
    expect(r.left_out).toContainEqual({ id: 'a-big', reason: 'too_slow' });
    expect(r.speed_ignored).toBe(false);
  });
  it('and is ignored when nothing meets it', () => {
    const r = run(ordered(['a-big', 'b-big'], { max_first_byte_ms: 10 }));
    expect(r.order.map((x) => x.model.id)).toEqual(['a-big', 'b-big']);
    expect(r.speed_ignored).toBe(true);
  });
  it('a model without a price is never used', () => {
    const r = run(ordered(['a-big', 'b-big'], { others: true }), { card: card({ 'b-big': 8 }) });
    expect(r.order.map((x) => x.model.id)).toEqual(['b-big']);
    expect(r.left_out).toContainEqual({ id: 'a-big', reason: 'no_price' });
  });
});

describe('what can be saved', () => {
  it.each([
    [ordered([]), false], [ordered(['a', 'a']), false], [ordered(Array.from({ length: 11 }, (_, i) => `m${i}`)), false], [ordered(['a']), true],
    [scored(50, 30, 21), false], [scored(33.3, 33.3, 33.4), false], [scored(120, -20, 0), false], [scored(100, 0, 0), true],
    [ordered(['a'], { max_usd_per_m: 0 }), false], [{ ...ordered(['a']), surprise: 1 }, false],
  ])('%j: %s', (d, ok) => expect(policyDefinitionSchema.safeParse(d).success).toBe(ok));
  it('a team can point to a standard policy or to the id of a custom one, and to nothing else', () => {
    const id = 'policy_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    expect(routingSchema.parse({ default: id, routes: { chat: 'fastest', slow: id } })).toEqual({ default: id, routes: { chat: 'fastest', slow: id } });
    for (const bad of ['policy_', 'policy_x y', 'my-policy', '']) expect(routingSchema.safeParse({ default: bad }).success, bad).toBe(false);
  });
});
