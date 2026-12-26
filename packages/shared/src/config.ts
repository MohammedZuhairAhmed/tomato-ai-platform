import { z } from 'zod';
import { DEFAULT_PII } from './pii/detectors.ts';

/**
 * Full-state config messages. Each one carries the complete current state of its key plus a
 * revision that only grows, so a gateway can apply them in any order, twice, or after compaction.
 */
export const POLICIES = ['cheapest', 'fastest', 'best_quality'] as const;
export type Policy = (typeof POLICIES)[number];
/** The id of a custom policy, see policy.ts. */
export type PolicyId = `policy_${string}`;
export const isPolicyId = (s: string): s is PolicyId => /^policy_[0-9A-Z]{26}$/.test(s);

/** Teams refer to a custom policy by its id, so renaming it changes nothing for them. */
const policyChoice = z.union([z.enum(POLICIES), z.custom<PolicyId>((v) => typeof v === 'string' && isPolicyId(v), 'Not a policy')]);
export type PolicyChoice = z.infer<typeof policyChoice>;

export const routingSchema = z.object({
  default: policyChoice,
  /** Named routes: a request picks one by sending its name as `model`. */
  routes: z.record(z.string(), policyChoice).default({}),
});
export type Routing = z.infer<typeof routingSchema>;

export const cacheSettingsSchema = z.object({
  enabled: z.boolean(),
  /** 0 to 7 days. 0 switches the cache off. */
  ttl_s: z.number().int().min(0).max(7 * 86_400),
  threshold: z.number().min(0.5).max(1),
});

export const piiConfigSchema = z.object({
  custom: z.array(z.object({ label: z.string().regex(/^[A-Z][A-Z0-9_]{1,30}$/), pattern: z.string().max(200) })).max(10),
  allow: z.array(z.object({ type: z.enum(['exact', 'pattern']), value: z.string().min(1).max(200) })).max(10),
  disabled: z.array(z.enum(['AADHAAR', 'PAN', 'PHONE', 'EMAIL'])),
});

/** The running shadow test of a team. It travels with the team, so it is live as fast as any other setting and an older gateway ignores it. */
export const shadowConfigSchema = z.object({
  id: z.string(),
  model: z.string(),
  percent: z.number().int().min(1).max(100),
  daily_limit_mc: z.number(),
  /** Compared with the gateway's own clock, so a test ends even if nobody is there. */
  ends_at: z.string(),
});
export type ShadowConfig = z.infer<typeof shadowConfigSchema>;

export const teamConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  revision: z.number(),
  routing: routingSchema,
  rpm: z.number().int().min(0),
  tpm: z.number().int().positive().nullable(),
  pii: piiConfigSchema.default(DEFAULT_PII as z.infer<typeof piiConfigSchema>),
  cache: cacheSettingsSchema,
  cache_epoch: z.number(),
  blocked_topics: z.array(z.string()),
  registry_only: z.boolean(),
  pii_rehydrate: z.boolean(),
  payload_logging: z.boolean(),
  allowed_providers: z.array(z.string()).nullable(),
  output_schema: z.record(z.string(), z.unknown()).nullable(),
  max_output_tokens: z.number().int().positive().nullable(),
  created_via_eval_hook: z.boolean(),
  expires_at: z.string().nullable(),
  deleted: z.boolean(),
  shadow: shadowConfigSchema.nullable().optional(),
});
export type TeamConfig = z.infer<typeof teamConfigSchema>;

export const keyConfigSchema = z.object({
  key_hash: z.string(),
  key_id: z.string(),
  key_prefix: z.string(),
  team_id: z.string(),
  rpm: z.number().int().min(0).nullable(),
  revoked: z.boolean(),
  revision: z.number(),
});
export type KeyConfig = z.infer<typeof keyConfigSchema>;

export const promptVersionSchema = z.object({
  version: z.number(),
  template: z.string(),
  variables: z.array(z.string()),
});
export type PromptVersion = z.infer<typeof promptVersionSchema>;

export const revokedVersionSchema = z.object({
  version: z.number(),
  mode: z.enum(['block', 'redirect']),
  migration_note: z.string().nullable(),
});
export type RevokedVersion = z.infer<typeof revokedVersionSchema>;

export const promptConfigSchema = z.object({
  prompt_id: z.string(),
  name: z.string(),
  revision: z.number(),
  live: promptVersionSchema.nullable(),
  revoked: z.array(revokedVersionSchema),
});
export type PromptConfig = z.infer<typeof promptConfigSchema>;

/** Platform-wide switches, sent on `config.teams` under this key. */
export const GLOBAL_KEY = '_global';
export const globalConfigSchema = z.object({
  id: z.literal(GLOBAL_KEY),
  revision: z.number(),
  cache_epoch: z.number(),
});
export type GlobalConfig = z.infer<typeof globalConfigSchema>;

export const HOOK_DEFAULTS = {
  routing: { default: 'cheapest', routes: {} } satisfies Routing,
  rpm: 600,
  budgetInr: 25,
} as const;

export const DEFAULT_CACHE = { enabled: true, ttl_s: 3600, threshold: 0.9 } as const;
