import { type Executor, schema } from '@tomato/db';
import type { Incoming } from '@tomato/kafka';
import { eq, sql } from '@tomato/db';

const { consumerOffsets } = schema;

/*
 * All consumers of the worker keep their position in Postgres instead of committing it to Kafka. The
 * budget consumers need that, because the position must be saved in the same transaction as the money.
 * The trace sink follows the same rule so that there is one place to look and one behaviour to know.
 */

/**
 * A plain overwrite, even if the number goes down. After a rebalance a slow worker may write an older
 * offset: that only replays messages, and repeats are dropped. Skipping ahead would lose them.
 */
export async function saveOffsets(db: Executor, group: string, batch: Incoming[]): Promise<void> {
  const next = new Map<string, typeof consumerOffsets.$inferInsert>();
  for (const m of batch) {
    next.set(`${m.topic}/${m.partition}`, { consumerGroup: group, topic: m.topic, partition: m.partition, nextOffset: m.offset + 1 });
  }
  const rows = [...next.values()].sort((a, b) => a.partition - b.partition);
  if (rows.length === 0) return;
  await db
    .insert(consumerOffsets)
    .values(rows)
    .onConflictDoUpdate({
      target: [consumerOffsets.consumerGroup, consumerOffsets.topic, consumerOffsets.partition],
      set: { nextOffset: sql`excluded.next_offset`, updatedAt: sql`now()` },
    });
}

/** Null for a partition never read before, which means: start at the beginning. */
export async function loadOffsets(db: Executor, group: string, parts: { topic: string; partition: number }[]): Promise<(number | null)[]> {
  const rows = await db.select().from(consumerOffsets).where(eq(consumerOffsets.consumerGroup, group));
  return parts.map((p) => rows.find((r) => r.topic === p.topic && r.partition === p.partition)?.nextOffset ?? null);
}
