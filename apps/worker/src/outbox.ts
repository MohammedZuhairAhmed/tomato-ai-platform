import { schema } from '@tomato/db';
import { asc, inArray, isNull, sql } from '@tomato/db';
import type { Deps } from './deps.ts';
import { metrics, published } from './metrics.ts';

const { configOutbox } = schema;
type OutboxRow = typeof configOutbox.$inferSelect;

/** Arbitrary numbers, unique per job, for Postgres advisory locks. */
export const LOCKS = { outbox: 710_001, maintenance: 710_002 } as const;
const BATCH = 200;

/**
 * Publishes the oldest unpublished rows. Returns true when there was work.
 *
 * Order per key: one relay is active at a time, guarded by an advisory lock. FOR UPDATE SKIP LOCKED
 * would let a second relay take row 2 of a team while the first still holds row 1, and publish them
 * the wrong way round. One relay is far more than fast enough for configuration changes, and if it
 * dies Postgres frees the lock with its connection, so another instance takes over at once.
 *
 * Row ids are handed out before commit, but two changes to the same key cannot overtake each other:
 * the control plane locks the team or prompt row before it writes the outbox row.
 *
 * At least once: a crash after the acknowledgement but before the commit publishes a row again.
 * Consumers drop repeats by revision or event id.
 */
export async function relayOutbox(d: Deps): Promise<boolean> {
  const { rows, failure } = await d.db.transaction(async (tx) => {
    const lock = await tx.execute<{ ok: boolean }>(sql`select pg_try_advisory_xact_lock(${LOCKS.outbox}) as ok`);
    if (!lock.rows[0]?.ok) return { rows: [], failure: null };
    const rows = await tx.select().from(configOutbox).where(isNull(configOutbox.publishedAt)).orderBy(asc(configOutbox.id)).limit(BATCH);
    if (rows.length === 0) return { rows, failure: null };
    const { sent, failure } = await publishInOrder(rows, async (r) => {
      await d.producer.send(r.topic, r.key, r.payload);
      published(r.topic);
    });
    if (sent.length) await tx.update(configOutbox).set({ publishedAt: sql`now()` }).where(inArray(configOutbox.id, sent));
    metrics.events.inc({ role: 'outbox', result: 'published' }, sent.length);
    return { rows, failure };
  });
  // Thrown only after the commit, so rows that did get through are not published twice.
  if (failure) throw failure;
  return rows.length > 0;
}

/**
 * Keys in parallel, rows of one key one after the other. After a failure the rest of that key
 * waits: sending row 2 without row 1 would let an old limit overwrite a new one later.
 */
export async function publishInOrder(
  rows: OutboxRow[],
  send: (r: OutboxRow) => Promise<void>,
): Promise<{ sent: number[]; failure: Error | null }> {
  const byKey = new Map<string, OutboxRow[]>();
  for (const r of rows) {
    const key = `${r.topic}\n${r.key}`;
    byKey.set(key, [...(byKey.get(key) ?? []), r]);
  }
  const sent: number[] = [];
  let failure: Error | null = null;
  await Promise.all(
    [...byKey.values()].map(async (group) => {
      try {
        for (const r of group) {
          await send(r);
          sent.push(r.id);
        }
      } catch (e) {
        failure = e as Error;
      }
    }),
  );
  return { sent, failure };
}
