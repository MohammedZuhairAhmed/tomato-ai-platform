import { randomUUID } from 'node:crypto';
import { newSpanId, newTraceId, type RequestSummary, type Span, type TraceEvent } from '@tomato/shared';

/** One synthetic gateway request with a realistic set of spans. */
export function traceEvent(teamId: string, team: string, over: Partial<RequestSummary> = {}, at = Date.now()): TraceEvent {
  const trace_id = over.trace_id ?? newTraceId(at);
  const latency = over.latency_ms ?? 640;
  const root = newSpanId();
  const failed = (over.status ?? 200) >= 500;
  const span = (name: string, offset: number, ms: number, more: Partial<Span> = {}): Span => ({
    trace_id, span_id: newSpanId(), parent_span_id: root, name, service: 'gateway', team_id: teamId, start_ms: at + offset, duration_ms: ms, status: 'ok', attributes: {}, ...more,
  });
  return {
    schema_version: 1,
    event_id: randomUUID(),
    summary: {
      request_id: randomUUID(), trace_id, ts: new Date(at).toISOString(), team_id: teamId, team, key_prefix: 'tmt_synth1', route: 'default/cheapest',
      requested_model: 'auto', provider: 'openai', model: 'gpt-6-luna', status: 200, error_code: '', stream: false, cache: 'miss', cache_layer: '',
      fallback: false, chaos: false, attempts: 1, tokens_in: 420, tokens_out: 96, tokens_cached: 0, cost_mc: 8100, pricing_version: 'synthetic', latency_ms: latency,
      ttfb_ms: 210, overhead_ms: 6.4, prompt_id: '', prompt_version: 0, prompt_redirected: false, redactions: { PHONE: 1 }, usage_estimated: false, user: '', ...over,
    },
    spans: [
      {
        ...span('chat.completions', 0, latency, { status: failed ? 'error' : 'ok' }),
        span_id: root,
        parent_span_id: null,
        attributes: { 'gen_ai.request.model': 'auto', 'gen_ai.usage.input_tokens': 420, 'gen_ai.usage.output_tokens': 96, cost_inr: 0.0081 },
        payload: {
          input: JSON.stringify([{ role: 'user', content: 'My number is [PHONE_1]. Where is order ORD-48213?' }]),
          output: 'Your order ORD-48213 was delivered on Monday.',
          truncated: false,
        },
      },
      span('auth', 0, 0.3),
      span('admit', 0.4, 1.1, { attributes: { rpm_left: 58 } }),
      span('guardrails.in', 1.6, 0.8, { attributes: { 'redactions.PHONE': 1 } }),
      span('cache.lookup', 2.5, 3.2, { attributes: { result: 'miss' } }),
      span('route', 5.8, 0.1, { attributes: { policy: 'cheapest', candidates: 'gpt-6-luna,claude-haiku-5-5' } }),
      span('provider.attempt', 6, latency - 8, { status: failed ? 'error' : 'ok', attributes: { provider: 'openai', model: 'gpt-6-luna', outcome: failed ? 'http_503' : 'ok' } }),
      span('finalize', latency - 1, 0.6),
    ],
  };
}
