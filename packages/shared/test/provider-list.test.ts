import { describe, expect, it } from 'vitest';
import { cleanUrl } from '../src/address.ts';
import { BUILT_IN, checkFingerprint, EMBEDDING_MODEL, listedModel, POLICIES, PROVIDER_LIST, type ProviderConfig, toModelInfo, withList } from '../src/index.ts';

const row = (over: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: 'groq', name: 'x', kind: 'openai_compatible', base_url: 'https://elsewhere.example/v1', access: 'chosen', enabled: true, settings: { max_tokens_field: 'max_tokens' }, revision: 1, deleted: false, keys: [],
  models: [{ id: 'gpt-oss-20b', upstream_id: 'other/model', quality_rank: 7, default_ttfb_ms: 9, caps: { sampling: true, stop: true, forcedToolChoice: true, alwaysThinks: false, tools: true, jsonSchema: true }, enabled: true }],
  ...over,
});

describe('the list', () => {
  const models = PROVIDER_LIST.flatMap((p) => p.models);
  it('has names that nobody else uses', () => {
    const ids = [...PROVIDER_LIST.map((p) => p.id), ...models.map((m) => m.id)];
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(BUILT_IN.find(id), id).toBeUndefined();
      expect(['auto', 'mock', 'all', 'none', 'openai', 'anthropic', EMBEDDING_MODEL.id, ...POLICIES, ...POLICIES.map((p) => p.replaceAll('_', '-'))], id).not.toContain(id);
      expect(id).toMatch(/^[a-z][a-z0-9.-]{1,99}$/);
    }
    for (const p of PROVIDER_LIST) expect(p.id).toMatch(/^[a-z][a-z0-9-]{1,30}$/);
  });
  it('has public https addresses, already in the form that is stored', () => {
    for (const p of PROVIDER_LIST) expect(cleanUrl(p.baseUrl)).toBe(p.baseUrl);
  });
  it('has a price for everything, and cached input never costs more', () => {
    for (const { id, usd } of models) {
      for (const n of Object.values(usd)) expect(n, id).toBeGreaterThan(0);
      expect(usd.cached, id).toBeLessThanOrEqual(usd.input);
    }
  });
});

describe('what the code says wins over a stored row', () => {
  it('address, format, name at the provider and abilities', () => {
    const p = withList(row());
    expect(p).toMatchObject({ name: 'Groq', base_url: 'https://api.groq.com/openai/v1', settings: { max_tokens_field: 'max_completion_tokens' }, enabled: true });
    expect(p.models[0]).toMatchObject({ upstream_id: 'openai/gpt-oss-20b', caps: listedModel('groq', 'gpt-oss-20b')?.caps, quality_rank: 7, default_ttfb_ms: 9, enabled: true });
  });
  it('a model that is not on the list is off', () => {
    const [m] = row().models;
    expect(withList(row({ models: [{ ...(m as ProviderConfig['models'][number]), id: 'smuggled' }] })).models[0]?.enabled).toBe(false);
  });
  it('a provider with an address of its own is off, unless the server allows that', () => {
    const own = row({ id: 'acme' });
    expect(withList(own)).toEqual(own);
    const before = process.env.CUSTOM_PROVIDERS;
    try {
      process.env.CUSTOM_PROVIDERS = 'false';
      expect(withList(own).enabled).toBe(false);
      expect([withList(row()).enabled, withList(row({ id: 'openai', kind: 'builtin' })).enabled]).toEqual([true, true]);
    } finally {
      process.env.CUSTOM_PROVIDERS = before;
    }
  });
  it('the extra fields travel with the model', () => {
    expect(toModelInfo('groq', withList(row()).models[0] as ProviderConfig['models'][number]).always).toEqual({ reasoning_effort: 'low', include_reasoning: false });
    expect(toModelInfo('acme', row().models[0] as ProviderConfig['models'][number])).not.toHaveProperty('always');
  });
});

describe('the fingerprint of a check', () => {
  const m = row().models[0] as ProviderConfig['models'][number];
  it('for a provider of the list depends on the list and not on the row', () => {
    expect(checkFingerprint(row(), m)).toBe(checkFingerprint(withList(row()), withList(row()).models[0] as typeof m));
    expect(checkFingerprint(row(), m)).not.toBe(checkFingerprint(row(), { ...m, id: 'gpt-oss-120b' }));
  });
  it('for any other provider is the same as before this list existed', () => {
    expect(checkFingerprint({ id: 'acme', base_url: 'https://a.example/v1', settings: {} }, { id: 'any', upstream_id: 'u', caps: m.caps })).toBe('498273f56fd7e3ee');
  });
});
