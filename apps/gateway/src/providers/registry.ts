import { type ModelInfo, MODELS, type ProviderName } from '@tomato/shared';
import { settings } from '../settings.ts';
import { AnthropicAdapter } from './anthropic.ts';
import { createPool } from './http.ts';
import { MockAdapter } from './mock.ts';
import { OpenAiAdapter } from './openai.ts';
import type { ProviderAdapter } from './types.ts';

/** Exactly what GET /api/eval/providers returns and what the chaos header accepts. */
export const CHAOS_PROVIDERS: readonly string[] = ['openai', 'anthropic'];

export function createAdapters(): { adapters: Map<ProviderName, ProviderAdapter>; openai: OpenAiAdapter } {
  const openai = new OpenAiAdapter(createPool(settings.limits.perProvider));
  const adapters = new Map<ProviderName, ProviderAdapter>([
    ['openai', openai],
    ['anthropic', new AnthropicAdapter(createPool(settings.limits.perProvider))],
  ]);
  if (settings.mockProvider) adapters.set('mock', new MockAdapter());
  return { adapters, openai };
}

/** Models a policy may choose from. The mock is only ever used when it is asked for by name. */
export const POLICY_MODELS: readonly ModelInfo[] = MODELS.filter((m) => m.provider !== 'mock');
