import type { TraceSpan } from '@tomato/analytics';
import { placeholderNote } from '@tomato/shared';
import { describe, expect, it } from 'vitest';
import { niceTicks } from '../src/components/ticks.ts';
import { abTests } from '../src/lib/ab-tests.ts';
import { readable, turnsOf, withCopies, withTools } from '../src/lib/conversation.ts';
import { diffLines } from '../src/lib/diff.ts';
import { tally } from '../src/lib/eval-progress.ts';
import { bestVersion } from '../src/lib/eval-winner.ts';
import { clientIp, sameOrigin, secureCookie } from '../src/lib/origin.ts';
import { fillBuckets, parseRange } from '../src/lib/ranges.ts';
import { faultBody, patchTeamBody, startRunBody, startShadowBody } from '../src/lib/schemas.ts';
import { balance } from '../src/lib/weights.ts';
import { isPublicTrace, orderSpans } from '../src/lib/span-tree.ts';

describe('origin', () => {
  const h = (o: Record<string, string>) => new Headers(o);
  it('accepts the same host, behind a proxy too, and a caller without Origin', () => {
    expect(sameOrigin(h({ host: 'a.test', origin: 'https://a.test' }))).toBe(true);
    expect(sameOrigin(h({ host: 'admin:3000', 'x-forwarded-host': 'a.test', origin: 'https://a.test' }))).toBe(true);
    expect(sameOrigin(h({ host: 'a.test' }))).toBe(true);
  });
  it('refuses another host, another port and a null origin', () => {
    expect(sameOrigin(h({ host: 'a.test', origin: 'https://evil.test' }))).toBe(false);
    expect(sameOrigin(h({ host: 'a.test:3000', origin: 'http://a.test:4000' }))).toBe(false);
    expect(sameOrigin(h({ host: 'a.test', origin: 'null' }))).toBe(false);
  });
  it('trusts only the address that our own proxy added', () => {
    expect(clientIp(h({ 'x-forwarded-for': '1.1.1.1, 9.9.9.9' }))).toBe('9.9.9.9');
  });
  it('marks the cookie Secure when the browser came over https', () => {
    expect(secureCookie(h({ host: 'a.test', 'x-forwarded-proto': 'https' }))).toBe(true);
    expect(secureCookie(h({ host: 'localhost:3000' }))).toBe(false);
  });
});

describe('diffLines', () => {
  it('keeps common lines and marks the changed ones', () => {
    expect(diffLines('a\nb\nc', 'a\nx\nc\nd').map((l) => `${l.kind}:${l.text}`)).toEqual(['same:a', 'remove:b', 'add:x', 'same:c', 'add:d']);
  });
  it('rebuilds both sides', () => {
    const [a, b] = ['one\ntwo\nthree\n\nfour', 'zero\ntwo\n\nfour\nfive'];
    const d = diffLines(a as string, b as string);
    expect(d.filter((l) => l.kind !== 'add').map((l) => l.text).join('\n')).toBe(a);
    expect(d.filter((l) => l.kind !== 'remove').map((l) => l.text).join('\n')).toBe(b);
  });
});

describe('ranges', () => {
  it('yesterday is a full day in India', () => {
    const r = parseRange('yesterday', Date.parse('2026-12-23T19:00:00Z')); // 00:30 on the 24th in India
    expect([r.from.toISOString(), r.to.toISOString()]).toEqual(['2026-12-22T18:30:00.000Z', '2026-12-23T18:30:00.000Z']);
  });
  it('falls back for an unknown value, also for names every object has', () => {
    expect(parseRange('constructor').key).toBe('1h');
  });
  it('fills empty buckets and keeps the real ones', () => {
    const r = parseRange('15m', 1_800_000_010_000);
    const real = 1_799_999_130_000;
    const out = fillBuckets([{ t: real, n: 5 }], r, { n: 0 });
    expect(out.length).toBeGreaterThanOrEqual(30);
    expect(out.reduce((s, p) => s + p.n, 0)).toBe(5);
    expect(new Set(out.map((p) => p.t)).size).toBe(out.length);
  });
});

describe('trace tree', () => {
  const span = (span_id: string, parent_span_id: string, start_ms = 0) => ({ span_id, parent_span_id, start_ms, team_id: 'team_refund_agent' }) as TraceSpan;
  it('puts children under parents, keeps orphans, and survives a circle', () => {
    const out = orderSpans([span('root', 'outside'), span('b', 'root'), span('c', 'b'), span('d', 'root'), span('x', 'y'), span('y', 'x')]);
    expect(out.map((s) => `${s.span_id}${s.depth}`)).toEqual(['root0', 'b1', 'c2', 'd1', 'x0', 'y0']);
  });
  it('is public only when every row belongs to the refund agent', () => {
    const ours = { team_id: 'team_refund_agent' };
    const other = { team_id: 'team_search' };
    expect(isPublicTrace({ requests: [ours], spans: [ours] })).toBe(true);
    expect(isPublicTrace({ requests: [ours], spans: [ours, other] })).toBe(false);
    expect(isPublicTrace({ requests: [other], spans: [ours] })).toBe(false);
    expect(isPublicTrace({ requests: [], spans: [] })).toBe(false);
  });
});

describe('tools in the span tree', () => {
  const ask = { role: 'user', content: 'Move ORD-1' };
  const args = '{"order_id":"ORD-1"}';
  const span = (span_id: string, start_ms: number, input: unknown, output: string, o: object = {}) =>
    ({ span_id, parent_span_id: 'root', start_ms, duration_ms: 100, name: 'gateway.request', service: 'gateway', status: 'ok', input: input ? JSON.stringify(input) : '', output, attributes: {}, ...o }) as unknown as Parameters<typeof turnsOf>[0];
  const asks = (...names: string[]) => names.map((name) => ({ name, arguments: args }));
  const first = span('a', 1000, [ask], JSON.stringify({ content: null, tool_calls: asks('get_order') }));
  const second = span('b', 1500, [ask, { role: 'assistant', content: '', tool_calls: asks('get_order') }, { role: 'tool', content: '{"status":"placed"}', tool_call_id: 't' }], 'Done.');

  it('stands between the two requests, with what went in and what came back', () => {
    const tree = withTools([first, second]);
    expect(tree.map((s) => s.name)).toEqual(['gateway.request', 'get_order', 'gateway.request']);
    expect(tree[1]).toMatchObject({ tool: true, pending: false, parent_span_id: 'root', start_ms: 1100, duration_ms: 400, input: args, output: '{"status":"placed"}' });
  });
  it('is under the request, without a time, when no result came back', () => {
    expect(withTools([first])[1]).toMatchObject({ name: 'get_order', parent_span_id: 'a', start_ms: 1100, duration_ms: 0, pending: true, output: '' });
    // A judge that is asked afterwards is no answer to it.
    expect(withTools([first, span('j', 1500, [{ role: 'user', content: 'Good?' }], 'yes')])[1]).toMatchObject({ pending: true });
  });
  it('is not added when the app has sent its own span', () => {
    const own = span('t', 1102, null, '{}', { name: 'get_order', service: 'shop' });
    const tree = withTools([first, own, second]);
    expect(tree.map((s) => [s.span_id, s.tool])).toEqual([['a', undefined], ['t', true], ['b', undefined]]);
  });
  it('keeps two calls of one answer apart, each with its own result', () => {
    const both = asks('get_order', 'get_menu');
    const a = span('a', 1000, [ask], JSON.stringify({ content: null, tool_calls: both }));
    const b = span('b', 1500, [ask, { role: 'assistant', content: null, tool_calls: both }, { role: 'tool', content: 'one' }, { role: 'tool', content: 'two' }], 'Done.');
    expect(withTools([a, b]).filter((s) => s.tool).map((s) => [s.name, s.output])).toEqual([['get_order', 'one'], ['get_menu', 'two']]);
  });
  it('is found also when the gateway began to hide details in between', () => {
    const note = { role: 'system', content: placeholderNote(['[PHONE_1]']) };
    const b = span('b', 1500, [note, ask, { role: 'assistant', content: '', tool_calls: asks('get_order') }, { role: 'tool', content: '{"phone":"[PHONE_1]"}' }], 'Done.');
    expect(withTools([first, b])[1]).toMatchObject({ name: 'get_order', pending: false, output: '{"phone":"[PHONE_1]"}' });
  });
  it('a shadow copy stands after its request, beside it and not in it', () => {
    const copy = { test_id: 'shadow_1', span_id: 'a', shadow_provider: 'openai', shadow_model: 'm', outcome: 'ok', reason: '', shadow_ms: 300, shadow_cost_mc: 1000, shadow_tokens_in: 5, shadow_tokens_out: 7, start_ms: 1101, answer: 'Hi' };
    const tree = withCopies([first, span('late', 5000, [ask], 'x')], [copy]);
    expect(tree.map((s) => s.name)).toEqual(['gateway.request', 'shadow copy', 'gateway.request']);
    expect(tree[1]).toMatchObject({ parent_span_id: 'root', start_ms: 1101, duration_ms: 300, status: 'ok', output: 'Hi', copy: { href: '/policies/shadow/shadow_1' } });
    expect(withCopies([first], [{ ...copy, outcome: 'failed', reason: 'timeout', answer: '' }])[1]).toMatchObject({ status: 'error', pending: true, attributes: { Failed: 'timeout' } });
  });
  it('turnsOf: the messages in order, with the name of the tool at its result', () => {
    expect(turnsOf(second)).toEqual([
      { kind: 'text', role: 'user', text: 'Move ORD-1' },
      { kind: 'call', tool: 'get_order', args },
      { kind: 'result', tool: 'get_order', text: '{"status":"placed"}' },
      { kind: 'text', role: 'assistant', text: 'Done.' },
    ]);
    expect(turnsOf(span('x', 1, { a: 1 }, '{}', { service: 'shop' }))).toBeNull();
  });
  it('readable: a plain object as lines, anything else as it is', () => {
    expect(readable('{"a":"x","b":{"c":1}}')).toBe('a: x\nb: {"c":1}');
    expect(readable(JSON.stringify('{"a":"x"}'))).toBe('a: x');
    expect([readable('plain'), readable('[1]'), readable('{}'), readable('5')]).toEqual(['plain', '[1]', 'nothing', '5']);
  });
});

it('bestVersion: a failed critical case loses to a slightly less accurate version', () => {
  const row = (version: number, passed: number, critical_passed: number) => ({
    version, model: 'm', passed, total: 20, accuracy: passed / 20, critical_passed, critical_total: 4, p50_ms: 1, p95_ms: 1, mean_cost_mc: 1, errors: 0,
  });
  expect(bestVersion([row(1, 19, 3), row(2, 18, 4)])).toBe(2);
  expect(bestVersion([])).toBeNull();
});

it('tally: totals are fixed from the start, and an error is an answer that did not pass', () => {
  const cases = [{ id: 'a', critical: true }, { id: 'b', critical: false }, { id: 'c', critical: false }];
  expect(tally([], cases, 2)).toEqual({ answered: 0, total: 6, passed: 0, errors: 0, must: { answered: 0, total: 2, passed: 0 }, meanCostMc: null });
  const answers = [
    { case_id: 'a', passed: false, error: null, cost_mc: 10 },
    { case_id: 'b', passed: true, error: null, cost_mc: 20 },
    { case_id: 'b', passed: false, error: 'timeout', cost_mc: 0 },
  ];
  expect(tally(answers, cases, 2)).toEqual({ answered: 3, total: 6, passed: 1, errors: 1, must: { answered: 1, total: 2, passed: 0 }, meanCostMc: 15 });
});

describe('abTests', () => {
  const split = (a: string, b: string, percent = 50) => ({ kind: 'split', arms: [{ model: a, percent }, { model: b, percent: 100 - percent }], others: false });
  const order = (...models: string[]) => ({ kind: 'ordered', models, others: false, max_usd_per_m: null, max_first_byte_ms: null });
  const change = (action: string, before: unknown, after: unknown) => ({ action: `policy.${action}`, before: before && { definition: before }, after: { definition: after } });

  it('counts tests and not versions, and each keeps its own winner', () => {
    const [ab, a, cd, d, ef] = [split('a', 'b'), order('a', 'b'), split('c', 'd'), order('d', 'c'), split('e', 'f', 90)];
    const tests = abTests([change('create', null, ab), change('end_test', ab, a), change('update', a, cd), change('end_test', cd, d), change('update', d, ef)], 5);
    expect(tests.map((t) => [t.n, t.version, t.state, t.winner])).toEqual([[1, 1, 'ended', 'a'], [2, 3, 'ended', 'd'], [3, 5, 'running', null]]);
    expect(tests[2]?.arms).toEqual([{ model: 'e', percent: 90 }, { model: 'f', percent: 10 }]);
  });
  it('another share is another test without a winner, and a new name is none', () => {
    const [first, second] = [split('a', 'b'), split('a', 'b', 80)];
    const rename = { action: 'policy.update', before: { name: 'x' }, after: { name: 'y' } };
    const same = change('update', first, first);
    expect(abTests([change('create', null, first), rename, same, change('update', first, second)], 2).map((t) => [t.n, t.version, t.state])).toEqual([[1, 1, 'replaced'], [2, 2, 'running']]);
  });
  it('a policy without a test has none', () => expect(abTests([change('create', null, order('a'))], 1)).toEqual([]));
});

it('balance: the other two weights share the rest in their old proportion', () => {
  const base = { cost: 50, speed: 30, quality: 20 };
  expect(balance(base, 'cost', 100)).toEqual({ cost: 100, speed: 0, quality: 0 });
  expect(balance(base, 'cost', 0)).toEqual({ cost: 0, speed: 60, quality: 40 });
  expect(balance(base, 'speed', 30)).toEqual(base);
  // Both are 0, so nothing says how to share.
  expect(balance({ cost: 100, speed: 0, quality: 0 }, 'cost', 50)).toEqual({ cost: 50, speed: 25, quality: 25 });
  for (const v of [-5, 1, 33, 67, 999, Number.NaN]) {
    const w = balance({ cost: 1, speed: 1, quality: 98 }, 'quality', v);
    expect(w.cost + w.speed + w.quality).toBe(100);
    expect(Math.min(w.cost, w.speed, w.quality)).toBeGreaterThanOrEqual(0);
  }
});

it('niceTicks covers the maximum with round steps', () => {
  expect(niceTicks(0, true)).toEqual([0, 1]);
  expect(niceTicks(3, true)).toEqual([0, 1, 2, 3]);
  for (const max of [0.0007, 7, 93, 1234, 5e7]) {
    const t = niceTicks(max, false);
    expect(t.at(-1)).toBeGreaterThanOrEqual(max);
    expect(t.length).toBeLessThanOrEqual(6);
  }
});

describe('request bodies', () => {
  it('a shadow test runs for quarter hours, from 15 minutes to a week', () => {
    const ok = (hours: number) => startShadowBody.safeParse({ team_id: 't', model: 'm', percent: 5, daily_limit_inr: 5, hours, confirm: true }).success;
    expect([0.25, 0.5, 1.75, 24, 168].map(ok)).toEqual([true, true, true, true, true]);
    expect([0, 0.1, 0.3, 168.25, -1].map(ok)).toEqual([false, false, false, false, false]);
  });
  const ok = (b: unknown) => patchTeamBody.safeParse(b).success;
  it('refuses an empty patch and unknown fields', () => {
    expect(ok({})).toBe(false);
    expect(ok({ reason: 'x' })).toBe(false);
    expect(ok({ created_via_eval_hook: true })).toBe(false);
  });
  it('refuses a route that a model name would hide', () => {
    expect(ok({ routing: { default: 'cheapest', routes: { triage: 'fastest' } } })).toBe(true);
    expect(ok({ routing: { default: 'cheapest', routes: { 'gpt-6-luna': 'fastest' } } })).toBe(false);
    expect(ok({ routing: { default: 'cheapest', routes: { fastest: 'cheapest' } } })).toBe(false);
  });
  it('refuses a broken output schema', () => {
    expect(ok({ output_schema: { type: 'object', properties: { a: { type: 'string' } } } })).toBe(true);
    expect(ok({ output_schema: { type: 'nonsense' } })).toBe(false);
  });
  it('bounds faults and eval runs', () => {
    expect(faultBody.safeParse({ provider: 'openai', seconds: 301 }).success).toBe(false);
    expect(faultBody.safeParse({ provider: 'nobody', seconds: 10 }).success).toBe(false);
    const run = { dataset_id: 'd', prompt_id: 'p', versions: [1, 2], models: ['gpt-6-luna'] };
    expect(startRunBody.safeParse(run).success).toBe(true);
    expect(startRunBody.safeParse({ ...run, versions: [1, 1] }).success).toBe(false);
    expect(startRunBody.safeParse({ ...run, models: ['made-up'] }).success).toBe(false);
  });
});
