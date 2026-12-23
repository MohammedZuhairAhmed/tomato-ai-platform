import { createRequire } from 'node:module';
import type { KafkaConsumer, LibrdKafkaError, Message, Producer } from '@confluentinc/kafka-javascript';
import { envStr } from '@tomato/shared';

// The package is CommonJS around a native addon; `require` avoids interop surprises in bundles.
const RdKafka = createRequire(import.meta.url)('@confluentinc/kafka-javascript') as typeof import('@confluentinc/kafka-javascript') & {
  CODES: { ERRORS: Record<string, number> };
};

export const connectionConfig = () => ({
  'bootstrap.servers': envStr('KAFKA_BROKERS'),
  'client.id': process.env.HOSTNAME ?? 'tomato',
  'socket.keepalive.enable': true,
  'reconnect.backoff.max.ms': 2000,
  // Extra connection settings for a managed cluster, e.g. {"security.protocol":"SASL_SSL",...}
  ...(process.env.KAFKA_EXTRA_CONFIG ? (JSON.parse(process.env.KAFKA_EXTRA_CONFIG) as Record<string, string>) : {}),
});

/** Resolves early, without an error, when the signal aborts. */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

/** Connects, and resolves false instead of hanging when no broker answers. */
export function connect(client: Producer | KafkaConsumer, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    (client as Producer).on('event.error', () => {});
    client.connect({ timeout: timeoutMs }, (err: LibrdKafkaError | null) => resolve(!err));
  });
}

/**
 * Producer whose `send` settles only when the broker has acknowledged the message (acks=all) or it
 * is known to have failed. Callers that must not lose data spool on rejection. If Kafka is down at
 * start-up it keeps trying in the background; until then `send` rejects at once.
 */
export class EventProducer {
  private producer: Producer | null = null;
  private stopped = false;
  private readonly pending = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
  private nextId = 0;
  private readonly timeoutMs: number;
  private consecutiveFailures = 0;

  constructor(opts: { deliveryTimeoutMs?: number } = {}) {
    this.timeoutMs = opts.deliveryTimeoutMs ?? 5000;
    void this.connectLoop();
  }

  /** False once deliveries keep failing, so callers can go straight to their fallback. */
  get healthy(): boolean {
    return this.producer !== null && this.consecutiveFailures < 3;
  }

  private async connectLoop(): Promise<void> {
    while (!this.stopped && !this.producer) {
      const p = new RdKafka.Producer({
        ...connectionConfig(),
        'enable.idempotence': true,
        acks: -1,
        'linger.ms': 10,
        'compression.type': 'lz4',
        'message.timeout.ms': this.timeoutMs,
        'queue.buffering.max.messages': 100_000,
        dr_cb: true,
      });
      if (await connect(p, 3000)) {
        p.setPollInBackground(true);
        p.on('delivery-report', (err, report) => this.settle(report.opaque as number, err));
        this.producer = p;
        this.consecutiveFailures = 0;
        return;
      }
      await new Promise<void>((r) => p.disconnect(() => r())).catch(() => {});
      await sleep(1000);
    }
  }

  private settle(id: number, err: LibrdKafkaError | null | undefined): void {
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);
    if (err) {
      this.consecutiveFailures++;
      waiter.reject(new Error(err.message));
    } else {
      this.consecutiveFailures = 0;
      waiter.resolve();
    }
  }

  send(topic: string, key: string, value: unknown, headers?: Record<string, string>): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.producer) {
        reject(new Error('Kafka is not connected'));
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      try {
        this.producer.produce(
          topic, null, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), key, Date.now(), id,
          headers ? Object.entries(headers).map(([k, v]) => ({ [k]: v })) : undefined,
        );
      } catch (e) {
        // Local queue full or client closed.
        this.pending.delete(id);
        this.consecutiveFailures++;
        reject(e as Error);
      }
    });
  }

  /** Waits for everything queued, then closes. */
  async close(timeoutMs = 10_000): Promise<void> {
    this.stopped = true;
    const p = this.producer;
    if (!p) return;
    await new Promise<void>((r) => p.flush(timeoutMs, () => r()));
    this.producer = null;
    await new Promise<void>((r) => p.disconnect(() => r()));
  }
}

export interface Incoming {
  topic: string;
  partition: number;
  offset: number;
  key: string;
  value: string;
  headers: Record<string, string>;
}

export const toIncoming = (m: Message): Incoming => ({
  topic: m.topic,
  partition: m.partition,
  offset: m.offset,
  key: m.key?.toString() ?? '',
  value: m.value?.toString() ?? '',
  headers: Object.fromEntries((m.headers ?? []).flatMap((h) => Object.entries(h).map(([k, v]) => [k, String(v)]))),
});

export const consumeBatch = (c: KafkaConsumer, max: number): Promise<Message[]> =>
  new Promise((resolve, reject) => c.consume(max, (err, msgs) => (err ? reject(err) : resolve(msgs ?? []))));

/**
 * Broadcast reader for `config.*`: reads every partition from the beginning, without a consumer
 * group, because every gateway needs every change. Applying a message twice is harmless.
 */
export class BroadcastConsumer {
  private stopped = false;
  private readonly done: Promise<void>;
  /** True after everything that existed at connect time has been applied. */
  caughtUp = false;
  connected = false;

  constructor(
    private readonly topics: readonly string[],
    private readonly onMessage: (m: Incoming) => void,
  ) {
    this.done = this.loop();
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      const c = new RdKafka.KafkaConsumer(
        // A group id is required by the client library but is never joined: partitions are assigned by hand.
        { ...connectionConfig(), 'group.id': `broadcast-${process.pid}`, 'enable.auto.commit': false, 'fetch.wait.max.ms': 50 },
        { 'auto.offset.reset': 'earliest' },
      );
      try {
        if (!(await connect(c, 3000))) throw new Error('no broker');
        const meta = await new Promise<{ topics: { name: string; partitions: { id: number }[] }[] }>((res, rej) =>
          c.getMetadata({ timeout: 3000 }, (e, m) => (e ? rej(e) : res(m))),
        );
        const parts = meta.topics
          .filter((t) => this.topics.includes(t.name))
          .flatMap((t) => t.partitions.map((p) => ({ topic: t.name, partition: p.id, offset: 0 })));
        const found = new Set(parts.map((p) => p.topic));
        if (this.topics.some((t) => !found.has(t))) throw new Error('config topics do not exist yet');
        c.setDefaultConsumeTimeout(200);
        c.assign(parts.map((p) => ({ ...p, offset: -2 }))); // -2 = earliest
        this.connected = true;
        let quiet = 0;
        while (!this.stopped) {
          const batch = await consumeBatch(c, 500);
          for (const m of batch) if (m.value) this.safely(toIncoming(m));
          if (!this.caughtUp) {
            quiet = batch.length === 0 ? quiet + 1 : 0;
            this.caughtUp = quiet >= 2;
          }
        }
      } catch {
        this.connected = false;
        await sleep(1000);
      } finally {
        await new Promise<void>((r) => c.disconnect(() => r())).catch(() => {});
      }
    }
  }

  private safely(m: Incoming): void {
    try {
      this.onMessage(m);
    } catch {
      // One malformed config message must not stop the ones after it.
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    await this.done;
  }
}

export { RdKafka };
