import type { Socket } from 'node:net';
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
  /** How long the server may stay silent during a query. By default a little longer than the statement timeout. */
  answerTimeoutMs?: number;
  name?: string;
  /** Unused connections are closed after this time. A hot path keeps them, because opening one takes a while. */
  idleTimeoutMs?: number;
}

const STATEMENT_TIMEOUT_MS = 15_000;

/**
 * The statement timeout is kept by the server, so it does not help when the server is gone. A server
 * that is alive always answers within that time, with an error at the latest. 0 means no limit.
 */
export function answerLimit(opts: DbOptions): number {
  const statement = opts.statementTimeoutMs ?? STATEMENT_TIMEOUT_MS;
  return opts.answerTimeoutMs ?? (statement > 0 ? statement + 5000 : 0);
}

/** What this file needs of `pg` and its types leave out. */
interface ClientInternals {
  connection: { stream: Socket };
  /** False from sending a query until the server is done with it. */
  readyForQuery: boolean;
}

/**
 * Closes a connection whose server stays silent during a query. `query_timeout` of `pg` is not enough:
 * it fails the query but keeps the connection, and after a transaction Drizzle would put it back into
 * the pool with the transaction still open. A closed connection is never used again, and Postgres rolls
 * back what was not committed. Silence between two queries is normal and is left alone.
 */
function closeWhenSilent(client: pg.PoolClient, limitMs: number): void {
  const internals = client as unknown as ClientInternals;
  const { stream } = internals.connection;
  stream.on('timeout', () => {
    // Node does not start the time again by itself once it has run out.
    if (internals.readyForQuery) stream.setTimeout(limitMs);
    else stream.destroy(new Error(`Postgres did not answer for ${limitMs} ms`));
  });
  // Every byte sent or received starts the time again.
  stream.setTimeout(limitMs);
}

/**
 * Frees the place of a connection that ends while it is in use. Drizzle never gives a connection back
 * when `begin` fails on it, so each one would make the pool smaller for good.
 */
function freeWhenEnded(pool: pg.Pool): void {
  const inUse = new WeakSet<pg.PoolClient>();
  pool.on('acquire', (client) => inUse.add(client));
  pool.on('release', (_err, client) => inUse.delete(client));
  pool.on('connect', (client) => {
    client.once('end', () => {
      if (!inUse.has(client)) return;
      const release = client.release;
      // Its user may still release it later, and `pg` throws when that happens twice.
      client.release = () => {};
      release(true);
    });
  });
}

export function createDb(opts: DbOptions = {}): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({
    connectionString: envStr('DATABASE_URL'),
    max: opts.max ?? envNum('PG_POOL_MAX', 10),
    connectionTimeoutMillis: opts.connectTimeoutMs ?? 3000,
    statement_timeout: opts.statementTimeoutMs ?? STATEMENT_TIMEOUT_MS,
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
  const limitMs = answerLimit(opts);
  if (limitMs > 0) pool.on('connect', (client) => closeWhenSilent(client, limitMs));
  freeWhenEnded(pool);
  return { db: drizzle(pool, { schema }), pool };
}
