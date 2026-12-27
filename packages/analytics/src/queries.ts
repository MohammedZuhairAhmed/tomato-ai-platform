/** Every dashboard and MCP question asked of ClickHouse. Costs are in millicredits (1e-6 rupees). */
import type { ClickHouseClient } from '@clickhouse/client';

export interface Range {
  from: Date;
  to: Date;
  teamId?: string | undefined;
}

type Params = Record<string, unknown>;
async function rows<T>(ch: ClickHouseClient, query: string, query_params: Params = {}): Promise<T[]> {
  const r = await ch.query({ query, query_params, format: 'JSONEachRow' });
  return r.json<T>();
}

const params = (r: Range): Params => ({ from: r.from.getTime(), to: r.to.getTime(), team: r.teamId ?? '' });
/** Who paid. Only evals are paid by another team than the caller. */
const PAYER = "if(payer_id = '', team_id, payer_id)";
const WHERE = `ts >= fromUnixTimestamp64Milli({from:Int64}) AND ts < fromUnixTimestamp64Milli({to:Int64})
  AND ({team:String} = '' OR team_id = {team:String} OR payer_id = {team:String})`;
/** For one team, its own requests give the counts and times, and what it paid gives the money. So evals never change its p95. */
const CALLED = "({team:String} = '' OR team_id = {team:String})";
const PAID = `({team:String} = '' OR ${PAYER} = {team:String})`;
/** Errors are failures of the platform or its providers. A caller's own 4xx is not one. */
const IS_ERROR = 'status >= 500';
const METRICS = `
  countIf(${CALLED}) AS requests,
  countIf(${IS_ERROR} AND ${CALLED}) AS errors,
  countIf(status = 429 AND ${CALLED}) AS limited,
  quantileIf(0.5)(latency_ms, status < 400 AND ${CALLED}) AS p50_ms,
  quantileIf(0.95)(latency_ms, status < 400 AND ${CALLED}) AS p95_ms,
  quantileIf(0.5)(overhead_ms, status < 400 AND cache != 'hit' AND ${CALLED}) AS overhead_p50_ms,
  quantileIf(0.95)(overhead_ms, status < 400 AND cache != 'hit' AND ${CALLED}) AS overhead_p95_ms,
  sumIf(requests.cost_mc, ${PAID}) AS cost_mc,
  sumIf(requests.cost_mc, payer_id != '' AND ${PAID}) AS eval_cost_mc,
  sumIf(tokens_in, ${CALLED}) AS tokens_in,
  sumIf(tokens_out, ${CALLED}) AS tokens_out,
  countIf(cache = 'hit' AND ${CALLED}) AS cache_hits,
  countIf(cache = 'miss' AND ${CALLED}) AS cache_misses,
  countIf(fallback AND ${CALLED}) AS fallbacks`;

export interface Metrics {
  requests: number;
  errors: number;
  limited: number;
  p50_ms: number | null;
  p95_ms: number | null;
  /** The gateway's own time, without the provider. Cache hits are left out, because they are faster still. */
  overhead_p50_ms: number | null;
  overhead_p95_ms: number | null;
  /** What was paid. For a team this includes its evals. */
  cost_mc: number;
  /** The part of it that was for evals. */
  eval_cost_mc: number;
  tokens_in: number;
  tokens_out: number;
  cache_hits: number;
  cache_misses: number;
  fallbacks: number;
}

export async function overview(ch: ClickHouseClient, r: Range): Promise<Metrics> {
  const [m] = await rows<Metrics>(ch, `SELECT ${METRICS} FROM requests FINAL WHERE ${WHERE}`, params(r));
  return m as Metrics;
}

/**
 * Counts and times by the team that called, money by the team that paid. A team that only paid for evals has a
 * row without requests.
 */
export async function byTeam(ch: ClickHouseClient, r: Range): Promise<(Metrics & { team_id: string; team: string })[]> {
  const [callers, payers] = await Promise.all([
    rows<Metrics & { team_id: string; team: string }>(ch, `SELECT team_id, any(team) AS team, ${METRICS} FROM requests FINAL WHERE ${WHERE} AND ${CALLED} GROUP BY team_id ORDER BY requests DESC LIMIT 100`, params(r)),
    rows<{ id: string; name: string; paid_mc: number; eval_mc: number }>(
      ch,
      `SELECT ${PAYER} AS id, any(if(payer_id = '', team, payer)) AS name, sum(cost_mc) AS paid_mc, sumIf(cost_mc, payer_id != '') AS eval_mc
       FROM requests FINAL WHERE ${WHERE} AND ${PAID} GROUP BY id ORDER BY paid_mc DESC LIMIT 100`,
      params(r),
    ),
  ]);
  const paid = new Map(payers.map((p) => [p.id, p]));
  const own = callers.map((t) => ({ ...t, cost_mc: paid.get(t.team_id)?.paid_mc ?? 0, eval_cost_mc: paid.get(t.team_id)?.eval_mc ?? 0 }));
  const only = payers
    .filter((p) => !callers.some((t) => t.team_id === p.id))
    .map((p) => ({ ...NOTHING, team_id: p.id, team: p.name, cost_mc: p.paid_mc, eval_cost_mc: p.eval_mc }));
  return [...own, ...only].sort((a, b) => Number(b.cost_mc) - Number(a.cost_mc) || b.requests - a.requests);
}
const NOTHING: Metrics = {
  requests: 0, errors: 0, limited: 0, p50_ms: null, p95_ms: null, overhead_p50_ms: null, overhead_p95_ms: null, cost_mc: 0, eval_cost_mc: 0, tokens_in: 0, tokens_out: 0,
  cache_hits: 0, cache_misses: 0, fallbacks: 0,
};

export const byModel = (ch: ClickHouseClient, r: Range): Promise<(Metrics & { provider: string; model: string })[]> =>
  rows(ch, `SELECT provider, model, ${METRICS} FROM requests FINAL WHERE ${WHERE} AND provider != '' GROUP BY provider, model ORDER BY requests DESC`, params(r));

export const byPromptVersion = (
  ch: ClickHouseClient,
  r: Range & { promptId?: string },
): Promise<(Metrics & { prompt_id: string; prompt_version: number })[]> =>
  rows(
    ch,
    `SELECT prompt_id, prompt_version, ${METRICS} FROM requests FINAL
     WHERE ${WHERE} AND prompt_id != '' AND ({prompt:String} = '' OR prompt_id = {prompt:String})
     GROUP BY prompt_id, prompt_version ORDER BY prompt_id, prompt_version`,
    { ...params(r), prompt: r.promptId ?? '' },
  );

/** Points for the charts. `bucketS` is the width of one point in seconds. */
export const series = (ch: ClickHouseClient, r: Range & { bucketS: number }): Promise<(Metrics & { t: number })[]> =>
  rows(
    ch,
    `SELECT toUnixTimestamp(toStartOfInterval(ts, toIntervalSecond({bucket:UInt32}))) * 1000 AS t, ${METRICS}
     FROM requests FINAL WHERE ${WHERE} GROUP BY t ORDER BY t`,
    { ...params(r), bucket: r.bucketS },
  );

export interface TraceRow {
  request_id: string;
  trace_id: string;
  ts: string;
  team: string;
  team_id: string;
  route: string;
  requested_model: string;
  provider: string;
  model: string;
  status: number;
  error_code: string;
  stream: boolean;
  cache: string;
  cache_layer: string;
  fallback: boolean;
  chaos: boolean;
  attempts: number;
  tokens_in: number;
  tokens_out: number;
  tokens_cached: number;
  cost_mc: number;
  pricing_version: string;
  latency_ms: number;
  ttfb_ms: number;
  overhead_ms: number;
  prompt_id: string;
  prompt_version: number;
  prompt_redirected: boolean;
  redactions: Record<string, number>;
  usage_estimated: boolean;
  key_prefix: string;
  user: string;
  /** Missing in rows that a worker has not upgraded yet. */
  policy_id?: string;
  policy_version?: number;
  arm?: string;
}

export const listTraces = (
  ch: ClickHouseClient,
  r: Range & { onlyErrors?: boolean; onlyFallback?: boolean; provider?: string; limit?: number; offset?: number },
): Promise<TraceRow[]> =>
  rows(
    ch,
    `SELECT * FROM requests FINAL WHERE ${WHERE}
       AND ({provider:String} = '' OR provider = {provider:String})
       ${r.onlyErrors ? 'AND status >= 400' : ''} ${r.onlyFallback ? 'AND fallback' : ''}
     ORDER BY ts DESC LIMIT {limit:UInt32} OFFSET {offset:UInt32}`,
    { ...params(r), provider: r.provider ?? '', limit: Math.min(r.limit ?? 50, 500), offset: r.offset ?? 0 },
  );

// ---------- A/B tests ----------

/** One side of a test. Speed, tokens and cost count only what the side's own model answered without the cache. */
export interface SplitSide {
  arm: string;
  requests: number;
  /** Answered by the side's own model, cache hits included. */
  own: number;
  errors: number;
  fallbacks: number;
  cache_hits: number;
  /** The requests that the numbers below are made of. */
  measured: number;
  stream_p50_ms: number | null;
  stream_p95_ms: number | null;
  full_p50_ms: number | null;
  full_p95_ms: number | null;
  tokens_out: number | null;
  cost_mc: number | null;
}
const OF_TEST = `policy_id = {policy:String} AND arm != '' AND NOT chaos`;
const OWN = 'model = arm AND status < 400';
const MEASURED = `${OWN} AND cache != 'hit'`;

export const splitReport = (ch: ClickHouseClient, r: Range & { policyId: string; version: number }): Promise<SplitSide[]> =>
  rows(
    ch,
    `SELECT arm, count() AS requests, countIf(${OWN}) AS own, countIf(${IS_ERROR}) AS errors, countIf(fallback) AS fallbacks, countIf(cache = 'hit') AS cache_hits,
       countIf(${MEASURED}) AS measured,
       quantileExactIf(0.5)(ttfb_ms, stream AND ${MEASURED}) AS stream_p50_ms, quantileExactIf(0.95)(ttfb_ms, stream AND ${MEASURED}) AS stream_p95_ms,
       quantileExactIf(0.5)(latency_ms, NOT stream AND ${MEASURED}) AS full_p50_ms, quantileExactIf(0.95)(latency_ms, NOT stream AND ${MEASURED}) AS full_p95_ms,
       avgIf(tokens_out, ${MEASURED}) AS tokens_out, avgIf(cost_mc, ${MEASURED}) AS cost_mc
     FROM requests FINAL WHERE ${WHERE} AND ${OF_TEST} AND policy_version = {version:UInt32} GROUP BY arm ORDER BY arm`,
    { ...params(r), policy: r.policyId, version: r.version },
  );

/** Every version of a policy that had a test, newest first. */
export const splitVersions = (ch: ClickHouseClient, policyId: string): Promise<{ version: number; arms: string[]; requests: number; first: string; last: string }[]> =>
  rows(ch, `SELECT policy_version AS version, arraySort(groupUniqArray(arm)) AS arms, count() AS requests, toString(min(ts)) AS first, toString(max(ts)) AS last FROM requests FINAL WHERE ${OF_TEST} GROUP BY version ORDER BY version DESC LIMIT 50`, { policy: policyId });

// ---------- shadow tests ----------

/** One real model against the candidate. Streams and full answers apart, because their times measure different things. */
export interface ShadowSide {
  real_model: string;
  stream: boolean;
  copies: number;
  real_p50_ms: number;
  real_p95_ms: number;
  shadow_p50_ms: number;
  shadow_p95_ms: number;
  real_tokens_out: number;
  shadow_tokens_out: number;
  /** Sums, so that they can be added up. */
  real_cost_mc: number;
  shadow_cost_mc: number;
  json_asked: number;
  real_json_valid: number;
  shadow_json_valid: number;
  tools_asked: number;
  same_tools: number;
}

export const shadowReport = (ch: ClickHouseClient, testId: string): Promise<ShadowSide[]> =>
  rows(
    ch,
    `SELECT real_model, stream, count() AS copies,
       quantileExact(0.5)(r.real_ms) AS real_p50_ms, quantileExact(0.95)(r.real_ms) AS real_p95_ms, quantileExact(0.5)(r.shadow_ms) AS shadow_p50_ms, quantileExact(0.95)(r.shadow_ms) AS shadow_p95_ms,
       avg(r.real_tokens_out) AS real_tokens_out, avg(r.shadow_tokens_out) AS shadow_tokens_out, sum(r.real_cost_mc) AS real_cost_mc, sum(r.shadow_cost_mc) AS shadow_cost_mc,
       countIf(isNotNull(r.shadow_json_valid)) AS json_asked, countIf(ifNull(r.real_json_valid, false)) AS real_json_valid, countIf(ifNull(r.shadow_json_valid, false)) AS shadow_json_valid,
       countIf(isNotNull(r.same_tools)) AS tools_asked, countIf(ifNull(r.same_tools, false)) AS same_tools
     FROM (SELECT * FROM shadow_results FINAL WHERE test_id = {test:String} AND outcome = 'ok') AS r GROUP BY real_model, stream ORDER BY copies DESC`,
    { test: testId },
  );

export const shadowOutcomes = (ch: ClickHouseClient, testId: string): Promise<{ outcome: string; reason: string; n: number }[]> =>
  rows(ch, 'SELECT outcome, reason, count() AS n FROM shadow_results FINAL WHERE test_id = {test:String} GROUP BY outcome, reason ORDER BY n DESC LIMIT 100', { test: testId });

export interface ShadowPair {
  trace_id: string;
  /** The messages with placeholders, as JSON. */
  input: string;
  real: string;
  shadow: string;
  real_model: string;
  shadow_model: string;
}
/** Pairs of stored answers, newest first and one per trace. `only` or `except` name traces. The real answer is in `payloads`, where it always was. */
export const shadowPairs = (ch: ClickHouseClient, testId: string, { only = [], except = [], limit = 200 }: { only?: string[]; except?: string[]; limit?: number } = {}): Promise<ShadowPair[]> =>
  rows(
    ch,
    `SELECT s.trace_id AS trace_id, any(p.input) AS input, any(p.output) AS real, any(s.answer) AS shadow, any(s.real_model) AS real_model, any(s.shadow_model) AS shadow_model
     FROM (SELECT * FROM shadow_results FINAL WHERE test_id = {test:String} AND outcome = 'ok' AND answer != ''
             AND (empty({only:Array(String)}) OR has({only:Array(String)}, trace_id)) AND NOT has({except:Array(String)}, trace_id) ORDER BY ts DESC LIMIT 1 BY trace_id LIMIT {limit:UInt32}) AS s
     INNER JOIN (SELECT * FROM payloads FINAL WHERE trace_id IN (SELECT trace_id FROM shadow_results WHERE test_id = {test:String} AND outcome = 'ok')) AS p ON p.trace_id = s.trace_id AND p.span_id = s.span_id
     WHERE p.output != '' GROUP BY trace_id ORDER BY max(s.ts) DESC`,
    { test: testId, limit, only, except },
  );

export interface ShadowCopy {
  test_id: string;
  span_id: string;
  shadow_provider: string;
  shadow_model: string;
  outcome: string;
  reason: string;
  shadow_ms: number;
  shadow_cost_mc: number;
  shadow_tokens_in: number;
  shadow_tokens_out: number;
  /** When it was sent: after the caller had the real answer. */
  start_ms: number;
  /** Empty when the team does not store answers. */
  answer: string;
}
export const shadowOfTrace = (ch: ClickHouseClient, traceId: string): Promise<ShadowCopy[]> =>
  rows(ch, "SELECT test_id, span_id, shadow_provider, shadow_model, outcome, reason, shadow_ms, shadow_cost_mc, shadow_tokens_in, shadow_tokens_out, toUnixTimestamp64Milli(ts) AS start_ms, answer FROM shadow_results FINAL WHERE trace_id = {trace:String} AND outcome != 'skipped' ORDER BY ts LIMIT 50", { trace: traceId });

/** Tokens a team used at providers in a period, for an estimate. */
export const tokensOfTeam = async (ch: ClickHouseClient, r: Range): Promise<{ tokens_in: number; tokens_out: number; requests: number }> =>
  (await rows<{ tokens_in: number; tokens_out: number; requests: number }>(ch, `SELECT sum(tokens_in) AS tokens_in, sum(tokens_out) AS tokens_out, count() AS requests FROM requests FINAL WHERE ${WHERE} AND status = 200 AND cache != 'hit' AND NOT chaos`, params(r)))[0] ?? { tokens_in: 0, tokens_out: 0, requests: 0 };

export interface TraceSpan {
  span_id: string;
  parent_span_id: string;
  name: string;
  service: string;
  team_id: string;
  start_ms: number;
  duration_ms: number;
  status: string;
  attributes: Record<string, string | number | boolean | null>;
  input: string;
  output: string;
  truncated: boolean;
}

/** One trace as a flat list of spans in start order, plus the gateway requests that belong to it. */
/**
 * Turns whatever id somebody has into a trace id: the trace id itself (also written as a UUID), the
 * `request_id` of a log line, or the id a provider gave to one of the calls. Null when nothing matches.
 */
export async function findTraceId(ch: ClickHouseClient, id: string): Promise<string | null> {
  const hex = id.toLowerCase().replaceAll('-', '');
  if (/^[0-9a-f]{32}$/.test(hex)) return hex;
  const found = await rows<{ trace_id: string }>(
    ch,
    `SELECT trace_id FROM requests WHERE request_id = {id:String} LIMIT 1
     UNION ALL
     SELECT trace_id FROM spans WHERE name = 'provider.attempt' AND JSONExtractString(attributes, 'tomato.provider_request_id') = {id:String} LIMIT 1`,
    { id },
  );
  return found[0]?.trace_id ?? null;
}

export async function getTrace(ch: ClickHouseClient, traceId: string): Promise<{ requests: TraceRow[]; spans: TraceSpan[] }> {
  const p = { trace: traceId };
  const [requests, spans] = await Promise.all([
    rows<TraceRow>(ch, 'SELECT * FROM requests FINAL WHERE trace_id = {trace:String} ORDER BY ts LIMIT 200', p),
    rows<Omit<TraceSpan, 'attributes'> & { attributes: string }>(
      ch,
      `SELECT s.span_id AS span_id, s.parent_span_id AS parent_span_id, s.name AS name, s.service AS service, s.team_id AS team_id,
              toUnixTimestamp64Micro(s.start_time) / 1000 AS start_ms, s.duration_ms AS duration_ms, s.status AS status,
              s.attributes AS attributes, p.input AS input, p.output AS output, p.truncated AS truncated
       FROM (SELECT * FROM spans FINAL WHERE trace_id = {trace:String}) AS s
       LEFT JOIN (SELECT * FROM payloads FINAL WHERE trace_id = {trace:String}) AS p ON p.span_id = s.span_id
       ORDER BY start_ms, duration_ms DESC LIMIT 1000`,
      p,
    ),
  ]);
  return { requests, spans: spans.map((s) => ({ ...s, attributes: JSON.parse(s.attributes || '{}') as TraceSpan['attributes'] })) };
}
