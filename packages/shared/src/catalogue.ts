/**
 * Model table. IDs, prices and restrictions were read from the providers' own pages on
 * 23 Dec 2026 (see docs/DECISIONS.md). Prices here only seed the first rate card: the live
 * prices are rows in `rate_cards`.
 */
export type ProviderName = 'openai' | 'anthropic' | 'mock';

export interface ModelCaps {
  /** Accepts temperature / top_p. Current Claude models reject them with a 400. */
  sampling: boolean;
  /** Accepts stop sequences. Where it does not, the gateway cuts the text itself. */
  stop: boolean;
  /** Accepts a forced tool call. Claude Sonnet 5.6 only accepts auto or none. */
  forcedToolChoice: boolean;
  /** Always thinks before answering, and the thinking counts against max_tokens. */
  alwaysThinks: boolean;
}

export interface ModelInfo {
  id: string;
  provider: ProviderName;
  /** Higher is better. Used by the `best_quality` policy. */
  qualityRank: number;
  /** Used by `fastest` until real latency samples exist. */
  defaultTtfbMs: number;
  usd: { input: number; cached: number; cacheWrite: number; output: number };
  /** Some models charge more for the whole request above a prompt size. */
  longPrompt?: { overTokens: number; usd: { input: number; cached: number; cacheWrite: number; output: number } };
  caps: ModelCaps;
}

export const MODELS: readonly ModelInfo[] = [
  {
    id: 'gpt-6-luna',
    provider: 'openai',
    qualityRank: 40,
    defaultTtfbMs: 450,
    usd: { input: 0.1, cached: 0.01, cacheWrite: 0.1, output: 0.5 },
    longPrompt: { overTokens: 272_000, usd: { input: 0.2, cached: 0.02, cacheWrite: 0.2, output: 0.75 } },
    caps: { stop: false, sampling: true, forcedToolChoice: true, alwaysThinks: false },
  },
  {
    id: 'claude-haiku-5-5',
    provider: 'anthropic',
    qualityRank: 45,
    defaultTtfbMs: 500,
    usd: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 },
    longPrompt: { overTokens: 100_000, usd: { input: 0.5, cached: 0.05, cacheWrite: 0.625, output: 2.5 } },
    caps: { stop: true, sampling: false, forcedToolChoice: true, alwaysThinks: false },
  },
  {
    id: 'gpt-6-sol',
    provider: 'openai',
    qualityRank: 85,
    defaultTtfbMs: 900,
    usd: { input: 2, cached: 0.2, cacheWrite: 2, output: 10 },
    caps: { stop: false, sampling: true, forcedToolChoice: true, alwaysThinks: false },
  },
  {
    id: 'claude-sonnet-5-6',
    provider: 'anthropic',
    qualityRank: 90,
    defaultTtfbMs: 1100,
    usd: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 },
    caps: { stop: true, sampling: false, forcedToolChoice: false, alwaysThinks: true },
  },
  // Only registered when MOCK_PROVIDER_ENABLED=true (tests, load tests, offline demos).
  {
    id: 'mock-small',
    provider: 'mock',
    qualityRank: 1,
    defaultTtfbMs: 5000,
    usd: { input: 0.1, cached: 0.01, cacheWrite: 0.1, output: 0.5 },
    caps: { stop: true, sampling: true, forcedToolChoice: true, alwaysThinks: false },
  },
];

export const EMBEDDING_MODEL = { id: 'text-embedding-3-small', provider: 'openai', dims: 1536, usdPerM: 0.02 } as const;

const BY_ID = new Map(MODELS.map((m) => [m.id, m]));
export const findModel = (id: string): ModelInfo | undefined => BY_ID.get(id);
