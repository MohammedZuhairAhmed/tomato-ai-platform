import 'server-only';
import { type ClickHouseClient, createClickHouse } from '@tomato/analytics';
import { createDb, type Db } from '@tomato/db';
import { createRedis, type Redis } from '@tomato/redis';
import { Queue } from 'bullmq';

/**
 * One connection pool per process, made on first use so that `next build` needs no database.
 * They hang off globalThis because the dev server reloads modules and would leak a pool each time.
 */
interface Clients {
  db?: Db;
  redis?: Redis;
  ch?: ClickHouseClient;
  evals?: Queue<{ run_id: string }>;
}
const g = globalThis as unknown as { tomatoAdmin?: Clients };
g.tomatoAdmin ??= {};
const c = g.tomatoAdmin;

export const db = (): Db => (c.db ??= createDb({ name: 'admin' }).db);
export const ch = (): ClickHouseClient => (c.ch ??= createClickHouse());

/** Unlike the gateway, a page may wait a moment for the first connection instead of failing at once. */
export const redis = (): Redis =>
  (c.redis ??= createRedis({ enableOfflineQueue: true, maxRetriesPerRequest: 1, timeoutMs: 1500 }));

/** `skipWaitingForReady` makes adding a job fail fast, not hang, when Redis is down. */
export const evalQueue = (): Queue<{ run_id: string }> =>
  (c.evals ??= new Queue<{ run_id: string }>('evals', {
    connection: createRedis({ enableOfflineQueue: true, maxRetriesPerRequest: 1, timeoutMs: 3000 }),
    skipWaitingForReady: true,
  }));
