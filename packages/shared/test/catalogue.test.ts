import { describe, expect, it } from 'vitest';
import { BUILT_IN, Catalogue, findModel, type ModelInfo, MODELS, type ProviderInfo } from '../src/index.ts';

const provider = (over: Partial<ProviderInfo> = {}): ProviderInfo => ({ id: 'acme', name: 'Acme', kind: 'openai_compatible', access: 'chosen', enabled: true, ...over });
const model = (over: Partial<ModelInfo> = {}): ModelInfo => ({ ...(findModel('gpt-6-luna') as ModelInfo), id: 'acme-small', provider: 'acme', ...over });

describe('the built-in catalogue', () => {
  it('has the models of the code, OpenAI and Anthropic in that order, and never offers the mock to a policy', () => {
    expect(BUILT_IN.models).toEqual(MODELS);
    expect(BUILT_IN.providers.map((p) => p.id)).toEqual(['openai', 'anthropic']);
    expect(BUILT_IN.policyModels.map((m) => m.id)).toEqual(['gpt-6-luna', 'claude-haiku-5-5', 'gpt-6-sol', 'claude-sonnet-5-6']);
    expect(BUILT_IN.find('mock-small')?.provider).toBe('mock');
    expect(BUILT_IN.find('gpt-99')).toBeUndefined();
  });
  it('null means the built-in providers, a list means exactly that list', () => {
    expect(['openai', 'anthropic'].map((p) => BUILT_IN.mayUse(null, p))).toEqual([true, true]);
    expect(['openai', 'anthropic'].map((p) => BUILT_IN.mayUse(['anthropic'], p))).toEqual([false, true]);
    expect(BUILT_IN.chaosProviders(null)).toEqual(['openai', 'anthropic']);
    expect(BUILT_IN.openProviders).toEqual(['openai', 'anthropic']);
  });
});

describe('a catalogue with added providers', () => {
  it('a chosen provider is only for the teams that list it, an open one is for all', () => {
    const c = new Catalogue([provider(), provider({ id: 'open', access: 'all' })], [model(), model({ id: 'open-1', provider: 'open' })]);
    expect(['openai', 'acme', 'open'].map((p) => c.mayUse(null, p))).toEqual([true, false, true]);
    expect(['openai', 'acme', 'open'].map((p) => c.mayUse(['acme'], p))).toEqual([false, true, false]);
    expect(c.openProviders).toEqual(['openai', 'anthropic', 'open']);
    // The graders' names always work, whatever the team may use.
    expect(c.chaosProviders(['acme'])).toEqual(['openai', 'anthropic', 'open', 'acme']);
    expect(c.policyModels.map((m) => m.id)).toContain('acme-small');
  });
  it('a provider that is off is nowhere, and neither are its models', () => {
    const c = new Catalogue([provider({ enabled: false })], [model()]);
    expect(c.find('acme-small')).toBeUndefined();
    expect(c.mayUse(['acme'], 'acme')).toBe(false);
    expect(c.chaosProviders(['acme'])).toEqual(['openai', 'anthropic']);
  });
  it('a built-in name can never be taken over', () => {
    const c = new Catalogue([provider(), provider({ id: 'openai', name: 'Fake' })], [model({ id: 'gpt-6-luna' }), model({ id: 'x', provider: 'openai' })]);
    expect(c.find('gpt-6-luna')?.provider).toBe('openai');
    expect(c.find('x')).toBeUndefined();
    expect(c.providers.filter((p) => p.id === 'openai').map((p) => p.name)).toEqual(['OpenAI']);
  });
});
