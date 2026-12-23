import { collectDefaultMetrics, Counter, Gauge, Registry } from 'prom-client';

export const registry = new Registry();
collectDefaultMetrics({ register: registry });
const registers = [registry];

export const metrics = {
  batches: new Counter({ name: 'worker_batches_total', help: 'Batches committed', labelNames: ['role'], registers }),
  events: new Counter({ name: 'worker_events_total', help: 'Messages handled, by result', labelNames: ['role', 'result'], registers }),
  errors: new Counter({ name: 'worker_errors_total', help: 'Failed rounds that will be tried again', labelNames: ['role'], registers }),
  dlq: new Counter({ name: 'worker_dlq_total', help: 'Messages sent to a dead letter topic', labelNames: ['topic'], registers }),
  /** Age of the newest event in the last batch: how far behind the consumer is, in seconds. */
  lag: new Gauge({ name: 'worker_event_lag_seconds', help: 'Age of the last event when it was committed', labelNames: ['role'], registers }),
  outboxPending: new Gauge({ name: 'worker_outbox_pending', help: 'Outbox rows not yet published', registers }),
  outboxAge: new Gauge({ name: 'worker_outbox_oldest_seconds', help: 'Age of the oldest unpublished outbox row', registers }),
  lastPublish: new Gauge({ name: 'worker_last_publish_timestamp_seconds', help: 'Last message acknowledged by Kafka', labelNames: ['topic'], registers }),
  rollovers: new Counter({ name: 'worker_rollovers_total', help: 'Budget periods closed', registers }),
};

export const published = (topic: string): void => metrics.lastPublish.set({ topic }, Date.now() / 1000);
