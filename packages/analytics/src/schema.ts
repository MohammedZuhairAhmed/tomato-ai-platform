import type { ClickHouseClient } from '@clickhouse/client';
import { envNum } from '@tomato/shared';

/**
 * ReplacingMergeTree keyed on the request or span id: Kafka delivers at least once, so a batch may be
 * inserted twice, and `FINAL` in the queries hides the copies.
 */
export const DDL = (days: number): string[] => [
  `CREATE TABLE IF NOT EXISTS requests (
     request_id String, trace_id String, ts DateTime64(3, 'UTC'), team_id LowCardinality(String), team LowCardinality(String),
     key_prefix LowCardinality(String), route LowCardinality(String), requested_model LowCardinality(String),
     provider LowCardinality(String), model LowCardinality(String), status UInt16, error_code LowCardinality(String),
     stream Bool, cache LowCardinality(String), cache_layer LowCardinality(String), fallback Bool, chaos Bool, attempts UInt8,
     tokens_in UInt32, tokens_out UInt32, tokens_cached UInt32, cost_mc Int64, pricing_version LowCardinality(String),
     latency_ms Float64, ttfb_ms Float64, overhead_ms Float64,
     prompt_id LowCardinality(String), prompt_version UInt32, prompt_redirected Bool,
     redactions Map(LowCardinality(String), UInt32), usage_estimated Bool, user String,
     policy_id LowCardinality(String) DEFAULT '', policy_version UInt32 DEFAULT 0, arm LowCardinality(String) DEFAULT '',
     payer_id LowCardinality(String) DEFAULT '', payer LowCardinality(String) DEFAULT '',
     INDEX trace_idx trace_id TYPE bloom_filter GRANULARITY 4
   ) ENGINE = ReplacingMergeTree PARTITION BY toDate(ts) ORDER BY (team_id, ts, request_id)
   TTL toDateTime(ts) + INTERVAL ${days} DAY`,
  `CREATE TABLE IF NOT EXISTS spans (
     trace_id String, span_id String, parent_span_id String, name LowCardinality(String), service LowCardinality(String),
     team_id LowCardinality(String), start_time DateTime64(6, 'UTC'), duration_ms Float64, status LowCardinality(String),
     attributes String
   ) ENGINE = ReplacingMergeTree PARTITION BY toDate(start_time) ORDER BY (trace_id, span_id)
   TTL toDateTime(start_time) + INTERVAL ${days} DAY`,
  `CREATE TABLE IF NOT EXISTS payloads (
     trace_id String, span_id String, team_id LowCardinality(String), ts DateTime64(3, 'UTC'),
     input String, output String, truncated Bool
   ) ENGINE = ReplacingMergeTree PARTITION BY toDate(ts) ORDER BY (trace_id, span_id)
   TTL toDateTime(ts) + INTERVAL ${days} DAY`,
  `CREATE TABLE IF NOT EXISTS shadow_results (
     test_id LowCardinality(String), ts DateTime64(3, 'UTC'), trace_id String, span_id String, team_id LowCardinality(String), stream Bool,
     real_provider LowCardinality(String), real_model LowCardinality(String), shadow_provider LowCardinality(String), shadow_model LowCardinality(String),
     outcome LowCardinality(String), reason String, real_ms Float64, shadow_ms Float64,
     real_tokens_in UInt32, real_tokens_out UInt32, shadow_tokens_in UInt32, shadow_tokens_out UInt32, real_cost_mc Int64, shadow_cost_mc Int64,
     real_json_valid Nullable(Bool), shadow_json_valid Nullable(Bool), same_tools Nullable(Bool), answer String,
     INDEX trace_idx trace_id TYPE bloom_filter GRANULARITY 4
   ) ENGINE = ReplacingMergeTree PARTITION BY toDate(ts) ORDER BY (test_id, ts, trace_id, span_id)
   TTL toDateTime(ts) + INTERVAL ${days} DAY`,
];

/** `IF NOT EXISTS` above does nothing for a table that an older version made, so new columns are added here as well. */
const NEW_COLUMNS = [
  `ALTER TABLE requests ADD COLUMN IF NOT EXISTS policy_id LowCardinality(String) DEFAULT ''`,
  'ALTER TABLE requests ADD COLUMN IF NOT EXISTS policy_version UInt32 DEFAULT 0',
  `ALTER TABLE requests ADD COLUMN IF NOT EXISTS arm LowCardinality(String) DEFAULT ''`,
  `ALTER TABLE requests ADD COLUMN IF NOT EXISTS payer_id LowCardinality(String) DEFAULT ''`,
  `ALTER TABLE requests ADD COLUMN IF NOT EXISTS payer LowCardinality(String) DEFAULT ''`,
];

/** Creates the tables. Hot retention is 14 days unless TRACE_RETENTION_DAYS says otherwise. */
export async function ensureSchema(ch: ClickHouseClient): Promise<void> {
  for (const query of [...DDL(envNum('TRACE_RETENTION_DAYS', 14)), ...NEW_COLUMNS]) await ch.command({ query });
}
