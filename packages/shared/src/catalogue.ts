/**
 * Model table. IDs, prices and restrictions were read from the providers' own pages on
 * 23 Dec 2026 (see docs/DECISIONS.md). Prices here only seed the first rate card: the live
 * prices are rows in `rate_cards`.
 */
/** The id of a provider. `openai` and `anthropic` are built in, an admin can add more. */
export type ProviderName = string;

export interface ModelCaps {
  /** Accepts temperature / top_p. Current Claude models reject them with a 400. */
  sampling: boolean;
  /** Accepts stop sequences. Where it does not, the gateway cuts the text itself. */
  stop: boolean;
  /** Accepts a forced tool call. Claude Sonnet 5.6 only accepts auto or none. */
  forcedToolChoice: boolean;
  /** Always thinks before answering, and the thinking counts against max_tokens. */
  alwaysThinks: boolean;
  /** Accepts function tools. A request with tools only goes to models that do. */
  tools: boolean;
  /** Accepts a JSON schema for the answer. */
  jsonSchema: boolean;
  /** Accepts reasoning_effort. Only looked at for added providers. */
  reasoningEffort?: boolean;
  /** Has to be told not to reason, or it refuses tools and temperature: GPT-6 behind an added provider. */
  reasoningOff?: boolean;
}

export interface ModelInfo {
  /** The name callers use. */
  id: string;
  /** The name the provider uses, when it is another one. */
  upstreamId?: string;
  provider: ProviderName;
  /** Higher is better. Used by the `best_quality` policy. */
  qualityRank: number;
  /** Used by `fastest` until real latency samples exist. */
  defaultTtfbMs: number;
  usd: { input: number; cached: number; cacheWrite: number; output: number };
  /** Some models charge more for the whole request above a prompt size. */
  longPrompt?: { overTokens: number; usd: { input: number; cached: number; cacheWrite: number; output: number } };
  caps: ModelCaps;
  /** Sent with every request to this model. Only for providers of the list. */
  always?: Readonly<Record<string, unknown>>;
}

export const MODELS: readonly ModelInfo[] = [
  {
    id: 'gpt-6-luna',
    provider: 'openai',
    qualityRank: 40,
    defaultTtfbMs: 450,
    usd: { input: 0.1, cached: 0.01, cacheWrite: 0.1, output: 0.5 },
    longPrompt: { overTokens: 272_000, usd: { input: 0.2, cached: 0.02, cacheWrite: 0.2, output: 0.75 } },
    caps: { stop: false, sampling: true, forcedToolChoice: true, alwaysThinks: false, tools: true, jsonSchema: true },
  },
  {
    id: 'claude-haiku-5-5',
    provider: 'anthropic',
    qualityRank: 45,
    defaultTtfbMs: 500,
    usd: { input: 0.1, cached: 0.01, cacheWrite: 0.125, output: 0.5 },
    longPrompt: { overTokens: 100_000, usd: { input: 0.5, cached: 0.05, cacheWrite: 0.625, output: 2.5 } },
    caps: { stop: true, sampling: false, forcedToolChoice: true, alwaysThinks: false, tools: true, jsonSchema: true },
  },
  {
    id: 'gpt-6-sol',
    provider: 'openai',
    qualityRank: 85,
    defaultTtfbMs: 900,
    usd: { input: 2, cached: 0.2, cacheWrite: 2, output: 10 },
    caps: { stop: false, sampling: true, forcedToolChoice: true, alwaysThinks: false, tools: true, jsonSchema: true },
  },
  {
    id: 'claude-sonnet-5-6',
    provider: 'anthropic',
    qualityRank: 90,
    defaultTtfbMs: 1100,
    usd: { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 },
    caps: { stop: true, sampling: false, forcedToolChoice: false, alwaysThinks: true, tools: true, jsonSchema: true },
  },
  // Only registered when MOCK_PROVIDER_ENABLED=true (tests, load tests, offline demos).
  {
    id: 'mock-small',
    provider: 'mock',
    qualityRank: 1,
    defaultTtfbMs: 5000,
    usd: { input: 0.1, cached: 0.01, cacheWrite: 0.1, output: 0.5 },
    caps: { stop: true, sampling: true, forcedToolChoice: true, alwaysThinks: false, tools: true, jsonSchema: true },
  },
];

export const EMBEDDING_MODEL = { id: 'text-embedding-3-small', provider: 'openai', dims: 1536, usdPerM: 0.02 } as const;

const BY_ID = new Map(MODELS.map((m) => [m.id, m]));
export const findModel = (id: string): ModelInfo | undefined => BY_ID.get(id);

export interface ProviderInfo {
  id: string;
  name: string;
  kind: 'builtin' | 'openai_compatible';
  /** `all`: every team without a list of its own. `chosen`: only teams that list it. */
  access: 'chosen' | 'all';
  enabled: boolean;
}

export const BUILT_IN_PROVIDERS: readonly ProviderInfo[] = [
  { id: 'openai', name: 'OpenAI', kind: 'builtin', access: 'all', enabled: true },
  { id: 'anthropic', name: 'Anthropic', kind: 'builtin', access: 'all', enabled: true },
];

/**
 * Every provider and model that can be used right now: the built-in ones plus those from the
 * configuration. It never changes. A change makes a new one, so a request that reads it once sees one
 * consistent list from start to end.
 */
export class Catalogue {
  /** Built-in first, then the added ones in the order they were added. Only those that are switched on. */
  readonly providers: readonly ProviderInfo[];
  readonly models: readonly ModelInfo[];
  /** Models a policy may choose from. The mock is only ever used when it is asked for by name. */
  readonly policyModels: readonly ModelInfo[];
  /** Open to every team. What GET /api/eval/providers returns. */
  readonly openProviders: readonly string[];
  private readonly byId: ReadonlyMap<string, ModelInfo>;
  private readonly open: ReadonlySet<string>;
  private readonly on: ReadonlySet<string>;

  constructor(addedProviders: readonly ProviderInfo[] = [], addedModels: readonly ModelInfo[] = []) {
    const builtIn = new Set(BUILT_IN_PROVIDERS.map((p) => p.id));
    const added = addedProviders.filter((p) => p.enabled && p.kind !== 'builtin' && !builtIn.has(p.id) && p.id !== 'mock');
    const addedIds = new Set(added.map((p) => p.id));
    this.providers = [...BUILT_IN_PROVIDERS, ...added];
    this.models = [...MODELS, ...addedModels.filter((m) => addedIds.has(m.provider) && !BY_ID.has(m.id))];
    this.policyModels = this.models.filter((m) => m.provider !== 'mock');
    this.openProviders = this.providers.filter((p) => p.access === 'all').map((p) => p.id);
    this.byId = new Map(this.models.map((m) => [m.id, m]));
    this.open = new Set(this.openProviders);
    this.on = new Set(this.providers.map((p) => p.id));
  }

  find = (id: string): ModelInfo | undefined => this.byId.get(id);

  /** `allowed` is the team's own list. Null means every provider that is open to all teams. */
  mayUse(allowed: readonly string[] | null, provider: string): boolean {
    return allowed === null ? this.open.has(provider) : this.on.has(provider) && allowed.includes(provider);
  }

  /** Names the chaos header accepts from a team: the public ones, and what this team may use. */
  chaosProviders(allowed: readonly string[] | null): string[] {
    return [...this.openProviders, ...this.providers.map((p) => p.id).filter((p) => !this.open.has(p) && this.mayUse(allowed, p))];
  }
}

export const BUILT_IN = new Catalogue();
