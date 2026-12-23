import { EventProducer } from '@tomato/kafka';
import { TOPICS, type TraceEvent, type UsageEvent } from '@tomato/shared';
import { log } from '../logger.ts';
import { metrics } from '../metrics.ts';
import type { UsageSpool } from './spool.ts';

const MAX_PENDING_TRACES = 5000;

/**
 * Sends events after the response, without making it wait. Usage and traces have separate topics
 * because they have separate rules: a lost trace is a pity, a lost usage event is unbilled spend.
 */
export class EventPublisher {
  private readonly producer = new EventProducer();
  private pendingTraces = 0;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly timer: NodeJS.Timeout;
  private draining = false;
  private wasHealthy = true;

  constructor(readonly spool: UsageSpool) {
    this.timer = setInterval(() => void this.drain(), 2000);
  }

  usage(event: UsageEvent): void {
    // Once deliveries keep failing, go to disk at once instead of waiting for each timeout.
    const sent = this.producer.healthy ? this.producer.send(TOPICS.usage, event.team_id, event) : Promise.reject(new Error('Kafka is down'));
    const done = sent
      .catch(() => this.spool.append(event))
      // Kafka and the disk both failed. The log line is the last copy of the charge.
      .catch(() => log.fatal({ event_id: event.event_id, trace_id: event.trace_id, team_id: event.team_id, cost_mc: event.provisional_mc, attempts: JSON.stringify(event.attempts) }, 'usage event could not be stored'))
      .finally(() => this.inFlight.delete(done));
    this.inFlight.add(done);
  }

  trace(event: TraceEvent, teamId: string): void {
    if (!this.producer.healthy || this.pendingTraces >= MAX_PENDING_TRACES) {
      metrics.tracesDropped.inc();
      log.debug({ trace_id: event.spans[0]?.trace_id }, 'trace dropped');
      return;
    }
    this.pendingTraces++;
    this.producer
      .send(TOPICS.traces, teamId, event)
      .catch(() => metrics.tracesDropped.inc())
      .finally(() => this.pendingTraces--);
  }

  /** One line when Kafka goes and one when it is back, instead of one per request. */
  private noteHealth(): void {
    const { healthy } = this.producer;
    if (healthy === this.wasHealthy) return;
    this.wasHealthy = healthy;
    if (healthy) log.info('Kafka is back');
    else log.error('Kafka is not reachable: usage events wait on disk, traces are dropped until it is back');
  }

  private async drain(): Promise<void> {
    this.noteHealth();
    if (this.draining || this.spool.depth === 0) return;
    this.draining = true;
    try {
      // While Kafka is down this also serves as the probe that notices its return.
      const sent = await this.spool.drain((e) => this.producer.send(TOPICS.usage, e.team_id, e));
      if (sent > 0) log.info({ sent, left: this.spool.depth }, 'sent spooled usage events');
    } catch (err) {
      log.error({ err }, 'could not send spooled usage events');
    } finally {
      this.draining = false;
    }
  }

  get connected(): boolean {
    return this.producer.healthy;
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.producer.close();
    await Promise.allSettled([...this.inFlight]);
  }
}
