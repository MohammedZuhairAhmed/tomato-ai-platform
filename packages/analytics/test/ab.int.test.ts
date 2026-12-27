/** The comparison of an A/B test on a small data set whose numbers can be worked out by hand, and tables made by an older version. */
import { randomUUID } from 'node:crypto';
import { createClient } from '@clickhouse/client';
import type { RequestSummary, ShadowResult, TraceEvent } from '@tomato/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type ClickHouseClient, createClickHouse, DDL, ensureSchema, insertTraceEvents, listTraces, overview, shadowOfTrace, shadowOutcomes, shadowPairs, shadowReport, splitReport, splitVersions } from '../src/index.ts';

let ch: ClickHouseClient;
beforeAll(async () => {
  ch = createClickHouse();
  await ensureSchema(ch);
});
afterAll(() => ch.close());

const event = (over: Partial<RequestSummary>): TraceEvent => ({
  schema_version: 1, event_id: randomUUID(), spans: [],
  summary: {
    request_id: randomUUID(), trace_id: randomUUID().replaceAll('-', ''), ts: new Date().toISOString(), team_id: 'team_ab', team: 'T', key_prefix: 'tmt_x', route: 'T/ab', requested_model: 'auto',
    provider: 'openai', model: 'a', status: 200, error_code: '', stream: true, cache: 'miss', cache_layer: '', fallback: false, chaos: false, attempts: 1, tokens_in: 10, tokens_out: 10, tokens_cached: 0,
    cost_mc: 100, pricing_version: 'v', latency_ms: 1000, ttfb_ms: 100, overhead_ms: 2, prompt_id: '', prompt_version: 0, prompt_redirected: false, redactions: {}, usage_estimated: false, user: '', ...over,
  },
});
const range = () => ({ from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000) });

it('counts and averages exactly what belongs to each side', async () => {
  const policy_id = `policy_${randomUUID()}`;
  const of = (over: Partial<RequestSummary>) => event({ policy_id, policy_version: 1, arm: 'a', ...over });
  await insertTraceEvents(ch, [
    // Side a: three measured streams, one answer without streaming, one cache hit, one fallback, one failure.
    of({ ttfb_ms: 100, cost_mc: 100, tokens_out: 10 }), of({ ttfb_ms: 200, cost_mc: 200, tokens_out: 20 }), of({ ttfb_ms: 300, cost_mc: 300, tokens_out: 30 }),
    of({ stream: false, latency_ms: 900, cost_mc: 400, tokens_out: 40 }),
    of({ cache: 'hit', cost_mc: 0, tokens_out: 0, ttfb_ms: 1 }), of({ model: 'b', provider: 'anthropic', fallback: true, cost_mc: 9999 }), of({ model: '', provider: '', status: 503, cost_mc: 0 }),
    // Side b.
    of({ arm: 'b', model: 'b', ttfb_ms: 50, cost_mc: 10, tokens_out: 5 }),
    // None of these belongs to version 1 of this test.
    of({ chaos: true, ttfb_ms: 9999 }), of({ policy_version: 2, ttfb_ms: 9999 }), of({ arm: '' }), event({}),
  ]);
  const [a, b] = await splitReport(ch, { ...range(), policyId: policy_id, version: 1 });
  expect(a).toMatchObject({
    arm: 'a', requests: 7, own: 5, errors: 1, fallbacks: 1, cache_hits: 1, measured: 4, stream_p50_ms: 200, stream_p95_ms: 300, full_p50_ms: 900, full_p95_ms: 900, tokens_out: 25, cost_mc: 250,
  });
  expect(b).toMatchObject({ arm: 'b', requests: 1, own: 1, measured: 1, stream_p50_ms: 50, full_p50_ms: null, cost_mc: 10 });
  expect((await splitVersions(ch, policy_id)).map((v) => [v.version, v.requests, v.arms])).toEqual([[2, 1, ['a']], [1, 8, ['a', 'b']]]);
});

it('a table that an older version made gets the new columns, and its rows stay', async () => {
  const database = `old_${randomUUID().replaceAll('-', '')}`;
  await ch.command({ query: `CREATE DATABASE ${database}` });
  const old = createClient({ url: process.env.CLICKHOUSE_URL ?? '', username: process.env.CLICKHOUSE_USER ?? 'default', password: process.env.CLICKHOUSE_PASSWORD ?? '', database });
  try {
    for (const query of DDL(14)) await old.command({ query: query.replace(/\n\s*policy_id .*DEFAULT '',/, '') });
    const columns = async () => ((await (await old.query({ query: `SELECT name FROM system.columns WHERE database = '${database}' AND table = 'requests'`, format: 'JSONEachRow' })).json()) as { name: string }[]).map((c) => c.name);
    expect(await columns()).not.toContain('arm');
    // An older gateway knows nothing of the fields, and an older worker drops them.
    await insertTraceEvents(old as unknown as ClickHouseClient, [event({ user: 'before' })]);
    await ensureSchema(old as unknown as ClickHouseClient);
    await ensureSchema(old as unknown as ClickHouseClient);
    expect(await columns()).toEqual(expect.arrayContaining(['policy_id', 'policy_version', 'arm']));
    await insertTraceEvents(old as unknown as ClickHouseClient, [event({ user: 'after', policy_id: 'p', policy_version: 1, arm: 'a' })]);
    const rows = await listTraces(old as unknown as ClickHouseClient, range());
    expect(rows.map((r) => [r.user, r.arm]).sort()).toEqual([['after', 'a'], ['before', '']]);
  } finally {
    await old.close();
    await ch.command({ query: `DROP DATABASE ${database}` });
  }
});

it('shadow results have a table of their own: exact numbers, pairs of answers, and nothing in the requests', async () => {
  const test_id = `shadow_${randomUUID()}`;
  const team_id = `team_${randomUUID()}`;
  const copy = (i: number, over: Partial<ShadowResult> = {}): TraceEvent => {
    const trace_id = randomUUID().replaceAll('-', '');
    const span_id = randomUUID().replaceAll('-', '').slice(0, 16);
    return {
      schema_version: 1, event_id: randomUUID(), summary: null,
      // The real answer, stored with the root span as always.
      spans: [{ trace_id, span_id, parent_span_id: null, name: 'gateway.request', service: 'gateway', team_id, start_ms: Date.now(), duration_ms: 1, status: 'ok', attributes: {}, payload: { input: '[{"role":"user","content":"q"}]', output: `real ${i}`, truncated: false } }],
      shadow: {
        ts: new Date().toISOString(), test_id, team_id, trace_id, span_id, stream: false, real_provider: 'openai', real_model: 'a', shadow_provider: 'anthropic', shadow_model: 'b', outcome: 'ok', reason: '',
        real_ms: i * 100, shadow_ms: i * 10, real_tokens_in: 10, real_tokens_out: 20, shadow_tokens_in: 10, shadow_tokens_out: 40, real_cost_mc: 100, shadow_cost_mc: 30, real_json_valid: true, shadow_json_valid: i !== 1,
        same_tools: null, answer: `shadow ${i}`, ...over,
      },
    };
  };
  const events = [copy(1), copy(2), copy(3), copy(4, { outcome: 'skipped', reason: 'gateway busy', answer: '' }), copy(5, { outcome: 'failed', reason: 'timeout', answer: '' })];
  await insertTraceEvents(ch, events);
  await insertTraceEvents(ch, events);
  expect(await shadowReport(ch, test_id)).toEqual([
    expect.objectContaining({ real_model: 'a', copies: 3, real_p50_ms: 200, shadow_p50_ms: 20, shadow_tokens_out: 40, real_cost_mc: 300, shadow_cost_mc: 90, json_asked: 3, real_json_valid: 3, shadow_json_valid: 2, tools_asked: 0 }),
  ]);
  expect((await shadowOutcomes(ch, test_id)).map((o) => [o.outcome, o.reason, o.n]).sort()).toEqual([['failed', 'timeout', 1], ['ok', '', 3], ['skipped', 'gateway busy', 1]]);
  const pairs = await shadowPairs(ch, test_id);
  expect(pairs.map((p) => [p.real, p.shadow]).sort()).toEqual([1, 2, 3].map((i) => [`real ${i}`, `shadow ${i}`]));
  expect((await shadowOfTrace(ch, events[0]?.shadow?.trace_id ?? ''))[0]).toMatchObject({ test_id, shadow_model: 'b', outcome: 'ok' });
  expect((await overview(ch, { ...range(), teamId: team_id })).requests).toBe(0);
});
