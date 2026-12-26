import type { ProviderName } from '@tomato/shared';
import { settings } from '../settings.ts';
import { AnthropicAdapter } from './anthropic.ts';
import { createPool, keepKeysOut } from './http.ts';
import { MockAdapter } from './mock.ts';
import { OpenAiAdapter } from './openai.ts';
import type { ProviderAdapter } from './types.ts';

export function createAdapters(): { adapters: Map<ProviderName, ProviderAdapter>; openai: OpenAiAdapter } {
  const openai = keepKeysOut(new OpenAiAdapter(createPool(settings.limits.perProvider)));
  const adapters = new Map<ProviderName, ProviderAdapter>([
    ['openai', openai],
    ['anthropic', keepKeysOut(new AnthropicAdapter(createPool(settings.limits.perProvider)))],
  ]);
  if (settings.mockProvider) adapters.set('mock', new MockAdapter());
  return { adapters, openai };
}
