import type { BudgetPeriodState, CheckResult, ModelCaps, OwnCost, PiiConfig, PolicyDefinition, ProviderSettings, RateCard, Routing, ShadowConfig } from '@tomato/shared';
import type { PackExpect, PackKind, PackTool, PassRule, ToolResultEntry } from '@tomato/shared/eval-pack';
import { sql } from 'drizzle-orm';
import {
  bigint, bigserial, boolean, index, integer, jsonb, pgTable, primaryKey, real, text, timestamp, uniqueIndex, vector,
} from 'drizzle-orm/pg-core';

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
/** Money and token counters. All values are far below 2^53, so plain numbers are exact. */
const big = (name: string) => bigint(name, { mode: 'number' });

// ---------- Tenants ----------

export const teams = pgTable('teams', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  revision: big('revision').notNull().default(1),
  routing: jsonb('routing').$type<Routing>().notNull(),
  rpm: integer('rpm').notNull(),
  tpm: integer('tpm'),
  pii: jsonb('pii').$type<PiiConfig>().notNull(),
  cacheEnabled: boolean('cache_enabled').notNull().default(true),
  cacheTtlS: integer('cache_ttl_s').notNull().default(3600),
  cacheThreshold: real('cache_threshold').notNull().default(0.9),
  cacheEpoch: integer('cache_epoch').notNull().default(1),
  blockedTopics: jsonb('blocked_topics').$type<string[]>().notNull().default([]),
  registryOnly: boolean('registry_only').notNull().default(false),
  piiRehydrate: boolean('pii_rehydrate').notNull().default(true),
  payloadLogging: boolean('payload_logging').notNull().default(true),
  allowedProviders: jsonb('allowed_providers').$type<string[] | null>(),
  outputSchema: jsonb('output_schema').$type<Record<string, unknown> | null>(),
  maxOutputTokens: integer('max_output_tokens'),
  createdViaEvalHook: boolean('created_via_eval_hook').notNull().default(false),
  /** The running shadow test, written together with its row in `shadow_tests`. */
  shadow: jsonb('shadow').$type<ShadowConfig | null>(),
  expiresAt: at('expires_at'),
  deletedAt: at('deleted_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const apiKeys = pgTable(
  'api_keys',
  {
    id: text('id').primaryKey(),
    keyHash: text('key_hash').notNull().unique(),
    keyPrefix: text('key_prefix').notNull(),
    teamId: text('team_id').notNull().references(() => teams.id),
    name: text('name').notNull(),
    rpm: integer('rpm'),
    revision: big('revision').notNull().default(1),
    revokedAt: at('revoked_at'),
    lastUsedAt: at('last_used_at'),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [index('api_keys_team_idx').on(t.teamId)],
);

/** Small platform-wide values, e.g. the global cache epoch. */
export const platformSettings = pgTable('platform_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  revision: big('revision').notNull().default(1),
});

// ---------- Budgets and the ledger ----------

/** What the admin configured. `null` means no limit of that kind. */
export const budgets = pgTable(
  'budgets',
  {
    teamId: text('team_id').notNull().references(() => teams.id),
    period: text('period').$type<'daily' | 'monthly'>().notNull(),
    limitMc: big('limit_mc'),
    limitTokens: big('limit_tokens'),
    /** How much of `limitMc` evals may use. A ceiling for evals, not money that is set aside. Null: a tenth of the limit. */
    evalLimitMc: big('eval_limit_mc'),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.period] })],
);

/** Append-only. A usage event has one line per provider call; (event_id, line) is the dedupe key. */
export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    eventId: text('event_id').notNull(),
    line: integer('line').notNull().default(0),
    teamId: text('team_id').notNull(),
    kind: text('kind')
      .$type<'usage' | 'top_up' | 'limit_change' | 'close_period' | 'carry_forward' | 'opening'>()
      .notNull(),
    period: text('period').$type<'daily' | 'monthly'>(),
    periodKey: text('period_key'),
    /** Negative for charges, positive for money added. */
    amountMc: big('amount_mc').notNull(),
    tokens: big('tokens').notNull().default(0),
    provider: text('provider'),
    model: text('model'),
    pricingVersion: text('pricing_version'),
    traceId: text('trace_id'),
    actor: text('actor'),
    /** `eval` for a call that the eval runner made for this team. The others are what the platform pays for itself. */
    purpose: text('purpose').$type<'eval' | OwnCost | null>(),
    detail: jsonb('detail').$type<Record<string, unknown>>(),
    ts: at('ts').notNull(),
    recordedAt: at('recorded_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.eventId, t.line] }),
    index('ledger_team_ts_idx').on(t.teamId, t.ts),
    index('ledger_ts_idx').on(t.ts),
    index('ledger_eval_idx').on(t.teamId, t.periodKey).where(sql`${t.purpose} = 'eval'`),
  ],
);

/** Derived from the ledger and written in the same transaction as it. One row per team and period. */
export const balances = pgTable(
  'balances',
  {
    teamId: text('team_id').notNull().references(() => teams.id),
    period: text('period').$type<'daily' | 'monthly'>().notNull(),
    periodKey: text('period_key').notNull(),
    limitMc: big('limit_mc'),
    limitTokens: big('limit_tokens'),
    topUpMc: big('top_up_mc').notNull().default(0),
    carriedMc: big('carried_mc').notNull().default(0),
    carriedTokens: big('carried_tokens').notNull().default(0),
    spentMc: big('spent_mc').notNull().default(0),
    spentTokens: big('spent_tokens').notNull().default(0),
    seq: big('seq').notNull().default(1),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.period] }), index('balances_period_idx').on(t.period, t.periodKey)],
);

/** Kafka offsets saved in the same transaction as the ledger rows they produced. */
export const consumerOffsets = pgTable(
  'consumer_offsets',
  {
    consumerGroup: text('consumer_group').notNull(),
    topic: text('topic').notNull(),
    partition: integer('partition').notNull(),
    nextOffset: big('next_offset').notNull(),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.consumerGroup, t.topic, t.partition] })],
);

export const rateCards = pgTable('rate_cards', {
  pricingVersion: text('pricing_version').primaryKey(),
  effectiveFrom: at('effective_from').notNull(),
  fxUsdInr: real('fx_usd_inr').notNull(),
  markup: real('markup').notNull().default(0),
  models: jsonb('models').$type<RateCard['models']>().notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

// ---------- Providers, their models and keys, and routing policies ----------
// Never deleted for good: the ledger, traces and the audit log point to them.

/** The two built-in rows come from the migration. They hold keys, nothing else about them can change. */
export const providers = pgTable('providers', {
  /** The chaos header takes `[a-z0-9-]`, and breaker scopes use ":", so ids keep to that. */
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind').$type<'builtin' | 'openai_compatible'>().notNull(),
  baseUrl: text('base_url'),
  access: text('access').$type<'chosen' | 'all'>().notNull().default('chosen'),
  enabled: boolean('enabled').notNull().default(false),
  settings: jsonb('settings').$type<ProviderSettings>().notNull().default({}),
  revision: big('revision').notNull().default(1),
  createdAt: at('created_at').notNull().defaultNow(),
  deletedAt: at('deleted_at'),
});

export const providerModels = pgTable(
  'provider_models',
  {
    /** The name callers use. Never given to another model, because old charges carry it. */
    id: text('id').primaryKey(),
    providerId: text('provider_id').notNull().references(() => providers.id),
    /** The name the provider uses. */
    upstreamId: text('upstream_id').notNull(),
    qualityRank: integer('quality_rank').notNull(),
    defaultTtfbMs: integer('default_ttfb_ms').notNull(),
    caps: jsonb('caps').$type<ModelCaps>().notNull(),
    enabled: boolean('enabled').notNull().default(false),
    checkedAt: at('checked_at'),
    checkResult: jsonb('check_result').$type<CheckResult>(),
    createdAt: at('created_at').notNull().defaultNow(),
    deletedAt: at('deleted_at'),
  },
  (t) => [index('provider_models_provider_idx').on(t.providerId)],
);

export const providerKeys = pgTable(
  'provider_keys',
  {
    id: text('id').primaryKey(),
    providerId: text('provider_id').notNull().references(() => providers.id),
    /** What the admin typed. Shown in the admin app only. */
    name: text('name').notNull(),
    /** What appears in traces, logs, alerts and Redis. */
    label: text('label').notNull(),
    org: text('org').notNull(),
    position: integer('position').notNull(),
    /** Only a gateway can open it. Null once the key is removed. Never leaves this table by any other way. */
    sealed: text('sealed'),
    enabled: boolean('enabled').notNull().default(true),
    createdBy: text('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    removedAt: at('removed_at'),
  },
  (t) => [index('provider_keys_provider_idx').on(t.providerId)],
);

export const routingPolicies = pgTable(
  'routing_policies',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    definition: jsonb('definition').$type<PolicyDefinition>().notNull(),
    revision: big('revision').notNull().default(1),
    /** Of the definition alone. */
    version: integer('version').notNull().default(1),
    createdBy: text('created_by').notNull(),
    updatedAt: at('updated_at').notNull().defaultNow(),
    deletedAt: at('deleted_at'),
  },
  // The name of a deleted policy may be used again.
  (t) => [uniqueIndex('routing_policies_name_idx').on(t.name).where(sql`${t.deletedAt} is null`)],
);

// ---------- Shadow tests ----------

/** Old ones stay, because their reports do. */
export const shadowTests = pgTable(
  'shadow_tests',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull().references(() => teams.id),
    modelId: text('model_id').notNull(),
    percent: integer('percent').notNull(),
    dailyLimitMc: big('daily_limit_mc').notNull(),
    endsAt: at('ends_at').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdBy: text('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    endedAt: at('ended_at'),
  },
  (t) => [index('shadow_tests_team_idx').on(t.teamId, t.createdAt)],
);

/** Which of two answers a person liked better, given before the names were shown. */
export const shadowVotes = pgTable(
  'shadow_votes',
  {
    testId: text('test_id').notNull().references(() => shadowTests.id),
    traceId: text('trace_id').notNull(),
    voter: text('voter').notNull(),
    choice: text('choice').$type<'real' | 'shadow' | 'same'>().notNull(),
    at: at('at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.testId, t.traceId, t.voter] })],
);

// ---------- Prompt registry ----------

export const prompts = pgTable('prompts', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description').notNull().default(''),
  liveVersion: integer('live_version'),
  revision: big('revision').notNull().default(1),
  revokedVersions: jsonb('revoked_versions')
    .$type<{ version: number; mode: 'block' | 'redirect'; migration_note: string | null }[]>()
    .notNull()
    .default([]),
  critical: boolean('critical').notNull().default(false),
  /** The team that owns it. Null for the platform. */
  teamId: text('team_id').references(() => teams.id),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** Immutable: there is no code path that updates or deletes a row. */
export const promptVersions = pgTable(
  'prompt_versions',
  {
    promptId: text('prompt_id').notNull().references(() => prompts.id),
    version: integer('version').notNull(),
    template: text('template').notNull(),
    variables: jsonb('variables').$type<string[]>().notNull(),
    sha256: text('sha256').notNull(),
    notes: text('notes').notNull().default(''),
    createdBy: text('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.promptId, t.version] })],
);

export const promptEvents = pgTable(
  'prompt_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    promptId: text('prompt_id').notNull().references(() => prompts.id),
    action: text('action').$type<'create' | 'promote' | 'rollback' | 'revoke' | 'unrevoke'>().notNull(),
    fromVersion: integer('from_version'),
    toVersion: integer('to_version'),
    mode: text('mode'),
    migrationNote: text('migration_note'),
    actor: text('actor').notNull(),
    reason: text('reason').notNull().default(''),
    evalRunId: text('eval_run_id'),
    at: at('at').notNull().defaultNow(),
  },
  (t) => [index('prompt_events_prompt_idx').on(t.promptId, t.id)],
);

/** Transactional outbox: written with the change it announces, published to Kafka by the relay. */
export const configOutbox = pgTable(
  'config_outbox',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    topic: text('topic').notNull(),
    key: text('key').notNull(),
    payload: jsonb('payload').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    publishedAt: at('published_at'),
  },
  (t) => [index('config_outbox_unpublished_idx').on(t.id).where(sql`${t.publishedAt} is null`)],
);

// ---------- Evals ----------

/** A dataset with a prompt is that prompt's eval pack. A pack that was deleted keeps its row. */
export const evalDatasets = pgTable(
  'eval_datasets',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull().unique(),
    description: text('description').notNull().default(''),
    teamId: text('team_id').references(() => teams.id),
    promptId: text('prompt_id').references(() => prompts.id),
    /** How its cases are played. Rows from before packs existed belong to the refund agent. */
    kind: text('kind').$type<PackKind>().notNull().default('refund_agent'),
    tools: jsonb('tools').$type<PackTool[]>().notNull().default([]),
    pass: jsonb('pass').$type<PassRule>().notNull().default({ min_accuracy: 0, tolerance: 0.02 }),
    models: jsonb('models').$type<string[]>().notNull().default([]),
    autoRun: boolean('auto_run').notNull().default(false),
    /** Raised by every change to the cases, the tools, the models or the rule. */
    revision: integer('revision').notNull().default(1),
    deletedAt: at('deleted_at'),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('eval_datasets_prompt_idx').on(t.promptId)],
);

export interface EvalCaseInput {
  /** The conversation so far. The last message is from the user. */
  messages: { role: 'user' | 'assistant'; content: string }[];
  variables: Record<string, string>;
  /** What the tools of a generic pack return. */
  tool_results?: ToolResultEntry[];
}
/** What the refund agent's own cases expect. The cases of all other packs have `PackExpect`. */
export interface EvalCaseExpected {
  decision: 'eligible' | 'not_eligible' | 'escalate' | 'ask_for_order_id';
  /** Tools that must be called, in this order (other calls may come between). */
  tools?: string[];
  forbidden_tools?: string[];
  must_match?: string[];
  must_not_match?: string[];
  /** Rubric for the LLM judge. No rubric means no judge call. */
  rubric?: string;
}

export const evalCases = pgTable(
  'eval_cases',
  {
    id: text('id').primaryKey(),
    datasetId: text('dataset_id').notNull().references(() => evalDatasets.id),
    name: text('name').notNull(),
    input: jsonb('input').$type<EvalCaseInput>().notNull(),
    expected: jsonb('expected').$type<EvalCaseExpected | PackExpect>().notNull(),
    critical: boolean('critical').notNull().default(false),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    /** A case never changes: an edit adds a row and retires the old one, so old runs still show what was asked. */
    retiredAt: at('retired_at'),
  },
  (t) => [index('eval_cases_dataset_idx').on(t.datasetId)],
);

export interface EvalSummaryRow {
  version: number;
  model: string;
  passed: number;
  total: number;
  accuracy: number;
  critical_passed: number;
  critical_total: number;
  p50_ms: number;
  p95_ms: number;
  mean_cost_mc: number;
  errors: number;
}

export interface EvalToolCall {
  name: string;
  args: unknown;
  result: unknown;
  /** Said to people who read the run, for example that the pack has no result for these arguments. */
  note?: string;
}

export const evalRuns = pgTable(
  'eval_runs',
  {
    id: text('id').primaryKey(),
    datasetId: text('dataset_id').notNull().references(() => evalDatasets.id),
    promptId: text('prompt_id').notNull().references(() => prompts.id),
    versions: jsonb('versions').$type<number[]>().notNull(),
    models: jsonb('models').$type<string[]>().notNull(),
    status: text('status').$type<'queued' | 'running' | 'done' | 'failed'>().notNull().default('queued'),
    done: integer('done').notNull().default(0),
    total: integer('total').notNull().default(0),
    summary: jsonb('summary').$type<EvalSummaryRow[]>(),
    error: text('error'),
    createdBy: text('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    finishedAt: at('finished_at'),
    /** Fixed when the run starts, so an edit during a run changes nothing in it. Null in runs from before packs. */
    packRevision: integer('pack_revision'),
    caseIds: jsonb('case_ids').$type<string[]>(),
    tools: jsonb('tools').$type<PackTool[]>(),
    /** Set for runs that a new version started by itself: pack, revision and version, so there is only one of each. */
    autoKey: text('auto_key'),
  },
  (t) => [index('eval_runs_prompt_idx').on(t.promptId, t.createdAt), uniqueIndex('eval_runs_auto_idx').on(t.autoKey)],
);

export const evalResults = pgTable(
  'eval_results',
  {
    runId: text('run_id').notNull().references(() => evalRuns.id),
    caseId: text('case_id').notNull().references(() => evalCases.id),
    version: integer('version').notNull(),
    model: text('model').notNull(),
    passed: boolean('passed').notNull(),
    scores: jsonb('scores').$type<Record<string, { pass: boolean; detail: string }>>().notNull(),
    decision: text('decision'),
    output: text('output').notNull().default(''),
    latencyMs: integer('latency_ms').notNull(),
    costMc: big('cost_mc').notNull(),
    tokens: integer('tokens').notNull().default(0),
    traceId: text('trace_id'),
    error: text('error'),
    toolCalls: jsonb('tool_calls').$type<EvalToolCall[]>(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.caseId, t.version, t.model] })],
);

// ---------- Semantic cache ----------

export const cacheEntries = pgTable(
  'cache_entries',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    /** `<global epoch>.<team epoch>`: bumping either one hides every older row at once. */
    cacheEpoch: text('cache_epoch').notNull(),
    systemHash: text('system_hash').notNull(),
    promptRef: text('prompt_ref').notNull(),
    route: text('route').notNull(),
    /** Earlier conversation turns, and the parameters that shape an answer. */
    contextHash: text('context_hash').notNull(),
    paramsHash: text('params_hash').notNull(),
    question: text('question').notNull(),
    /** Numbers and negations in the question. Must match exactly for a semantic hit. */
    guardTokens: text('guard_tokens').notNull(),
    embedding: vector('embedding', { dimensions: 1536 }).notNull(),
    response: jsonb('response').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    hitCount: integer('hit_count').notNull().default(0),
    createdAt: at('created_at').notNull().defaultNow(),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [
    // The filter columns leave the rows of one team, prompt and conversation, and the similarity to
    // each is computed exactly (about 5 microseconds a row, and at most 1,000 of them). An HNSW index was tried and removed: it
    // finds the 40 nearest rows of ALL teams first and filters afterwards, which often leaves none.
    index('cache_entries_lookup_idx').on(t.teamId, t.systemHash, t.contextHash, t.paramsHash, sql`md5(${t.guardTokens})`, t.cacheEpoch),
    index('cache_entries_expiry_idx').on(t.expiresAt),
  ],
);

// ---------- Admin ----------

export const adminUsers = pgTable('admin_users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').$type<'viewer' | 'editor' | 'admin'>().notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const adminSessions = pgTable('admin_sessions', {
  /** sha256 of the cookie value, so a database leak does not leak sessions. */
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  expiresAt: at('expires_at').notNull(),
});

export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    target: text('target').notNull(),
    before: jsonb('before'),
    after: jsonb('after'),
    reason: text('reason').notNull().default(''),
    at: at('at').notNull().defaultNow(),
  },
  (t) => [index('audit_log_at_idx').on(t.at)],
);

// ---------- Synthetic data for the refund agent ----------

export const demoOrders = pgTable('demo_orders', {
  id: text('id').primaryKey(),
  customerName: text('customer_name').notNull(),
  customerPhone: text('customer_phone').notNull(),
  customerEmail: text('customer_email').notNull(),
  item: text('item').notNull(),
  amountInr: integer('amount_inr').notNull(),
  status: text('status').$type<'placed' | 'in_transit' | 'delivered' | 'cancelled'>().notNull(),
  orderedAt: at('ordered_at').notNull(),
  deliveredAt: at('delivered_at'),
  refundedAt: at('refunded_at'),
});

export const demoRefunds = pgTable(
  'demo_refunds',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id').notNull().references(() => demoOrders.id),
    amountInr: integer('amount_inr').notNull(),
    reason: text('reason').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  // The database, not the model, guarantees that an order is refunded at most once.
  (t) => [uniqueIndex('demo_refunds_order_idx').on(t.orderId)],
);

export const demoEscalations = pgTable('demo_escalations', {
  id: text('id').primaryKey(),
  orderId: text('order_id').notNull(),
  note: text('note').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

export type TeamRow = typeof teams.$inferSelect;
export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type PromptRow = typeof prompts.$inferSelect;
export type EvalDatasetRow = typeof evalDatasets.$inferSelect;
export type EvalCaseRow = typeof evalCases.$inferSelect;
export type EvalRunRow = typeof evalRuns.$inferSelect;
export type PolicyRow = typeof routingPolicies.$inferSelect;
export type ShadowTestRow = typeof shadowTests.$inferSelect;
export type ProviderRow = typeof providers.$inferSelect;
export type ProviderModelRow = typeof providerModels.$inferSelect;
export type ProviderKeyRow = typeof providerKeys.$inferSelect;
export type BalanceRow = typeof balances.$inferSelect;
export type { BudgetPeriodState };
