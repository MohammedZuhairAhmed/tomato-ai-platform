import type { TraceSpan } from '@tomato/analytics';
import { describe, expect, it } from 'vitest';
import { niceTicks } from '../src/components/ticks.ts';
import { conversations, readable } from '../src/lib/conversation.ts';
import { diffLines } from '../src/lib/diff.ts';
import { tally } from '../src/lib/eval-progress.ts';
import { bestVersion } from '../src/lib/eval-winner.ts';
import { clientIp, sameOrigin, secureCookie } from '../src/lib/origin.ts';
import { fillBuckets, parseRange } from '../src/lib/ranges.ts';
import { faultBody, patchTeamBody, startRunBody } from '../src/lib/schemas.ts';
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

describe('conversations', () => {
  const ask = { role: 'user', content: 'Move ORD-1' };
  const span = (span_id: string, start_ms: number, input: unknown, output: string, o: object = {}) =>
    ({ span_id, start_ms, service: 'gateway', input: input ? JSON.stringify(input) : '', output, attributes: { 'gen_ai.response.model': 'm' }, ...o }) as unknown as Parameters<typeof conversations>[0][number];
  const call = { name: 'get_order', arguments: '{"order_id":"ORD-1"}' };
  const first = span('a', 1, [ask], JSON.stringify({ content: null, tool_calls: [{ id: 't', ...call }] }));

  it('joins the calls of an agent into one, in order, with the name of the tool at its result', () => {
    const second = span('b', 2, [ask, { role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', content: '{"status":"placed"}', tool_call_id: 't' }], 'Done.');
    const [c, ...rest] = conversations([second, first]);
    expect(rest).toEqual([]);
    expect(c?.turns).toEqual([
      { kind: 'text', role: 'user', text: 'Move ORD-1' },
      { kind: 'call', tool: 'get_order', args: '{"order_id":"ORD-1"}' },
      { kind: 'result', tool: 'get_order', text: '{"status":"placed"}' },
      { kind: 'text', role: 'assistant', text: 'Done.' },
    ]);
  });
  it('keeps a request about something else, and the same question asked twice, apart', () => {
    expect(conversations([first, span('j', 2, [{ role: 'user', content: 'Is it good?' }], '{"pass":true}'), span('c', 3, [ask], 'Hi')]).map((c) => c.span_id)).toEqual(['a', 'j', 'c']);
  });
  it('leaves out tool spans of an app and spans without text, and says why there is no answer', () => {
    expect(conversations([span('x', 1, { order_id: 1 }, '{}', { service: 'app' }), span('y', 1, null, '')])).toEqual([]);
    expect(conversations([span('z', 1, [ask], '', { attributes: { 'error.type': 'budget_exceeded' } })])[0]).toMatchObject({ error: 'budget_exceeded', turns: [{ role: 'user' }] });
  });
  it('readable: a plain object as lines, anything else as it is', () => {
    expect(readable('{"a":"x","b":{"c":1}}')).toBe('a: x\nb: {"c":1}');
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
