import type { Producer } from '@confluentinc/kafka-javascript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, EventProducer, GroupConsumer, RdKafka, sleep } from '../src/index.ts';

/*
 * The client library contains a small broker for tests. It belongs to the client that starts it, but it
 * listens on a real port, so the consumers here talk to it as they would to Kafka, consumer groups included.
 */
let broker: Producer;
let producer: EventProducer;
const before = process.env.KAFKA_BROKERS;

beforeAll(async () => {
  broker = new RdKafka.Producer({ 'bootstrap.servers': 'unused', 'test.mock.num.brokers': 1 } as ConstructorParameters<typeof RdKafka.Producer>[0]);
  if (!(await connect(broker, 5000))) throw new Error('the test broker did not start');
  const meta = await new Promise<{ brokers: { host: string; port: number }[] }>((res, rej) =>
    broker.getMetadata({ timeout: 5000 }, (e, m) => (e ? rej(e) : res(m))),
  );
  process.env.KAFKA_BROKERS = meta.brokers.map((b) => `${b.host}:${b.port}`).join(',');
  producer = new EventProducer();
}, 20_000);

afterAll(async () => {
  await producer?.close();
  await new Promise<void>((r) => broker.disconnect(() => r()));
  if (before === undefined) delete process.env.KAFKA_BROKERS;
  else process.env.KAFKA_BROKERS = before;
});

async function until(ok: () => boolean, what: string, ms: number): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await sleep(50)) if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
}

const send = async (topic: string, value: string): Promise<void> => {
  // The producer connects in the background and rejects until then.
  for (let i = 0; ; i++) {
    try {
      return await producer.send(topic, 'k', value);
    } catch (e) {
      if (i === 50) throw e;
      await sleep(100);
    }
  }
};

describe('GroupConsumer', () => {
  it('reads again after the saved offsets could not be loaded for a while', async () => {
    await send('offsets-fail', 'waiting');
    const got: string[] = [];
    const errors: string[] = [];
    let loads = 0;
    const consumer = new GroupConsumer({
      group: 'offsets-fail',
      topics: ['offsets-fail'],
      maxWaitMs: 100,
      // As when Postgres is away at the moment the group hands out its partitions.
      loadOffsets: async (parts) => {
        if (++loads <= 2) throw new Error('database is away');
        return parts.map(() => null);
      },
      onBatch: async (batch) => void got.push(...batch.map((m) => m.value)),
      onError: (e) => errors.push(e.message),
    });
    try {
      await until(() => loads > 0, 'the first partitions', 15_000);
      await until(() => got.length > 0, 'the message, once offsets load again', 10_000);
      expect(got).toEqual(['waiting']);
      expect(errors).toEqual(['database is away', 'database is away']);
    } finally {
      await consumer.close();
    }
  }, 40_000);
});
