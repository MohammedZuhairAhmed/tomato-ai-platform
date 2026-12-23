/**
 * Creates the Kafka topics that are missing:  pnpm topics   (part of every deploy, safe to repeat)
 *
 * The workers keep their position in each topic in Postgres, in one transaction with the money. A topic
 * that had to be created again starts at 0, so an old position would skip its first messages without a
 * word. That is why the positions of a new topic are removed here. Reading a message twice is harmless.
 */
import { createDb, inArray, schema } from '@tomato/db';
import { ensureTopics } from '@tomato/kafka';

const created = await ensureTopics();
if (created.length) {
  const { db, pool } = createDb({ name: 'topics', max: 1 });
  const old = await db.delete(schema.consumerOffsets).where(inArray(schema.consumerOffsets.topic, created)).returning({ topic: schema.consumerOffsets.topic });
  await pool.end();
  if (old.length) console.log(`Forgot ${old.length} old read positions of topics that were created again.`);
}
console.log(created.length ? `Created topics: ${created.join(', ')}` : 'All topics exist.');
process.exit(0);
