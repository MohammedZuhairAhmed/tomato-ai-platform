import { envNum, envStr } from '@tomato/shared';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.ts';

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Executor = Db | Tx;

export interface DbOptions {
  max?: number;
  /** How long to wait for a free or new connection before failing. */
  connectTimeoutMs?: number;
  statementTimeoutMs?: number;
  name?: string;
  /** Unused connections are closed after this time. A hot path keeps them, because opening one takes a while. */
  idleTimeoutMs?: number;
}

export function createDb(opts: DbOptions = {}): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({
    connectionString: envStr('DATABASE_URL'),
    max: opts.max ?? envNum('PG_POOL_MAX', 10),
    connectionTimeoutMillis: opts.connectTimeoutMs ?? 3000,
    statement_timeout: opts.statementTimeoutMs ?? 15_000,
    idleTimeoutMillis: opts.idleTimeoutMs ?? 10_000,
    application_name: opts.name ?? 'tomato',
    keepAlive: true,
    // Compiling a query takes 10 ms or more, which pays off for reports and never for queries as short as ours.
    options: '-c jit=off',
  });
  // Without these handlers a connection dropped by Postgres, idle or in the middle of a transaction,
  // would crash the process. The query that was running still fails and is handled by its caller.
  pool.on('error', () => {});
  pool.on('connect', (client) => client.on('error', () => {}));
  return { db: drizzle(pool, { schema }), pool };
}
