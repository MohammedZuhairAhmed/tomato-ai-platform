import type { KafkaConsumer, LibrdKafkaError, Message } from '@confluentinc/kafka-javascript';
import { connect, connectionConfig, consumeBatch, type Incoming, RdKafka, sleep, toIncoming } from './client.ts';

export interface GroupConsumerOptions {
  group: string;
  topics: string[];
  maxBatch?: number;
  /** Longest a partial batch waits before it is handed over. */
  maxWaitMs?: number;
  /**
   * Start offsets kept outside Kafka. Return the next offset for each partition, or null to use the
   * group's committed offset. When given, nothing is committed to Kafka.
   */
  loadOffsets?: (parts: { topic: string; partition: number }[]) => Promise<(number | null)[]>;
  /** Must finish or throw. On a throw the same batch is delivered again after a pause. */
  onBatch: (batch: Incoming[]) => Promise<void>;
  onError?: (e: Error) => void;
}

interface Partition {
  topic: string;
  partition: number;
}
interface Assignment {
  /** Changes with every rebalance. */
  generation: number;
  /** Partitions granted by the group but not taken yet. */
  waiting: Partition[] | null;
}

/**
 * Work-sharing consumer: each partition belongs to exactly one member of the group at a time.
 *
 * New partitions are only taken between two reads, never inside the rebalance callback. Taking them
 * while a read is under way would mix messages of the old and the new assignment in one batch.
 */
export class GroupConsumer {
  private readonly abort = new AbortController();
  private readonly done: Promise<void>;

  constructor(private readonly o: GroupConsumerOptions) {
    this.done = this.loop();
  }

  private get stopped(): boolean {
    return this.abort.signal.aborted;
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      const state: Assignment = { generation: 0, waiting: null };
      const c: KafkaConsumer = new RdKafka.KafkaConsumer(
        {
          ...connectionConfig(),
          'group.id': this.o.group,
          'enable.auto.commit': false,
          'partition.assignment.strategy': 'range,roundrobin',
          'session.timeout.ms': 10_000,
          'fetch.wait.max.ms': 50,
          rebalance_cb: (err: LibrdKafkaError, parts: Partition[]) => {
            state.generation++;
            const granted = err.code === RdKafka.CODES.ERRORS.ERR__ASSIGN_PARTITIONS;
            state.waiting = granted ? parts : null;
            if (!granted) c.unassign();
          },
        } as ConstructorParameters<typeof RdKafka.KafkaConsumer>[0],
        { 'auto.offset.reset': 'earliest' },
      );
      try {
        if (!(await connect(c, 3000))) throw new Error('no broker');
        c.setDefaultConsumeTimeout(100);
        c.subscribe(this.o.topics);
        await this.consume(c, state);
      } catch (e) {
        this.o.onError?.(e as Error);
        await sleep(1000, this.abort.signal);
      } finally {
        await new Promise<void>((r) => c.disconnect(() => r())).catch(() => {});
      }
    }
  }

  private async consume(c: KafkaConsumer, state: Assignment): Promise<void> {
    const max = this.o.maxBatch ?? 200;
    const wait = this.o.maxWaitMs ?? 1000;
    while (!this.stopped) {
      if (state.waiting && !(await this.takePartitions(c, state, state.waiting))) {
        // Nothing is assigned yet, so this returns no messages, but Kafka only tells us about a rebalance
        // while we read. Then try again: the loop below would wait for a message that cannot come.
        await consumeBatch(c, 1);
        continue;
      }
      const { generation } = state;
      const batch: Message[] = [];
      let deadline = Number.POSITIVE_INFINITY;
      while (batch.length < max && Date.now() < deadline && !this.stopped && state.generation === generation) {
        batch.push(...(await consumeBatch(c, max - batch.length)));
        if (batch.length > 0 && deadline === Number.POSITIVE_INFINITY) deadline = Date.now() + wait;
      }
      // The partitions were taken away while collecting. Whoever owns them now starts from the saved
      // offsets, this consumer included, so dropping the batch loses nothing.
      if (state.generation !== generation || batch.length === 0) continue;
      if (!(await this.deliver(batch.map(toIncoming)))) return;
      if (!this.o.loadOffsets) c.commitSync(nextOffsets(batch));
    }
  }

  /** False when the partitions are not taken yet and the caller has to try again. */
  private async takePartitions(c: KafkaConsumer, state: Assignment, parts: Partition[]): Promise<boolean> {
    const { generation } = state;
    try {
      const saved = this.o.loadOffsets ? await this.o.loadOffsets(parts) : null;
      // A rebalance came while the offsets were loading. These partitions are out of date.
      if (state.generation !== generation) return false;
      // -2 = earliest; -1000 = the group's committed offset, or auto.offset.reset without one.
      c.assign(parts.map((p, i) => ({ ...p, offset: saved ? (saved[i] ?? -2) : -1000 })));
      state.waiting = null;
      return true;
    } catch (e) {
      this.o.onError?.(e as Error);
      await sleep(1000, this.abort.signal);
      return false;
    }
  }

  /** Hands over the same batch until it is accepted. False when the consumer was stopped first. */
  private async deliver(batch: Incoming[]): Promise<boolean> {
    for (let pause = 250; ; pause = Math.min(pause * 2, 5000)) {
      try {
        await this.o.onBatch(batch);
        return true;
      } catch (e) {
        this.o.onError?.(e as Error);
        if (this.stopped) return false;
        await sleep(pause, this.abort.signal);
      }
    }
  }

  async close(): Promise<void> {
    this.abort.abort();
    await this.done;
  }
}

function nextOffsets(batch: Message[]): { topic: string; partition: number; offset: number }[] {
  const next = new Map<string, { topic: string; partition: number; offset: number }>();
  for (const m of batch) next.set(`${m.topic}/${m.partition}`, { topic: m.topic, partition: m.partition, offset: m.offset + 1 });
  return [...next.values()];
}
