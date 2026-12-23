import type { Incoming } from '@tomato/kafka';
import { raiseAlert } from '@tomato/redis';
import { scrub } from '@tomato/shared';
import type { Deps } from './deps.ts';
import { log, traceIdOf } from './log.ts';
import { metrics, published } from './metrics.ts';

/** Redis hash with one counter per dead letter topic. Read by the dashboard. */
export const DLQ_STATS = 'stats:dlq';

/**
 * Parks a message nobody can process, with the reason and where it came from. Throws when Kafka does
 * not acknowledge it: the caller must then not move past the message.
 */
export async function sendToDlq(d: Deps, topic: string, m: Incoming, error: string, value = m.value): Promise<void> {
  const reason = scrub(error).slice(0, 300);
  await d.producer.send(topic, m.key, value, {
    ...m.headers,
    error: reason,
    source: `${m.topic}/${m.partition}/${m.offset}`,
    failed_at: new Date().toISOString(),
  });
  published(topic);
  metrics.dlq.inc({ topic });
  log('error', 'message sent to the dead letter topic', { trace_id: traceIdOf(value), topic, source: `${m.topic}/${m.partition}/${m.offset}`, error: reason });
  // The counter and the alert are for people. Redis being down must not stop the pipeline.
  await d.redis.hincrby(DLQ_STATS, topic, 1).catch(() => {});
  await raiseAlert(d.redis, { id: `dlq:${topic}`, severity: 'warning', message: `Messages are arriving in ${topic}. Latest reason: ${reason}` }).catch(() => {});
}
