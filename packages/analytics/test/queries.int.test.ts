import { randomUUID } from 'node:crypto';
import type { RequestSummary, Span, TraceEvent } from '@tomato/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { byModel, byPromptVersion, byTeam, type ClickHouseClient, createClickHouse, ensureSchema, getTrace, insertTraceEvents, listTraces, overview, series } from '../src/index.ts';

let ch: ClickHouseClient;
beforeAll(async () => {
  ch = createClickHouse();
  await ensureSchema(ch);
});
afterAll(() => ch.close());

const team = `team_${randomUUID()}`;
const event = (i: number, over: Partial<RequestSummary> = {}): TraceEvent => {
  const trace_id = randomUUID().replaceAll('-', '');
  const span: Span = {
    trace_id, span_id: `s${i}`, parent_span_id: null, name: 'chat', service: 'gateway', team_id: team, start_ms: Date.now(), duration_ms: 10,
    status: 'ok', attributes: { a: 1, b: 'x' }, payload: { input: 'in [PHONE_1]', output: 'out', truncated: false },
  };
  return {
    schema_version: 1, event_id: randomUUID(), spans: [span],
    summary: {
      request_id: randomUUID(), trace_id, ts: new Date().toISOString(), team_id: team, team: 'T', key_prefix: 'tmt_x', route: 'default/cheapest',
      requested_model: 'auto', provider: 'openai', model: 'm', status: 200, error_code: '', stream: false, cache: 'miss', cache_layer: '',
      fallback: false, chaos: false, attempts: 1, tokens_in: 10, tokens_out: 5, tokens_cached: 0, cost_mc: 100, pricing_version: 'v', latency_ms: i * 100,
      ttfb_ms: 5, overhead_ms: 2, prompt_id: 'p', prompt_version: 1, prompt_redirected: false, redactions: { PHONE: 1 }, usage_estimated: false, user: '', ...over,
    },
  };
};

it('aggregates, and a batch delivered twice counts once', async () => {
  const events = [1, 2, 3, 4].map((i) => event(i)).concat(event(5, { status: 503, cache: 'hit', fallback: true, prompt_version: 2 }));
  await insertTraceEvents(ch, events);
  await insertTraceEvents(ch, events);
  const r = { from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000), teamId: team };
  const o = await overview(ch, r);
  expect(o).toMatchObject({ requests: 5, errors: 1, cost_mc: 500, tokens_in: 50, cache_hits: 1, cache_misses: 4, fallbacks: 1 });
  expect(o.p50_ms).toBe(250);
  expect((await byTeam(ch, r))[0]?.team).toBe('T');
  expect(await byModel(ch, r)).toHaveLength(1);
  expect((await byPromptVersion(ch, { ...r, promptId: 'p' })).map((x) => [x.prompt_version, x.requests])).toEqual([[1, 4], [2, 1]]);
  expect((await series(ch, { ...r, bucketS: 60 })).reduce((n, p) => n + p.requests, 0)).toBe(5);
  expect(await listTraces(ch, { ...r, onlyErrors: true })).toHaveLength(1);
  const t = await getTrace(ch, events[0]?.summary?.trace_id ?? '');
  expect(t.requests[0]?.redactions).toEqual({ PHONE: 1 });
  expect(t.spans).toHaveLength(1);
  expect(t.spans[0]).toMatchObject({ span_id: 's1', attributes: { a: 1, b: 'x' }, input: 'in [PHONE_1]' });
});
