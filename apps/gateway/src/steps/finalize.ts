import { keys } from '@tomato/redis';
import {
  contentText, mcToCredits, mcToInr, newUlid, type OwnCost, periodKey, rate, scrub, type RequestSummary, type Span, type TeamConfig, type UsageEvent, ZERO_USAGE, addUsage,
} from '@tomato/shared';
import { poolOf } from '../budget.ts';
import type { Attempt, RequestContext } from '../context.ts';
import { metrics } from '../metrics.ts';
import type { Services } from '../services.ts';
import { settings } from '../settings.ts';

const PLATFORM_TEAM = 'team_platform';
const DAY_S = 86_400;

/** Provisional price in millicredits. The ledger computes the final one with the same function. */
export const costMc = (s: Services, attempts: readonly Attempt[], at: number): number =>
  attempts.reduce((sum, a) => sum + (a.usage ? rate(a.usage, a.model, s.config.card(at)) : 0), 0);

export const totalUsage = (attempts: readonly Attempt[]) => attempts.reduce((sum, a) => (a.usage ? addUsage(sum, a.usage) : sum), ZERO_USAGE);

/**
 * Adds the spend to the shared counters. This is awaited before the last byte goes out, so the
 * team's next request already sees it. A slow Redis costs at most the 150 ms command timeout.
 */
export async function settle(s: Services, team: TeamConfig, attempts: readonly Attempt[], at: number): Promise<void> {
  const mc = costMc(s, attempts, at);
  const tokens = totalUsage(attempts).total_tokens;
  if (mc === 0 && tokens === 0) return;
  s.budget.record(team, mc, tokens, at);
  const pool = keys.poolSpend(poolOf(team), periodKey('daily', at));
  await Promise.allSettled([
    s.scripts.spend(keys.spend(team.id, periodKey('daily', at)), keys.spend(team.id, periodKey('monthly', at)), mc, tokens),
    s.redis.pipeline().incrby(pool, mc).expire(pool, 3 * DAY_S).exec(),
  ]);
}

/** Once per request, also when the caller leaves between this and the last byte. */
export async function settleRequest(ctx: RequestContext, s: Services): Promise<void> {
  if (ctx.settled) return;
  ctx.settled = true;
  await settle(s, ctx.payer, ctx.attempts, ctx.startMs);
}

function usageEvent(s: Services, e: Pick<UsageEvent, 'event_id' | 'team_id' | 'key_id' | 'trace_id' | 'status' | 'purpose' | 'own_cost'>, attempts: readonly Attempt[], at: number): UsageEvent | null {
  const billed = attempts.flatMap((a) => (a.usage ? [{ provider: a.provider, model: a.model, usage: a.usage, estimated: a.estimated }] : []));
  if (billed.length === 0) return null;
  return { schema_version: 1, kind: 'usage', ...e, ts: new Date(at).toISOString(), attempts: billed, provisional_mc: costMc(s, attempts, at) };
}

/** Embeddings for the cache and test calls to providers are the platform's own cost, not a team's. */
export function chargePlatform(s: Services, ctx: Pick<RequestContext, 'traceId'>, attempt: Attempt, own_cost: OwnCost): void {
  const team = s.config.team(PLATFORM_TEAM);
  if (!team) return;
  const at = Date.now();
  void settle(s, team, [attempt], at);
  const event = usageEvent(s, { event_id: newUlid(), team_id: team.id, key_id: null, trace_id: ctx.traceId, status: 'ok', own_cost }, [attempt], at);
  if (event) s.events.usage(event);
}

/** After the response: usage event, trace, metrics. Nothing here is awaited by the caller. */
export function finalize(ctx: RequestContext, s: Services, aborted: boolean): void {
  const latency = performance.now() - ctx.startedAt;
  const overhead = Math.max(0, latency - ctx.externalMs);
  const provider = ctx.served?.provider ?? '';
  metrics.requests.inc({ status: String(ctx.status), provider: provider || 'none', cache: ctx.cache });
  metrics.latency.observe(latency);
  metrics.overhead.observe(overhead);
  logRequest(ctx, latency, overhead);
  // Requests without a valid key belong to nobody. They show up in logs and metrics only.
  if (!ctx.team) return;

  const event = usageEvent(s, { event_id: ctx.requestId, team_id: ctx.payer.id, ...(ctx.billTo && { purpose: 'eval' as const }), key_id: ctx.key.key_id, trace_id: ctx.traceId, status: aborted ? 'client_aborted' : ctx.status < 400 ? 'ok' : 'error' }, ctx.attempts, ctx.startMs);
  if (event) s.events.usage(event);

  // The caller's tag and the model's own words can hold personal data that was not in the request.
  const detector = s.config.detector(ctx.team);
  ctx.userTag = scrub(ctx.userTag, detector);
  ctx.redactedOutput = ctx.redactedOutput && scrub(ctx.redactedOutput, detector);
  const summary = summarize(ctx, s, latency, overhead);
  const common = { trace_id: ctx.traceId, service: 'gateway', team_id: ctx.team.id };
  const root: Span = {
    ...common,
    span_id: ctx.rootSpanId, parent_span_id: ctx.parentSpanId, name: 'gateway.request', start_ms: ctx.startMs, duration_ms: latency,
    status: ctx.status >= 400 ? 'error' : 'ok',
    attributes: rootAttributes(ctx, summary, aborted),
    payload: ctx.team.payload_logging ? payload(ctx) : null,
  };
  s.events.trace({ schema_version: 1, event_id: ctx.requestId, summary, spans: [root, ...ctx.tracer.spans.map((sp) => ({ ...sp, ...common }))] }, ctx.team.id);
  // Last, when nobody waits any more.
  s.shadow?.offer(ctx, aborted);
}

/** One line per request. Filter on `level` for failures: a refused request is a warning, a broken one an error. */
function logRequest(ctx: RequestContext, latency: number, overhead: number): void {
  const usage = totalUsage(ctx.attempts);
  const level = ctx.status >= 500 && ctx.errorCode !== 'overloaded' ? 'error' : ctx.status >= 400 && ctx.status !== 499 ? 'warn' : 'info';
  ctx.log[level](
    {
      request_id: ctx.requestId, status: ctx.status, team: ctx.team?.name, key: ctx.key?.key_prefix,
      ...(ctx.errorCode ? { code: ctx.errorCode, reason: ctx.errorMessage } : {}),
      route: ctx.route || undefined, asked_for: ctx.requestedModel || undefined, provider: ctx.served?.provider, model: ctx.served?.id,
      prompt: ctx.prompt ? `${ctx.prompt.id}@${ctx.prompt.version}` : undefined,
      stream: ctx.stream, cache: ctx.cache, fallback: ctx.fallback, attempts: ctx.tries, tokens_in: usage.prompt_tokens, tokens_out: usage.completion_tokens,
      latency_ms: Math.round(latency), ttfb_ms: Math.round(ctx.ttfbMs || latency), overhead_ms: Math.round(overhead * 10) / 10,
    },
    ctx.status === 499 ? 'request ended by the caller' : ctx.status >= 400 ? 'request failed' : 'request',
  );
}

function summarize(ctx: RequestContext, s: Services, latency: number, overhead: number): RequestSummary {
  const usage = totalUsage(ctx.attempts);
  return {
    request_id: ctx.requestId, trace_id: ctx.traceId, ts: new Date(ctx.startMs).toISOString(),
    team_id: ctx.team.id, team: ctx.team.name, key_prefix: ctx.key.key_prefix,
    route: ctx.route, requested_model: ctx.requestedModel, provider: ctx.served?.provider ?? '', model: ctx.served?.id ?? '',
    status: ctx.status, error_code: ctx.errorCode, stream: ctx.stream, cache: ctx.cache, cache_layer: ctx.cacheLayer,
    fallback: ctx.fallback, chaos: ctx.chaos !== null, attempts: ctx.tries,
    tokens_in: usage.prompt_tokens, tokens_out: usage.completion_tokens, tokens_cached: usage.prompt_tokens_details.cached_tokens,
    cost_mc: costMc(s, ctx.attempts, ctx.startMs), pricing_version: s.config.card(ctx.startMs).pricing_version,
    latency_ms: latency, ttfb_ms: ctx.ttfbMs || latency, overhead_ms: overhead,
    prompt_id: ctx.prompt?.id ?? '', prompt_version: ctx.prompt?.version ?? 0, prompt_redirected: ctx.prompt?.redirected ?? false,
    redactions: ctx.redaction?.counts ?? {}, usage_estimated: ctx.attempts.some((a) => a.estimated), user: ctx.userTag,
    ...(ctx.billTo && { payer_id: ctx.billTo.id, payer: ctx.billTo.name }),
    policy_id: ctx.policy?.id ?? '', policy_version: ctx.policy?.version ?? 0, arm: ctx.policy?.arm ?? '',
  };
}

const rootAttributes = (ctx: RequestContext, r: RequestSummary, aborted: boolean): Span['attributes'] => ({
  'gen_ai.operation.name': 'chat',
  'gen_ai.system': r.provider,
  'gen_ai.request.model': r.requested_model,
  'gen_ai.response.model': r.model,
  'gen_ai.usage.input_tokens': r.tokens_in,
  'gen_ai.usage.output_tokens': r.tokens_out,
  'http.response.status_code': r.status,
  'error.type': r.error_code || null,
  'tomato.team': r.team, 'tomato.key_prefix': r.key_prefix, 'tomato.route': r.route, 'tomato.cache': r.cache, 'tomato.cache_layer': r.cache_layer,
  'tomato.fallback': r.fallback, 'tomato.chaos': r.chaos, 'tomato.stream': r.stream, 'tomato.prompt_id': r.prompt_id, 'tomato.prompt_version': r.prompt_version,
  'tomato.redactions': JSON.stringify(r.redactions), 'tomato.cost_inr': mcToInr(r.cost_mc), 'tomato.cost_credits': mcToCredits(r.cost_mc),
  'tomato.pricing_version': r.pricing_version, 'tomato.usage_estimated': r.usage_estimated, 'tomato.repaired': ctx.repaired, 'tomato.schema_valid': ctx.outputValid,
  'tomato.client_aborted': aborted,
  ...(ctx.cacheSkip ? { 'tomato.cache_reason': ctx.cacheSkip } : {}),
  ...(ctx.billTo ? { 'tomato.payer': ctx.billTo.name } : {}),
  ...(ctx.policy ? { 'tomato.policy_id': ctx.policy.id, 'tomato.policy_version': ctx.policy.version } : {}),
  ...(ctx.policy?.arm ? { 'tomato.arm': ctx.policy.arm } : {}),
  'tomato.dropped_params': droppedParams(ctx),
});

/** Settings the caller sent that the model does not accept. They are left out, and that is visible here. */
function droppedParams(ctx: RequestContext): string | null {
  if (!ctx.served) return null;
  const never = ['presence_penalty', 'frequency_penalty', 'logit_bias'];
  const fields = [...never, ...(ctx.served.caps.sampling ? [] : ['temperature', 'top_p'])] as const;
  return fields.filter((f) => ctx.req[f] != null).join(',') || null;
}

/** Always the redacted form: placeholders, never the real values. Long parts are cut at 8 KB each. */
function payload(ctx: RequestContext): Span['payload'] {
  // Without a redaction session the request was refused before cleaning, so nothing is stored.
  if (!ctx.redaction) return null;
  let truncated = false;
  const cut = (t: string): string => {
    if (t.length <= settings.payloadPartBytes) return t;
    truncated = true;
    return `${t.slice(0, settings.payloadPartBytes)}… [truncated]`;
  };
  const input = JSON.stringify(
    ctx.req.messages.map((m) => ({
      role: m.role,
      content: cut(contentText(m.content)),
      ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => ({ name: c.function.name, arguments: cut(c.function.arguments) })) } : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
    })),
  );
  return { input, output: ctx.redactedOutput === null ? null : cut(ctx.redactedOutput), truncated };
}
