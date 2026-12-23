import type { NewTopic } from '@confluentinc/kafka-javascript';
import { CONFIG_TOPICS, envNum, envStr, TOPICS } from '@tomato/shared';
import { RdKafka } from './client.ts';

const DAY = 86_400_000;

/**
 * Partition counts are fixed up front because adding partitions later would move teams to other
 * partitions and break per-team ordering. Retention is limited by size as well as by age so that a
 * small demo disk cannot fill up.
 */
export function topicSpecs(): NewTopic[] {
  const rf = envNum('KAFKA_REPLICATION_FACTOR', 1);
  const partitions = envNum('KAFKA_PARTITIONS', 12);
  const maxBytes = String(envNum('KAFKA_RETENTION_BYTES_PER_PARTITION', 128 * 1024 * 1024));
  const stream = (topic: string, days: number, n = partitions): NewTopic => ({
    topic,
    num_partitions: n,
    replication_factor: rf,
    config: { 'cleanup.policy': 'delete', 'retention.ms': String(days * DAY), 'retention.bytes': maxBytes, 'segment.bytes': String(16 * 1024 * 1024) },
  });
  return [
    stream(TOPICS.usage, 7),
    stream(TOPICS.traces, 7),
    stream(TOPICS.usageRetry, 7, 1),
    stream(TOPICS.tracesRetry, 7, 1),
    stream(TOPICS.usageDlq, 30, 1),
    stream(TOPICS.tracesDlq, 30, 1),
    ...CONFIG_TOPICS.map(
      (topic): NewTopic => ({
        topic,
        num_partitions: 1,
        replication_factor: rf,
        // Only closed segments are compacted, so segments are closed every 10 minutes.
        config: { 'cleanup.policy': 'compact', 'segment.ms': '600000', 'min.cleanable.dirty.ratio': '0.1' },
      }),
    ),
  ];
}

/** Creates whatever is missing. Safe to run on every deploy. */
export async function ensureTopics(): Promise<string[]> {
  const admin = RdKafka.AdminClient.create({ 'bootstrap.servers': envStr('KAFKA_BROKERS') });
  try {
    const existing = await new Promise<string[]>((res, rej) =>
      admin.listTopics({ timeout: 15_000 }, (e, t) => (e ? rej(new Error(e.message)) : res(t))),
    );
    const missing = topicSpecs().filter((s) => !existing.includes(s.topic));
    for (const spec of missing) {
      await new Promise<void>((res, rej) =>
        admin.createTopic(spec, 15_000, (e) => (e && !/already exists/i.test(e.message) ? rej(new Error(`${spec.topic}: ${e.message}`)) : res())),
      );
    }
    return missing.map((m) => m.topic);
  } finally {
    admin.disconnect();
  }
}

// The file name is checked, not `import.meta.url`: inside an app bundle that would be the app itself.
if (/[\\/]topics\.(ts|js)$/.test(process.argv[1] ?? '')) {
  const created = await ensureTopics();
  console.log(created.length ? `Created topics: ${created.join(', ')}` : 'All topics exist.');
  process.exit(0);
}
