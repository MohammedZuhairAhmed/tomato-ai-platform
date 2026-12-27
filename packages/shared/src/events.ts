import { z } from 'zod';

/** Kafka topics. The names are the contract between services. */
export const TOPICS = {
  usage: 'gateway.usage',
  usageRetry: 'gateway.usage.retry',
  usageDlq: 'gateway.usage.dlq',
  traces: 'gateway.traces',
  tracesRetry: 'gateway.traces.retry',
  tracesDlq: 'gateway.traces.dlq',
  prompts: 'config.prompts',
  teams: 'config.teams',
  keys: 'config.keys',
  pricing: 'config.pricing',
  budgetStatus: 'config.budget-status',
  policies: 'config.policies',
  providers: 'config.providers',
} as const;
export const CONFIG_TOPICS = [TOPICS.prompts, TOPICS.teams, TOPICS.keys, TOPICS.pricing, TOPICS.budgetStatus, TOPICS.policies, TOPICS.providers];

const usageSchema = z.object({
  prompt_tokens: z.number(),
  completion_tokens: z.number(),
  total_tokens: z.number(),
  prompt_tokens_details: z.object({ cached_tokens: z.number(), cache_write_tokens: z.number() }),
});

// ---------- gateway.usage: everything that changes a team's balance, in one ordered stream ----------

export const usageEventSchema = z.object({
  schema_version: z.literal(1),
  kind: z.literal('usage'),
  /** Made by the gateway for each request, never taken from the caller. This is the dedupe key. */
  event_id: z.string(),
  ts: z.string(),
  team_id: z.string(),
  key_id: z.string().nullable(),
  trace_id: z.string(),
  status: z.enum(['ok', 'error', 'client_aborted']),
  attempts: z.array(
    z.object({ provider: z.string(), model: z.string(), usage: usageSchema, estimated: z.boolean() }),
  ),
  provisional_mc: z.number(),
  /** Set when a team pays for a run of its eval pack. Missing for ordinary requests. */
  purpose: z.literal('eval').optional(),
  /**
   * What the platform paid for itself. A field of its own, because a worker of an older release ignores a
   * field it does not know, but would refuse a new value of `purpose`.
   */
  own_cost: z.enum(['cache', 'shadow', 'check']).optional(),
});
export type OwnCost = NonNullable<z.infer<typeof usageEventSchema>['own_cost']>;
export type UsageEvent = z.infer<typeof usageEventSchema>;

const periodSchema = z.enum(['daily', 'monthly']);
/** Admin budget changes travel through the same partition as usage, so one consumer owns the balance. */
export const budgetCommandSchema = z.discriminatedUnion('kind', [
  z.object({
    schema_version: z.literal(1),
    kind: z.literal('limit_change'),
    event_id: z.string(),
    ts: z.string(),
    team_id: z.string(),
    period: periodSchema,
    limit_mc: z.number().nullable(),
    limit_tokens: z.number().nullable(),
    actor: z.string(),
  }),
  z.object({
    schema_version: z.literal(1),
    kind: z.literal('top_up'),
    event_id: z.string(),
    ts: z.string(),
    team_id: z.string(),
    period: periodSchema,
    amount_mc: z.number(),
    actor: z.string(),
  }),
]);
export type BudgetCommand = z.infer<typeof budgetCommandSchema>;
export const ledgerEventSchema = z.union([usageEventSchema, budgetCommandSchema]);
export type LedgerEvent = z.infer<typeof ledgerEventSchema>;

// ---------- config.budget-status ----------

export const budgetPeriodStateSchema = z.object({
  period_key: z.string(),
  /** Spendable this period: limit + top-ups - debt carried in. Null means no limit. */
  grant_mc: z.number().nullable(),
  spent_mc: z.number(),
  grant_tokens: z.number().nullable(),
  spent_tokens: z.number(),
});
export const budgetStatusSchema = z.object({
  schema_version: z.literal(1),
  team_id: z.string(),
  /** Grows with every change to this team's balance. Gateways ignore anything not newer. */
  seq: z.number(),
  status: z.enum(['allow', 'deny']),
  daily: budgetPeriodStateSchema,
  monthly: budgetPeriodStateSchema,
});
export type BudgetStatus = z.infer<typeof budgetStatusSchema>;
export type BudgetPeriodState = z.infer<typeof budgetPeriodStateSchema>;

// ---------- gateway.traces ----------

export const spanSchema = z.object({
  trace_id: z.string(),
  span_id: z.string(),
  parent_span_id: z.string().nullable(),
  name: z.string(),
  /** `gateway` for spans made here, or the name of the agent that sent them. */
  service: z.string(),
  team_id: z.string(),
  start_ms: z.number(),
  duration_ms: z.number(),
  status: z.enum(['ok', 'error']),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  /** Redacted input and output, only when the team stores payloads. */
  payload: z.object({ input: z.string().nullable(), output: z.string().nullable(), truncated: z.boolean() }).nullish(),
});
export type Span = z.infer<typeof spanSchema>;

/** One row per gateway request: what the dashboard aggregates. */
export const requestSummarySchema = z.object({
  request_id: z.string(),
  trace_id: z.string(),
  ts: z.string(),
  team_id: z.string(),
  team: z.string(),
  key_prefix: z.string(),
  route: z.string(),
  requested_model: z.string(),
  provider: z.string(),
  model: z.string(),
  status: z.number(),
  error_code: z.string(),
  stream: z.boolean(),
  cache: z.enum(['hit', 'miss', 'bypass']),
  cache_layer: z.enum(['', 'exact', 'semantic']),
  fallback: z.boolean(),
  chaos: z.boolean(),
  attempts: z.number(),
  tokens_in: z.number(),
  tokens_out: z.number(),
  tokens_cached: z.number(),
  cost_mc: z.number(),
  pricing_version: z.string(),
  latency_ms: z.number(),
  ttfb_ms: z.number(),
  /** Time spent in the gateway itself: latency minus provider and embedding time. */
  overhead_ms: z.number(),
  prompt_id: z.string(),
  prompt_version: z.number(),
  prompt_redirected: z.boolean(),
  redactions: z.record(z.string(), z.number()),
  usage_estimated: z.boolean(),
  user: z.string(),
  // With defaults, because during a deploy an old gateway writes to a new worker.
  policy_id: z.string().default(''),
  policy_version: z.number().default(0),
  /** The model of the caller's side in an A/B test. Empty when the request is not part of one. */
  arm: z.string().default(''),
  /** The team that paid, when it was not the caller. Its id is empty for ordinary requests. */
  payer_id: z.string().default(''),
  payer: z.string().default(''),
});
export type RequestSummary = z.input<typeof requestSummarySchema>;

/** What one copy of a request to another model showed. Never part of the numbers about real requests. */
export const shadowResultSchema = z.object({
  ts: z.string(),
  test_id: z.string(),
  team_id: z.string(),
  trace_id: z.string(),
  /** The root span of the real request. Its answer is stored there, once. */
  span_id: z.string(),
  stream: z.boolean(),
  real_provider: z.string(),
  real_model: z.string(),
  shadow_provider: z.string(),
  shadow_model: z.string(),
  outcome: z.enum(['ok', 'failed', 'skipped']),
  reason: z.string(),
  /** Of the provider call alone: to the first content of a stream, or the whole answer. */
  real_ms: z.number(),
  shadow_ms: z.number(),
  real_tokens_in: z.number(),
  real_tokens_out: z.number(),
  shadow_tokens_in: z.number(),
  shadow_tokens_out: z.number(),
  real_cost_mc: z.number(),
  shadow_cost_mc: z.number(),
  /** Null when no JSON was asked for. */
  real_json_valid: z.boolean().nullable(),
  shadow_json_valid: z.boolean().nullable(),
  /** Null when the request had no tools. */
  same_tools: z.boolean().nullable(),
  /** Empty when the team does not store answers. */
  answer: z.string(),
});
export type ShadowResult = z.infer<typeof shadowResultSchema>;

export const traceEventSchema = z.object({
  schema_version: z.literal(1),
  event_id: z.string(),
  summary: requestSummarySchema.nullable(),
  spans: z.array(spanSchema),
  shadow: shadowResultSchema.nullish(),
});
export type TraceEvent = z.input<typeof traceEventSchema>;
