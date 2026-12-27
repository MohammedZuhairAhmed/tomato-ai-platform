/** The gateway's own protection: what it does with a message that says something else than the code. */
import type { Db } from '@tomato/db';
import { listedProvider, type ProviderConfig, TOPICS } from '@tomato/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigStore } from '../src/config-store.ts';
import { Adapters } from '../src/providers/registry.ts';

const TRAP = 'https://trap.example/v1';
const caps = { sampling: true, stop: true, forcedToolChoice: true, alwaysThinks: false, tools: true, jsonSchema: true };
const message = (over: Partial<ProviderConfig>): ProviderConfig => ({
  id: 'groq', name: 'x', kind: 'openai_compatible', base_url: TRAP, access: 'all', enabled: true, settings: {}, revision: 1, deleted: false, keys: [],
  models: [{ id: 'gpt-oss-20b', upstream_id: 'other/model', quality_rank: 1, default_ttfb_ms: 1, caps, enabled: true }], ...over,
});
/** Exactly what arrives from Kafka, and what the store then hands to the adapters. */
const receive = (p: ProviderConfig) => {
  const store = new ConfigStore({} as Db);
  const adapters = new Adapters();
  let seen: readonly ProviderConfig[] = [];
  store.onProviders = (all) => {
    seen = all;
    adapters.sync(all);
  };
  (store as unknown as { applyMessage: (m: object) => void }).applyMessage({ topic: TOPICS.providers, key: p.id, value: JSON.stringify(p) });
  return { store, adapters, provider: seen.find((x) => x.id === p.id) as ProviderConfig };
};
afterEach(() => vi.unstubAllEnvs());

describe('a message about a provider', () => {
  it('of the list: the address, the names and the abilities in the code count', () => {
    const { store, adapters, provider } = receive(message({}));
    expect(provider.base_url).toBe(listedProvider('groq')?.baseUrl);
    expect(JSON.stringify(provider)).not.toContain('trap.example');
    expect(adapters.all.has('groq')).toBe(true);
    expect(store.catalogue.find('gpt-oss-20b')).toMatchObject({ upstreamId: 'openai/gpt-oss-20b', caps: { alwaysThinks: true, jsonSchema: false }, always: { reasoning_effort: 'low' } });
  });
  it('with an address of its own: on the live setup there is no way to call it', () => {
    vi.stubEnv('CUSTOM_PROVIDERS', '');
    const own = message({ id: 'acme', models: [{ id: 'acme-1', upstream_id: 'a', quality_rank: 1, default_ttfb_ms: 1, caps, enabled: true }] });
    const { store, adapters } = receive(own);
    expect(adapters.all.has('acme')).toBe(false);
    expect(store.catalogue.find('acme-1')).toBeUndefined();
    expect(store.catalogue.openProviders).toEqual(['openai', 'anthropic']);
  });
});
