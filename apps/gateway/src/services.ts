import type { Db } from '@tomato/db';
import type { LimiterScripts, Redis } from '@tomato/redis';
import { BUILT_IN, type Catalogue, type ProviderName } from '@tomato/shared';
import type { BudgetGuard } from './budget.ts';
import type { SemanticCache } from './cache/semantic.ts';
import type { ConfigStore } from './config-store.ts';
import type { EventPublisher } from './events/publisher.ts';
import type { ProviderCredentials } from './providers/credentials.ts';
import type { ProviderAdapter } from './providers/types.ts';
import type { Breakers } from './resilience/breaker.ts';
import type { LocalLimiter, RetryBudget, Slots } from './resilience/limiter.ts';
import type { LoopLag } from './resilience/loop-lag.ts';
import type { SharedState } from './resilience/shared-state.ts';
import type { ShadowRunner } from './shadow.ts';

/** Everything the steps need, created once in index.ts and passed in. */
export interface Services {
  db: Db;
  redis: Redis;
  cacheRedis: Redis;
  scripts: LimiterScripts;
  config: ConfigStore;
  budget: BudgetGuard;
  semantic: SemanticCache;
  events: EventPublisher;
  credentials: ProviderCredentials;
  adapters: Map<ProviderName, ProviderAdapter>;
  breakers: Breakers;
  shared: SharedState;
  slots: Slots;
  loopLag: LoopLag;
  localLimiter: LocalLimiter;
  retries: RetryBudget;
  /** Set right after the others, because it needs them. */
  shadow?: ShadowRunner;
}

/** Providers and models as they are right now. Before any configuration is there: the built-in ones. */
export const catalogueOf = (s: Services): Catalogue => s.config.catalogue ?? BUILT_IN;
