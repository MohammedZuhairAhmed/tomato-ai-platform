import { z } from 'zod';
import { Catalogue, type ModelInfo } from './catalogue.ts';
import { envBool } from './env.ts';
import { sha256 } from './ids.ts';
import { listedModel, listedProvider } from './provider-list.ts';

/** What an admin can set for a provider that speaks the OpenAI format. */
export const providerSettingsSchema = z.object({
  /** Servers take one of the two names for the output limit, and many refuse the other. */
  max_tokens_field: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
});
export type ProviderSettings = z.infer<typeof providerSettingsSchema>;

export const modelCapsSchema = z.object({
  sampling: z.boolean(),
  stop: z.boolean(),
  forcedToolChoice: z.boolean(),
  alwaysThinks: z.boolean(),
  tools: z.boolean(),
  jsonSchema: z.boolean(),
  reasoningEffort: z.boolean().optional(),
  reasoningOff: z.boolean().optional(),
});

/** One test call of the check, in plain words. */
export const checkStepSchema = z.object({ step: z.string(), ok: z.boolean(), detail: z.string() });
export const checkResultSchema = z.object({
  ok: z.boolean(),
  steps: z.array(checkStepSchema),
  /** What was tested. A model can only be switched on while this still matches its settings. */
  fingerprint: z.string().optional(),
});
export type CheckStep = z.infer<typeof checkStepSchema>;
export type CheckResult = z.infer<typeof checkResultSchema>;

/**
 * The message on `config.providers`. A key is only named here. Its sealed text stays in Postgres, so
 * there is one copy of it and removing the key really removes it.
 */
export const providerConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['builtin', 'openai_compatible']),
  base_url: z.string().nullable(),
  access: z.enum(['chosen', 'all']),
  enabled: z.boolean(),
  settings: providerSettingsSchema,
  revision: z.number(),
  deleted: z.boolean(),
  models: z.array(
    z.object({
      id: z.string(),
      upstream_id: z.string(),
      quality_rank: z.number(),
      default_ttfb_ms: z.number(),
      caps: modelCapsSchema,
      enabled: z.boolean(),
    }),
  ),
  keys: z.array(z.object({ id: z.string(), label: z.string(), org: z.string(), position: z.number(), enabled: z.boolean() })),
});
export type ProviderConfig = z.infer<typeof providerConfigSchema>;
export type ProviderKeyRef = ProviderConfig['keys'][number];

/** Providers whose address an admin typed in. Only the test setup has them. */
export const customProviders = (): boolean => envBool('CUSTOM_PROVIDERS');
/** Whether anything may be sent to it at all. */
export const isAllowedProvider = (p: Pick<ProviderConfig, 'id' | 'kind'>): boolean => p.kind === 'builtin' || listedProvider(p.id) !== undefined || customProviders();

/**
 * For a provider of the list the code says where it is, what its models are called there and what they
 * can do, whatever a row or a message says. So a changed row can never send a key to another address.
 */
export function withList(p: ProviderConfig): ProviderConfig {
  if (!isAllowedProvider(p)) return { ...p, enabled: false };
  const l = p.kind === 'builtin' ? undefined : listedProvider(p.id);
  if (!l) return p;
  return {
    ...p, name: l.name, base_url: l.baseUrl, settings: { max_tokens_field: l.quirks.maxTokensField },
    models: p.models.map((m) => {
      const own = listedModel(p.id, m.id);
      return own ? { ...m, upstream_id: own.upstreamId, caps: own.caps } : { ...m, enabled: false };
    }),
  };
}

/** Everything that can be used right now, from the providers of the configuration. */
export function catalogueFrom(providers: readonly ProviderConfig[]): Catalogue {
  const live = providers.filter((p) => !p.deleted);
  return new Catalogue(
    live.map(({ id, name, kind, access, enabled }) => ({ id, name, kind, access, enabled })),
    live.flatMap((p) => p.models.filter((m) => m.enabled).map((m) => toModelInfo(p.id, m))),
  );
}

/** Everything a check depends on. If any of it changes, the last check says nothing any more. */
export function checkFingerprint(p: Pick<ProviderConfig, 'id' | 'base_url' | 'settings'>, m: Pick<ProviderConfig['models'][number], 'id' | 'upstream_id' | 'caps'>): string {
  const listed = listedProvider(p.id);
  const own = listedModel(p.id, m.id);
  if (listed && own) return sha256(JSON.stringify(['list', listed.baseUrl, listed.quirks, own.upstreamId, own.caps, own.always ?? null])).slice(0, 16);
  const caps = Object.entries(m.caps).filter(([, on]) => on).map(([name]) => name).sort();
  return sha256(JSON.stringify([p.base_url, p.settings.max_tokens_field ?? 'max_tokens', m.upstream_id, caps])).slice(0, 16);
}

export const toModelInfo = (provider: string, m: ProviderConfig['models'][number]): ModelInfo => ({
  id: m.id, upstreamId: m.upstream_id, provider, qualityRank: m.quality_rank, defaultTtfbMs: m.default_ttfb_ms, caps: m.caps,
  ...(listedModel(provider, m.id)?.always ? { always: listedModel(provider, m.id)?.always } : {}),
  // Never read: the price of an added model is only in the rate card.
  usd: { input: 0, cached: 0, cacheWrite: 0, output: 0 },
});
