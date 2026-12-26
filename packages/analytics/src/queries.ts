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
const WHERE = `ts >= fromUnixTimestamp64Milli({from:Int64}) AND ts < fromUnixTimestamp64Milli({to:Int64})
  AND ({team:String} = '' OR team_id = {team:String})`;
/** Errors are failures of the platform or its providers. A caller's own 4xx is not one. */
const IS_ERROR = 'status >= 500';
const METRICS = `
  count() AS requests,
  countIf(${IS_ERROR}) AS errors,
  countIf(status = 429) AS limited,
  quantileIf(0.5)(latency_ms, status < 400) AS p50_ms,
  quantileIf(0.95)(latency_ms, status < 400) AS p95_ms,
  quantileIf(0.95)(overhead_ms, status < 400 AND cache != 'hit') AS overhead_p95_ms,
  sum(cost_mc) AS cost_mc,
  sum(tokens_in) AS tokens_in,
  sum(tokens_out) AS tokens_out,
  countIf(cache = 'hit') AS cache_hits,
  countIf(cache = 'miss') AS cache_misses,
  countIf(fallback) AS fallbacks`;

export interface Metrics {
  requests: number;
  errors: number;
  limited: number;
  p50_ms: number | null;
  p95_ms: number | null;
  overhead_p95_ms: number | null;
  cost_mc: number;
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

export const byTeam = (ch: ClickHouseClient, r: Range): Promise<(Metrics & { team_id: string; team: string })[]> =>
  rows(ch, `SELECT team_id, any(team) AS team, ${METRICS} FROM requests FINAL WHERE ${WHERE} GROUP BY team_id ORDER BY cost_mc DESC, requests DESC LIMIT 100`, params(r));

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
