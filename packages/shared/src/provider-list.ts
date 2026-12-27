import type { ModelCaps, ModelInfo } from './catalogue.ts';

/**
 * The providers an admin can add, with their models and prices. Companies that call themselves
 * compatible with OpenAI still differ in small ways, and an address in our own code cannot be a trap.
 * Addresses, prices and differences were read on the companies' own pages on 27 December 2026.
 * OpenAI and Anthropic are built in, see catalogue.ts.
 */

/** How a company differs from OpenAI's Chat Completions format. */
export interface ProviderQuirks {
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
  /** Answers 400 to messages[].name. */
  dropMessageNames?: boolean;
  /** Optional fields that its pages do not name. One that refuses unknown fields would refuse the whole request. */
  drop?: readonly ('seed' | 'parallel_tool_calls')[];
}

export interface ListedModel {
  /** The name callers use. */
  id: string;
  upstreamId: string;
  /** Our own estimates, like for the built-in models. */
  qualityRank: number;
  defaultTtfbMs: number;
  /** USD per million tokens. */
  usd: ModelInfo['usd'];
  caps: ModelCaps;
  /** Sent with every request to this model. */
  always?: Readonly<Record<string, unknown>>;
}

export interface ListedProvider {
  id: string;
  name: string;
  baseUrl: string;
  quirks: ProviderQuirks;
  /** Where the address and the prices were read, and when. */
  source: { url: string; checkedOn: string };
  models: readonly ListedModel[];
}

const full: ModelCaps = { sampling: true, stop: true, forcedToolChoice: true, alwaysThinks: false, tools: true, jsonSchema: true };

export const PROVIDER_LIST: readonly ListedProvider[] = [
  {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    // These models cannot call several tools at once.
    quirks: { maxTokensField: 'max_completion_tokens', dropMessageNames: true, drop: ['parallel_tool_calls'] },
    source: { url: 'https://console.groq.com/docs/models', checkedOn: '2026-12-27' },
    // Cached input costs half. A JSON schema works neither with streaming nor with tools, so it counts as missing.
    // Their thinking cannot be switched off, only kept short and out of the answer.
    models: [
      {
        id: 'gpt-oss-20b', upstreamId: 'openai/gpt-oss-20b', qualityRank: 35, defaultTtfbMs: 350,
        usd: { input: 0.17, cached: 0.085, cacheWrite: 0.17, output: 0.36 },
        caps: { ...full, alwaysThinks: true, jsonSchema: false }, always: { reasoning_effort: 'low', include_reasoning: false },
      },
      {
        id: 'gpt-oss-120b', upstreamId: 'openai/gpt-oss-120b', qualityRank: 55, defaultTtfbMs: 450,
        usd: { input: 0.33, cached: 0.165, cacheWrite: 0.33, output: 0.71 },
        caps: { ...full, alwaysThinks: true, jsonSchema: false }, always: { reasoning_effort: 'low', include_reasoning: false },
      },
    ],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    // A public preview. Mistral's own format calls the seed random_seed, and says nothing about it here.
    baseUrl: 'https://api.mistral.ai/openai/v1',
    quirks: { maxTokensField: 'max_tokens', drop: ['seed'] },
    source: { url: 'https://docs.mistral.ai/inference/pricing', checkedOn: '2026-12-27' },
    models: [
      {
        id: 'mistral-small-4', upstreamId: 'mistral-small-2603', qualityRank: 45, defaultTtfbMs: 500,
        // No price for cached input is given, so it counts like any other.
        usd: { input: 0.15, cached: 0.15, cacheWrite: 0.15, output: 0.6 },
        // With reasoning on, the content is a list of parts and not a text.
        caps: full, always: { reasoning_effort: 'none' },
      },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    quirks: { maxTokensField: 'max_tokens', drop: ['seed'] },
    source: { url: 'https://api-docs.deepseek.com/quick_start/pricing/', checkedOn: '2026-12-27' },
    // The prices at peak hours. Off-peak costs half, and a rate card has one price per model. They think
    // unless told not to, and then refuse a forced tool call. They have no JSON schema mode.
    models: [
      {
        id: 'deepseek-flash', upstreamId: 'deepseek-flash', qualityRank: 50, defaultTtfbMs: 700,
        usd: { input: 0.3, cached: 0.006, cacheWrite: 0.3, output: 1.2 },
        caps: { ...full, jsonSchema: false }, always: { thinking: { type: 'disabled' } },
      },
      {
        id: 'deepseek-v4-pro', upstreamId: 'deepseek-v4-pro', qualityRank: 75, defaultTtfbMs: 1000,
        usd: { input: 1.32, cached: 0.044, cacheWrite: 1.32, output: 3.96 },
        caps: { ...full, jsonSchema: false }, always: { thinking: { type: 'disabled' } },
      },
    ],
  },
];

export const listedProvider = (id: string): ListedProvider | undefined => PROVIDER_LIST.find((p) => p.id === id);
export const listedModel = (provider: string, id: string): ListedModel | undefined => listedProvider(provider)?.models.find((m) => m.id === id);
