/**
 * Provider keys that an admin adds in the admin app: used before the ones from the settings, changed on
 * both gateways without a restart, and found nowhere but in the memory of the gateways.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createDb, sql } from '@tomato/db';
import { BroadcastConsumer } from '@tomato/kafka';
import { createRedis, keys, type Redis } from '@tomato/redis';
import { envStr, TOPICS } from '@tomato/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AdminClient, adminClient, ask, ch, clearFaults, eventually, fault, forgetRequests, GATEWAY, GATEWAY_2, hookTeam, providerRequests, sleep, uid } from '../helpers.ts';

const { db, pool } = createDb({ name: 'e2e-provider-keys', max: 2 });
const redis = createRedis({ timeoutMs: 2000 });
const cacheRedis = createRedis({ url: envStr('REDIS_CACHE_URL'), timeoutMs: 2000 });
let admin: AdminClient;
let team: string;
const NATIVE = existsSync('.data/pids/gateway-1');

interface Added {
  id: string;
  label: string;
  /** A made-up text that is easy to find. The stand-in takes any key. */
  key: string;
}
const added: string[] = [];
const add = async (over: object = {}): Promise<Added> => {
  const key = `e2efake${uid()}${uid()}${uid()}`;
  const r = await admin('POST', '/providers/openai/keys', { name: `e2e ${uid()}`, org: `org-${uid()}`, key, paused: true, ...over });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  // Saved paused and then switched on: only ten test calls a minute are allowed, and the check has its own tests.
  expect((await admin('PATCH', `/providers/openai/keys/${r.body.id}`, { enabled: true })).status).toBe(200);
  expect(JSON.stringify(r.body)).not.toContain(key);
  added.push(r.body.id);
  return { id: r.body.id, label: r.body.label, key };
};
const removeAll = async () => {
  for (const id of added.splice(0)) await admin('DELETE', `/providers/openai/keys/${id}`, {});
};
const provider = async () => (await admin('GET', '/providers/openai')).body.provider as { revision: number; keys: { id: string | null; label: string; state: string }[] };

/** The stand-in shows the last four characters of a key and no more. */
const end = (key: string) => key.slice(-4);
/** The end of the key that a chat call through this gateway arrived with at the provider. */
const keyUsed = async (gateway: string): Promise<string> => {
  const mark = `mark ${uid()}`;
  expect((await ask(team, mark, { model: 'gpt-6-luna' }, {}, gateway)).status).toBe(200);
  const calls = (await providerRequests()).filter((r) => r.provider === 'openai' && r.path.includes('chat') && JSON.stringify(r.body).includes(mark));
  return end(String(calls.at(-1)?.headers.authorization));
};
const onBoth = (want: (key: string) => boolean, what: string) =>
  Promise.all([GATEWAY, GATEWAY_2].map((g) => eventually(async () => want(await keyUsed(g)), `${what} on ${g}`, 3000)));

beforeAll(async () => {
  admin = await adminClient();
  team = await hookTeam({ rpm: 2000, budget_inr: 200 });
});
beforeEach(async () => {
  await removeAll();
  await clearFaults();
  await redis.del(keys.providerKeys('openai'), keys.breaker('openai'));
  await sleep(1200);
});
afterAll(async () => {
  await removeAll();
  await clearFaults();
  redis.disconnect();
  cacheRedis.disconnect();
  await pool.end();
});

describe('the pool', () => {
  it('a key from the admin app is used before the ones from the settings, and those come back after it is removed', async () => {
    const before = await keyUsed(GATEWAY);
    const a = await add();
    await onBoth((k) => k === end(a.key), 'the new key');
    const shown = (await provider()).keys;
    expect(shown[0]).toMatchObject({ id: a.id, label: a.label, state: 'in_use' });
    // The gateways tell which keys they have from their own settings.
    expect(shown.filter((k) => k.id === null).map((k) => k.label)).toEqual(expect.arrayContaining([expect.stringMatching(/^openai-1-[0-9a-f]{4}$/)]));
    await admin('DELETE', `/providers/openai/keys/${a.id}`, {});
    await onBoth((k) => k === before, 'the key from the settings');
  });

  it('order, pause and removal are live on both gateways within 3 seconds', async () => {
    const [a, b] = [await add(), await add()];
    await onBoth((k) => k === end(a.key), 'the first key');
    const now = await provider();
    const ids = now.keys.flatMap((k) => (k.id ? [k.id] : []));
    expect((await admin('PUT', '/providers/openai/keys', { ids: [b.id, ...ids.filter((x) => x !== b.id)], expected_revision: now.revision })).status).toBe(200);
    await onBoth((k) => k === end(b.key), 'the new order');
    expect((await admin('PATCH', `/providers/openai/keys/${b.id}`, { enabled: false })).status).toBe(200);
    await onBoth((k) => k === end(a.key), 'the pause');
    expect((await admin('PATCH', `/providers/openai/keys/${b.id}`, { enabled: true })).status).toBe(200);
    await onBoth((k) => k === end(b.key), 'the end of the pause');
    await admin('DELETE', `/providers/openai/keys/${b.id}`, {});
    await onBoth((k) => k === end(a.key), 'the removal');
  });

  it('a key that the provider rejects is replaced in the same request, raises an alert, and can be switched on again', async () => {
    const [a, b] = [await add(), await add()];
    await onBoth((k) => k === end(a.key), 'the first key');
    await fault({ provider: 'openai', mode: 'bad_key', key: a.key });
    await forgetRequests();
    const r = await ask(team, `bad key ${uid()}`, { model: 'gpt-6-luna' });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-tomato-provider')).toBe('openai');
    expect((await providerRequests()).filter((x) => x.path.includes('chat')).map((x) => end(x.headers.authorization))).toEqual([end(a.key), end(b.key)]);
    await eventually(async () => (await provider()).keys.find((k) => k.id === a.id)?.state === 'off', 'the state in the admin app');
    const alert = (await admin('GET', '/alerts')).body.alerts.find((x: { id: string }) => x.id === `key:${a.label}`);
    expect(alert.message).toContain(a.label);
    await clearFaults();
    await sleep(1200); // let the gateways see what they wrote themselves
    await admin('PATCH', `/providers/openai/keys/${a.id}`, { enabled: true });
    await onBoth((k) => k === end(a.key), 'the first key again');
  });
});

describe('who may do what', () => {
  it('an editor and a viewer can look, and change nothing', async () => {
    const a = await add();
    for (const role of ['editor', 'viewer'] as const) {
      const who = await adminClient(role);
      expect((await who('GET', '/providers/openai')).status).toBe(200);
      expect((await who('POST', '/providers/openai/keys', { name: 'x', org: 'x', key: 'not-a-real-value' })).status).toBe(403);
      expect((await who('PATCH', `/providers/openai/keys/${a.id}`, { enabled: false })).status).toBe(403);
      expect((await who('DELETE', `/providers/openai/keys/${a.id}`, {})).status).toBe(403);
    }
  });
  it('a refused key is not repeated in the answer', async () => {
    const wrong = `has space ${uid()}`;
    const r = await admin('POST', '/providers/openai/keys', { name: 'x', org: 'x', key: wrong });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain(wrong);
  });
});

/** Everything a Redis holds, whatever the type of the key. */
async function dumpRedis(r: Redis): Promise<string> {
  const out: string[] = [];
  let cursor = '0';
  do {
    const [next, names] = await r.scan(cursor, 'COUNT', 500);
    cursor = next;
    for (const name of names) {
      const type = await r.type(name);
      const value =
        type === 'string' ? await r.get(name)
        : type === 'hash' ? await r.hgetall(name)
        : type === 'list' ? await r.lrange(name, 0, -1)
        : type === 'set' ? await r.smembers(name)
        : type === 'zset' ? await r.zrange(name, 0, -1)
        : type === 'stream' ? await r.xrange(name, '-', '+')
        : null;
      out.push(name, JSON.stringify(value));
    }
  } while (cursor !== '0');
  return out.join('\n');
}

describe('the full key is nowhere', () => {
  let a: Added;
  beforeAll(async () => {
    a = await add();
    // Used, refused, repeated by the provider in its error, paused and put in order: everything that could write it down.
    await onBoth((k) => k === end(a.key), 'the key');
    await fault({ provider: 'openai', mode: 'bad_key', key: a.key });
    await ask(team, `leak ${uid()}`, { model: 'gpt-6-luna' });
    await clearFaults();
    await admin('PATCH', `/providers/openai/keys/${a.id}`, { enabled: false });
    await sleep(3000);
    // Kept through the clean-up between the tests.
    added.splice(added.indexOf(a.id), 1);
  });
  afterAll(async () => void (await admin('DELETE', `/providers/openai/keys/${a.id}`, {})));
  /** 12 characters in a row would already be too much. */
  const clean = (text: string, where: string) => {
    expect(text.length, `${where} was read`).toBeGreaterThan(100);
    for (const part of [a.key, a.key.slice(0, 12), a.key.slice(-12)]) expect(text.includes(part), `found in ${where}`).toBe(false);
  };

  it('in Postgres, in any table', async () => {
    const tables = await db.execute<{ name: string }>(sql`select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname not in ('pg_catalog', 'information_schema')`);
    let all = '';
    for (const { name } of tables.rows) {
      // The vectors are only numbers, and large.
      const rows = await db.execute<{ row: string }>(sql`select (to_jsonb(t) - 'embedding')::text as row from ${sql.raw(name)} t`);
      all += rows.rows.map((r) => r.row).join('\n');
    }
    expect(all).toContain(a.label);
    clean(all, 'Postgres');
  });
  it('in any Kafka topic', async () => {
    const seen: string[] = [];
    const consumer = new BroadcastConsumer(Object.values(TOPICS), (m) => seen.push(m.key, m.value, JSON.stringify(m.headers)));
    await eventually(async () => consumer.caughtUp, 'the end of all topics', 30_000);
    await consumer.close();
    expect(seen.join('\n')).toContain(a.label);
    clean(seen.join('\n'), 'Kafka');
  });
  it('in Redis', async () => clean(`${await dumpRedis(redis)}\n${await dumpRedis(cacheRedis)}`, 'Redis'));
  it('in ClickHouse', async () => {
    const tables = (await (await ch.query({ query: "select name from system.tables where database = currentDatabase() and engine like '%MergeTree%'", format: 'JSONEachRow' })).json()) as { name: string }[];
    let all = '';
    for (const { name } of tables) all += await (await ch.query({ query: `select * from \`${name}\``, format: 'JSONEachRow' })).text();
    clean(all, 'ClickHouse');
  });
  it('in the logs of any service', () => {
    const logs = NATIVE
      ? readdirSync('.data/logs').filter((f) => f.endsWith('.log')).map((f) => readFileSync(`.data/logs/${f}`, 'utf8')).join('\n')
      : execFileSync('docker', ['compose', '--env-file', '.env', '-f', 'infra/docker-compose.yml', 'logs', '--no-log-prefix', '--no-color'], { encoding: 'utf8', maxBuffer: 1024 ** 3 });
    expect(logs).toContain(a.label);
    clean(logs, 'the logs');
  });
  it('in any answer or page of the admin app', async () => {
    let all = '';
    for (const path of ['/providers', '/providers/openai', '/provider-keys', '/audit?limit=200', '/alerts', '/health', '/dashboard']) all += JSON.stringify((await admin('GET', path)).body);
    clean(all, 'the admin API');
  });
});

it.skipIf(NATIVE)('only the gateways have the private key and the keys from the settings', () => {
  // Names only. No value is ever printed, not even when this test fails.
  const NAMES = ['PROVIDER_KEYS_PRIVATE', 'OPENAI_API_KEYS', 'ANTHROPIC_API_KEYS'];
  const script = `console.log(JSON.stringify(${JSON.stringify(NAMES)}.filter((n) => process.env[n])))`;
  const set = (service: string) => JSON.parse(execFileSync('docker', ['compose', '--env-file', '.env', '-f', 'infra/docker-compose.yml', 'exec', '-T', service, 'node', '-e', script], { encoding: 'utf8' })) as string[];
  for (const service of ['admin', 'worker', 'eval-runner', 'refund-agent', 'mcp-server']) expect(set(service), service).toEqual([]);
  expect(set('gateway-1')).toEqual(NAMES);
});
