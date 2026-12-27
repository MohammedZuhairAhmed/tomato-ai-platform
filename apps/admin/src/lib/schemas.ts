/** What each endpoint accepts. Field names are snake_case on the wire, like the gateway's. */
import { BUILT_IN_PROVIDERS, type Catalogue, BUILT_IN, cacheSettingsSchema, catalogueFrom, modelCapsSchema, piiConfigSchema, POLICIES, policyDefinitionSchema, type ProviderConfig, providerSettingsSchema, routingSchema } from '@tomato/shared';
import { Ajv } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { z } from 'zod';

const MAX_INR = 10_000_000;
const inr = z.number().min(0).max(MAX_INR);
const reason = z.string().trim().max(500);
const text = (max: number) => z.string().trim().min(1).max(max);
const version = z.number().int().positive();

/**
 * Providers and models as the database had them last. The checks below cannot wait for a database, so
 * whoever needs them up to date calls `refreshKnown` in lib/providers.ts first.
 */
let known: { ids: string[]; models: Set<string>; catalogue: Catalogue } = { ids: BUILT_IN_PROVIDERS.map((p) => p.id), models: new Set(BUILT_IN.models.map((m) => m.id)), catalogue: BUILT_IN };
export function setKnown(all: readonly ProviderConfig[]): Catalogue {
  const live = all.filter((p) => !p.deleted);
  const catalogue = catalogueFrom(all);
  const builtIn = BUILT_IN_PROVIDERS.map((p) => p.id);
  known = { ids: [...builtIn, ...live.map((p) => p.id).filter((id) => !builtIn.includes(id))], models: new Set([...BUILT_IN.models.map((m) => m.id), ...live.flatMap((p) => p.models.map((m) => m.id))]), catalogue };
  return catalogue;
}
const mock = (): string[] => (/^(1|true|yes)$/i.test(process.env.MOCK_PROVIDER_ENABLED ?? '') ? ['mock'] : []);
/** Every provider that exists, also when it is switched off. */
export const providers = (): string[] => [...known.ids, ...mock()];
export const enabledProviders = (): string[] => [...known.catalogue.providers.map((p) => p.id), ...mock()];
export const chatModels = (): string[] => known.catalogue.models.filter((m) => m.provider !== 'mock' || mock().length > 0).map((m) => m.id);
const provider = z.string().refine((p) => providers().includes(p), 'Unknown provider');

export const loginBody = z.object({ email: z.email().max(200), password: z.string().min(1).max(200) });

/** A real model name always wins over a route, so a route with that name could never be reached. */
const routing = routingSchema.superRefine((r, ctx) => {
  const names = Object.keys(r.routes);
  if (names.length > 20) ctx.addIssue({ code: 'custom', message: 'At most 20 named routes', path: ['routes'] });
  for (const n of names) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(n)) {
      ctx.addIssue({ code: 'custom', message: `"${n}": route names use a-z, 0-9, dot, dash and underscore`, path: ['routes'] });
    } else if (known.models.has(n) || (POLICIES as readonly string[]).includes(n)) {
      ctx.addIssue({ code: 'custom', message: `"${n}" is already a model or a built-in route`, path: ['routes'] });
    }
  }
});

/** Compiled here once, so a broken schema fails on save and not on every request of the team. */
const outputSchema = z.record(z.string(), z.unknown()).superRefine((s, ctx) => {
  try {
    const { $schema: draft, ...rest } = s;
    new (/20(19-09|20-12)/.test(String(draft)) ? Ajv2020 : Ajv)({ strict: false, logger: false }).compile(rest);
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: `Not a valid JSON schema: ${(e as Error).message}` });
  }
});

const topics = z.array(text(80)).max(50);
const teamName = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/, 'Use letters, digits, spaces, dot, dash or underscore (max 60)');
const rpm = z.number().int().min(0).max(100_000);
const tpm = z.number().int().positive().max(1_000_000_000).nullable();
const budgetFields = {
  period: z.enum(['daily', 'monthly']),
  limit_inr: inr.nullable(),
  limit_tokens: z.number().int().min(0).max(1e12).nullable(),
  /** The part of `limit_inr` that evals may use. */
  eval_inr: inr.nullish(),
};

export const createTeamBody = z.strictObject({
  name: teamName,
  routing: routing.default({ default: 'cheapest', routes: {} }),
  rpm: rpm.default(60),
  tpm: tpm.default(null),
  blocked_topics: topics.default([]),
  budgets: z.array(z.strictObject(budgetFields)).max(2).default([]),
});

export const patchTeamBody = z
  .strictObject({
    name: teamName,
    routing,
    rpm,
    tpm,
    max_output_tokens: z.number().int().positive().max(200_000).nullable(),
    blocked_topics: topics,
    registry_only: z.boolean(),
    pii_rehydrate: z.boolean(),
    payload_logging: z.boolean(),
    allowed_providers: z.array(provider).min(1, 'Allow at least one provider').nullable(),
    output_schema: outputSchema.nullable(),
    cache: cacheSettingsSchema,
    pii: piiConfigSchema,
    reason,
  })
  .partial()
  .refine((b) => Object.keys(b).some((k) => k !== 'reason'), 'Nothing to change');

const policyFields = { name: z.string().trim().min(1).max(64), description: z.string().trim().max(500), definition: policyDefinitionSchema };
export const createPolicyBody = z.strictObject({ ...policyFields, description: policyFields.description.default('') });
export const patchPolicyBody = z
  .strictObject({ name: policyFields.name.optional(), description: policyFields.description.optional(), definition: policyFields.definition.optional(), expected_revision: z.number().int() })
  .refine((b) => b.name !== undefined || b.description !== undefined || b.definition !== undefined, 'Nothing to change');
const shadowShare = z.number().int().min(1).max(100);
export const startShadowBody = z.strictObject({
  team_id: text(100),
  model: text(100),
  percent: shadowShare.default(5),
  daily_limit_inr: z.number().min(0.01).max(10_000).default(20),
  /** Quarter hours, so 0.25 is 15 minutes. */
  hours: z.number().min(0.25).max(168).multipleOf(0.25).default(24),
  confirm: z.literal(true, 'Confirm that prompts of this team go to a second company'),
});
export const estimateShadowBody = z.strictObject({ team_id: text(100), model: text(100), percent: shadowShare });
export const voteShadowBody = z.strictObject({ ticket: z.string().min(40).max(200), choice: z.enum(['left', 'right', 'same']) });
export const endSplitBody = z.strictObject({ model: z.string().min(1).max(100), expected_revision: z.number().int() });
export const previewPolicyBody = z.strictObject({ definition: policyDefinitionSchema, team_id: z.string().max(100).nullable().default(null) });

/** The value is never repeated in an error message, so every rule about it has a text of its own. */
const secret = z.string('Enter the key').trim().regex(/^[\x21-\x7e]{8,500}$/, 'A key has 8 to 500 characters and no spaces');
export const addProviderKeyBody = z.strictObject({ name: text(60), org: text(60), key: secret, paused: z.boolean().default(false) });
const caps = modelCapsSchema.partial({ forcedToolChoice: true, alwaysThinks: true }).strict();
const usd = z.number().min(0).max(10_000);
const price = z.strictObject({ input: usd, output: usd, cached: usd.optional(), cache_write: usd.optional() });
const providerFields = { name: text(60), base_url: z.string().trim().min(1).max(300), settings: providerSettingsSchema.strict() };
/** Only an id: a provider of the list. With an address: only where CUSTOM_PROVIDERS is on. */
export const createProviderBody = z.strictObject({ id: text(31), ...providerFields }).partial({ name: true, base_url: true, settings: true });
export const revisionBody = z.strictObject({ expected_revision: z.number().int() });
const teamIds = z.array(text(100)).max(500).default([]);
export const patchProviderBody = z
  .strictObject({ ...providerFields, access: z.enum(['chosen', 'all']), enabled: z.boolean(), teams: z.strictObject({ add: teamIds, remove: teamIds }) })
  .partial()
  .extend({ expected_revision: z.number().int() });
const modelFields = { upstream_id: text(200), quality_rank: z.number().int().min(1).max(100), default_ttfb_ms: z.number().int().min(1).max(60_000), caps, price };
export const createModelBody = z.strictObject({ id: text(100), ...modelFields });
export const patchModelBody = z.strictObject({ ...modelFields, enabled: z.boolean() }).partial().extend({ expected_revision: z.number().int() });

export const switchKeyBody = z.strictObject({ enabled: z.boolean() });
export const orderKeysBody = z.strictObject({ ids: z.array(z.string().max(100)).min(1).max(50), expected_revision: z.number().int() });

export const reasonBody = z.strictObject({ reason: reason.optional() });
export const createKeyBody = z.strictObject({ name: text(60), rpm: rpm.nullable().default(null) });
export const budgetBody = z.strictObject({ ...budgetFields, reason: reason.optional() });
export const topUpBody = z.strictObject({ period: budgetFields.period, amount_inr: inr.positive(), reason: reason.optional() });

const template = z.string().min(1).max(50_000);
export const createPromptBody = z.strictObject({
  name: text(80),
  description: z.string().trim().max(500).default(''),
  template,
  notes: z.string().trim().max(500).default(''),
  critical: z.boolean().default(false),
  make_live: z.boolean().default(false),
  team_id: text(100).nullish(),
});
export const describePromptBody = z.strictObject({ description: z.string().trim().max(500) });
export const addVersionBody = z.strictObject({ template, notes: z.string().trim().max(500).default('') });

const revokeFields = { mode: z.enum(['block', 'redirect']), migration_note: z.string().trim().max(1000).nullish() };
export const promoteBody = z.strictObject({
  version,
  expected_revision: z.number().int(),
  reason: reason.default(''),
  override_gate: z.boolean().default(false),
  revoke_previous: z.strictObject(revokeFields).nullish(),
});
export const rollbackBody = z.strictObject({ expected_revision: z.number().int(), reason: reason.default('') });
export const revokeBody = z.strictObject({ version, ...revokeFields, reason });
export const unrevokeBody = z.strictObject({ version, reason });

const unique = <T>(a: T[]) => new Set(a).size === a.length;
export const startRunBody = z.strictObject({
  /** Left out: the prompt's own eval pack. */
  dataset_id: text(100).optional(),
  prompt_id: text(100),
  versions: z.array(version).min(1).max(4).refine(unique, 'Versions must differ'),
  models: z
    .array(z.string().refine((m) => chatModels().includes(m), 'Unknown model'))
    .min(1)
    .max(4)
    .refine(unique, 'Models must differ'),
});

export const faultBody = z.strictObject({ provider, seconds: z.number().int().min(1).max(300) });
export const clearFaultBody = z.strictObject({ provider });
