/**
 * Checks the parts of Kafka that the tests with the stand-in broker cannot: the real broker, the
 * Docker listeners, log compaction, and that messages survive a restart.
 *
 *   docker compose --env-file .env -f infra/docker-compose.yml up -d --wait kafka
 *   pnpm check:kafka
 *
 * It uses its own temporary topic and removes it. It restarts the `kafka` container once.
 */
import { execFileSync } from 'node:child_process';
import { connect, connectionConfig, consumeBatch, ensureTopics, EventProducer, RdKafka, sleep } from '@tomato/kafka';
import { CONFIG_TOPICS, envStr, TOPICS } from '@tomato/shared';

const COMPOSE = ['compose', '--env-file', '.env', '-f', 'infra/docker-compose.yml'];
const BIN = '/opt/kafka/bin';
const topic = `check-${Date.now()}`;
let failed = 0;

async function check(name: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
    console.log(`PASS  ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${(e as Error).message.split('\n')[0]}`);
  }
}
const expect = (ok: boolean, message: string): void => {
  if (!ok) throw new Error(message);
};
const docker = (...args: string[]): string => execFileSync('docker', [...COMPOSE, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const inKafka = (script: string, ...args: string[]): string => docker('exec', '-T', 'kafka', `${BIN}/${script}`, '--bootstrap-server', 'localhost:9092', ...args);

/** Everything a new reader sees, from the first offset that still exists. */
async function readAll(name: string): Promise<{ key: string; value: string }[]> {
  const c = new RdKafka.KafkaConsumer({ ...connectionConfig(), 'group.id': `check-${Date.now()}`, 'enable.auto.commit': false }, { 'auto.offset.reset': 'earliest' });
  expect(await connect(c, 10_000), 'could not connect');
  c.setDefaultConsumeTimeout(1000);
  c.assign([{ topic: name, partition: 0, offset: -2 }]);
  const out: { key: string; value: string }[] = [];
  for (let empty = 0; empty < 3; ) {
    const batch = await consumeBatch(c, 500);
    empty = batch.length ? 0 : empty + 1;
    out.push(...batch.map((m) => ({ key: String(m.key), value: String(m.value) })));
  }
  await new Promise<void>((r) => c.disconnect(() => r()));
  return out;
}
const send = async (values: [string, string][]): Promise<void> => {
  const p = new EventProducer({ deliveryTimeoutMs: 15_000 });
  for (let i = 0; i < 100 && !p.healthy; i++) await sleep(100);
  for (const [k, v] of values) await p.send(topic, k, v);
  await p.close();
};

console.log(`Checking Kafka at ${envStr('KAFKA_BROKERS')}\n`);

await check('this computer reaches the broker through localhost:29092, and all topics can be created', async () => {
  await ensureTopics();
});
await check('containers reach it through kafka:9092', async () => {
  const out = docker('exec', '-T', 'kafka', `${BIN}/kafka-topics.sh`, '--bootstrap-server', 'kafka:9092', '--list');
  expect(Object.values(TOPICS).every((t) => out.includes(t)), 'topics are missing');
});
await check('config topics are compacted, event topics are deleted by age and size', async () => {
  for (const t of CONFIG_TOPICS) expect(/cleanup\.policy=compact/.test(inKafka('kafka-topics.sh', '--describe', '--topic', t)), `${t} is not compacted`);
  const usage = inKafka('kafka-topics.sh', '--describe', '--topic', TOPICS.usage);
  expect(/PartitionCount: ?12/.test(usage) && /retention\.bytes=/.test(usage), `unexpected settings: ${usage}`);
});
await check('a message is acknowledged and read back', async () => {
  // Tiny segments, so that compaction has closed ones to work on within seconds instead of minutes.
  inKafka('kafka-topics.sh', '--create', '--topic', topic, '--partitions', '1', '--replication-factor', '1', '--config', 'cleanup.policy=compact', '--config', 'segment.ms=1000', '--config', 'min.cleanable.dirty.ratio=0.01', '--config', 'max.compaction.lag.ms=2000');
  await send([['prompt_a', 'revision 1'], ['prompt_a', 'revision 2'], ['prompt_b', 'revision 1'], ['prompt_a', 'revision 3']]);
  expect((await readAll(topic)).length === 4, 'not all messages came back');
});
await check('compaction drops old revisions and keeps the newest one of every key', async () => {
  for (let i = 0; i < 24; i++) {
    await sleep(5000);
    // A new message closes the segment before it. Only closed segments are compacted.
    await send([['tick', String(i)]]);
    const a = (await readAll(topic)).filter((m) => m.key === 'prompt_a').map((m) => m.value);
    if (a.length === 1) {
      expect(a[0] === 'revision 3', `kept "${a[0]}" instead of the newest`);
      expect((await readAll(topic)).some((m) => m.key === 'prompt_b'), 'prompt_b is gone');
      return;
    }
  }
  throw new Error('old revisions are still there after two minutes');
});
await check('messages are still there after the broker restarts', async () => {
  docker('restart', 'kafka');
  docker('up', '-d', '--wait', 'kafka');
  const all = await readAll(topic);
  expect(all.some((m) => m.key === 'prompt_a' && m.value === 'revision 3'), 'the messages are gone');
});
try {
  inKafka('kafka-topics.sh', '--delete', '--topic', topic);
} catch {
  console.log(`Could not delete the temporary topic ${topic}`);
}
console.log(failed ? `\n${failed} checks failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
