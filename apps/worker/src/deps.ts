import { type ClickHouseClient, createClickHouse } from '@tomato/analytics';
import { createDb, type Db } from '@tomato/db';
import { EventProducer } from '@tomato/kafka';
import { createRedis, type Redis } from '@tomato/redis';
import { envNum, TOPICS } from '@tomato/shared';
import type { ProviderUsageReport } from './reconcile.ts';

export type Topics = Record<keyof typeof TOPICS, string>;

/** Defaults are production values. Tests replace names and clocks so they can run beside a live worker. */
export interface WorkerConfig {
  topics: Topics;
  groups: { usage: string; usageRetry: string; traces: string };
  now: () => number;
  retryDelayMs: number;
  cacheMaxEntriesPerTeam: number;
  /** Entries that are compared with each other: same team, prompt, system text, route and settings. */
  cacheMaxEntriesPerScope: number;
  /** Limits the timers that scan all teams (rollover, refresh) to these teams. Tests only. */
  onlyTeams?: string[];
  /** Needs provider admin keys. Provider reconciliation is skipped without it. */
  fetchProviderUsage?: (day: string) => Promise<ProviderUsageReport[]>;
}

export const defaultConfig = (): WorkerConfig => ({
  topics: TOPICS,
  groups: { usage: 'budget-aggregator', usageRetry: 'budget-aggregator-retry', traces: 'trace-sink' },
  now: Date.now,
  retryDelayMs: 10_000,
  cacheMaxEntriesPerTeam: envNum('CACHE_MAX_ENTRIES_PER_TEAM', 50_000),
  cacheMaxEntriesPerScope: envNum('CACHE_MAX_ENTRIES_PER_SCOPE', 5000),
});

export interface Deps {
  db: Db;
  pool: ReturnType<typeof createDb>['pool'];
  redis: Redis;
  ch: ClickHouseClient;
  producer: EventProducer;
  config: WorkerConfig;
}

export function createDeps(overrides: Partial<WorkerConfig> = {}): Deps {
  const { db, pool } = createDb({ name: 'worker' });
  // The pool only listens for errors on idle connections. One that breaks in the middle of a
  // transaction, when Postgres restarts, would otherwise crash the process.
  pool.on('connect', (client) => client.on('error', () => {}));
  return {
    db,
    pool,
    redis: createRedis({ timeoutMs: 1000 }),
    ch: createClickHouse(),
    producer: new EventProducer(),
    config: { ...defaultConfig(), ...overrides },
  };
}

export async function closeDeps(d: Deps): Promise<void> {
  await d.producer.close();
  await d.ch.close();
  d.redis.disconnect();
  await d.pool.end();
}
