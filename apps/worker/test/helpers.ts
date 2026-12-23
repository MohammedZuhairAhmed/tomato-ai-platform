import type { schema } from '@tomato/db';
import type { BalanceRow } from '@tomato/db';
import { newTraceId, newUlid, type RequestSummary, type Span, type UsageEvent } from '@tomato/shared';

export type OutboxRow = typeof schema.configOutbox.$inferSelect;

export function usageEvent(teamId: string, tokens: [number, number][] = [[1000, 500]], over: Partial<UsageEvent> = {}): UsageEvent {
  return {
    schema_version: 1,
    kind: 'usage',
    event_id: newUlid(),
    ts: new Date().toISOString(),
    team_id: teamId,
    key_id: null,
    trace_id: newTraceId(),
    status: 'ok',
    attempts: tokens.map(([p, c]) => ({
      provider: 'openai',
      model: 'gpt-6-luna',
      usage: { prompt_tokens: p, completion_tokens: c, total_tokens: p + c, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
      estimated: false,
    })),
    // Deliberately absurd: the ledger must never use the gateway's own number.
    provisional_mc: 999_999_999,
    ...over,
  };
}

export const balance = (over: Partial<BalanceRow> = {}): BalanceRow => ({
  teamId: 't', period: 'daily', periodKey: '2026-12-23', limitMc: 1000, limitTokens: null, topUpMc: 0, carriedMc: 0, carriedTokens: 0,
  spentMc: 0, spentTokens: 0, seq: 1, updatedAt: new Date(0), ...over,
});

export const span = (over: Partial<Span> = {}): Span => ({
  trace_id: newTraceId(), span_id: '00f067aa0ba902b7', parent_span_id: null, name: 'llm.call', service: 'gateway', team_id: 't',
  start_ms: Date.now(), duration_ms: 12, status: 'ok', attributes: {}, payload: null, ...over,
});

export const summary = (teamId: string, over: Partial<RequestSummary> = {}): RequestSummary => ({
  request_id: newUlid(), trace_id: newTraceId(), ts: new Date().toISOString(), team_id: teamId, team: teamId, key_prefix: 'tmt_test', route: 'default',
  requested_model: 'auto', provider: 'openai', model: 'gpt-6-luna', status: 200, error_code: '', stream: false, cache: 'miss', cache_layer: '',
  fallback: false, chaos: false, attempts: 1, tokens_in: 10, tokens_out: 5, tokens_cached: 0, cost_mc: 100, pricing_version: 'test', latency_ms: 100,
  ttfb_ms: 50, overhead_ms: 5, prompt_id: '', prompt_version: 0, prompt_redirected: false, redactions: {}, usage_estimated: false, user: '', ...over,
});
