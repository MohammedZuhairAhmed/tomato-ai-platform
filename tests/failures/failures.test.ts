/**
 * Stops the parts of the running system one at a time and checks that requests keep working, that
 * nothing is lost, and that everything catches up afterwards. Run it alone: pnpm test:failures
 *
 * INFRA=native (default) uses scripts/native. INFRA=compose uses docker compose.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createDb, eq, schema } from '@tomato/db';
import { createRedis, keys } from '@tomato/redis';
import { EMBEDDING_MODEL, periodKey } from '@tomato/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { adminClient, adminTeam, type AdminClient, ask, clearFaults, eventually, fault, GATEWAY, GATEWAY_2, hookTeam, providerRequests, type Reply, sleep, traceOf, uid } from '../helpers.ts';

const run = promisify(execFile);
const compose = process.env.INFRA === 'compose';
const root = `${import.meta.dirname}/../..`;
type Infra = 'postgres' | 'redis' | 'kafka' | 'clickhouse';
type App = 'worker' | 'gateway-1' | 'gateway-2' | 'eval-runner';
const docker = (...args: string[]) => run('docker', ['compose', '--env-file', '.env', '-f', 'infra/docker-compose.yml', ...args], { cwd: root });
const down = async (s: Infra) => (compose ? docker('stop', ...(s === 'redis' ? ['redis', 'redis-cache'] : [s])) : run('scripts/native/infra.sh', ['down', s], { cwd: root }));
// The scripts leave servers running in the background, so their output must not be waited for.
const up = async (s: Infra) => (compose ? docker('up', '-d', '--wait', ...(s === 'redis' ? ['redis', 'redis-cache'] : [s])) : run('bash', ['-c', `scripts/native/infra.sh up ${s} >/dev/null 2>&1`], { cwd: root }));
const stopApp = async (a: App) => (compose ? docker('stop', a) : run('scripts/native/apps.sh', ['stop', a], { cwd: root }));
// Without --no-deps, compose would also start the stores that a test has just stopped.
const startApp = async (a: App) => (compose ? docker('up', '-d', '--wait', '--no-deps', a) : run('bash', ['-c', `scripts/native/apps.sh start ${a} >/dev/null 2>&1`], { cwd: root }));

const { db, pool } = createDb({ name: 'failures' });
let admin: AdminClient;
let warm: string;
const ready = async (g: string) => (await (await fetch(`${g}/readyz`)).json()) as { ready: boolean; redis: boolean; kafka: boolean; spool: number };
const healthy = () => Promise.all([GATEWAY, GATEWAY_2].map((g) => eventually(async () => { const r = await ready(g); return r.ready && r.redis && r.kafka && r.spool === 0; }, `${g} healthy`, 40_000)));

beforeAll(async () => {
  await clearFaults();
  await healthy();
  admin = await adminClient();
  warm = await hookTeam({ rpm: 5000, budget_inr: 500 });
  for (const g of [GATEWAY, GATEWAY_2]) await ask(warm, 'warm up', {}, {}, g);
});
afterEach(healthy);
afterAll(() => pool.end());

/** A stored key of its own at the front of the pool, removed at the end. Saved paused first, so it needs no paid check. */
const withStoredKey = async (run: (ending: string) => Promise<void>) => {
  const key = `failtest${uid()}${uid()}`;
  const path = '/providers/openai/keys';
  const made = await admin('POST', path, { name: `failures ${uid()}`, org: `org-${uid()}`, key, paused: true });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  try {
    expect((await admin('PATCH', `${path}/${made.body.id}`, { enabled: true })).status).toBe(200);
    for (const g of [GATEWAY, GATEWAY_2]) await eventually(async () => (await keyUsed(g)) === key.slice(-4), `the stored key on ${g}`, 10_000);
    await run(key.slice(-4));
  } finally {
    await eventually(async () => (await admin('DELETE', `${path}/${made.body.id}`, {})).status === 200, 'removal of the key', 30_000);
  }
};
/** The last four characters of the key that a call through this gateway arrived with. */
const keyUsed = async (gateway: string): Promise<string> => {
  const mark = `mark ${uid()}`;
  expect((await ask(warm, mark, { model: 'gpt-6-luna' }, {}, gateway)).status).toBe(200);
  const calls = (await providerRequests()).filter((r) => r.path === '/openai/v1/chat/completions' && JSON.stringify(r.body).includes(mark));
  return String(calls.at(-1)?.headers.authorization).slice(-4);
};

const both = async (key: string, n: number): Promise<Reply[]> => {
  const out: Reply[] = [];
  for (let i = 0; i < n; i++) out.push(await ask(key, `during ${i} ${uid()}`, {}, {}, i % 2 ? GATEWAY_2 : GATEWAY));
  return out;
};
const charges = async (r: Reply) =>
  (await db.select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.traceId, r.headers.get('x-tomato-trace-id') as string))).filter((e) => e.model !== EMBEDDING_MODEL.id);
/** Every answered request is in the ledger exactly once. */
const chargedOnce = async (replies: Reply[], ms = 30_000) => {
  await eventually(async () => (await Promise.all(replies.map(charges))).every((c) => c.length === 1), 'every request charged', ms);
  await sleep(1500);
  expect((await Promise.all(replies.map(charges))).map((c) => c.length)).toEqual(replies.map(() => 1));
};

describe('Kafka down', () => {
  it('requests go on, usage waits on disk, config changes wait in the outbox, and all of it arrives later', async () => {
    const team = await adminTeam(admin);
    for (const g of [GATEWAY, GATEWAY_2]) await ask(team.key, 'warm', {}, {}, g);
    await down('kafka');
    try {
      const replies = await both(warm, 12);
      expect(replies.map((r) => r.status)).toEqual(replies.map(() => 200));
      expect(Math.max(...replies.map((r) => r.ms))).toBeLessThan(1500);
      expect((await admin('PATCH', `/teams/${team.id}`, { blocked_topics: ['cricket'] })).status).toBe(200);
      await eventually(async () => (await ready(GATEWAY)).spool + (await ready(GATEWAY_2)).spool >= 12, 'spooled usage', 20_000);
      expect((await ready(GATEWAY)).kafka).toBe(false);

      await up('kafka');
      for (const g of [GATEWAY, GATEWAY_2]) await eventually(async () => (await ask(team.key, 'cricket scores', {}, {}, g)).status === 400, 'config change', 30_000);
      await chargedOnce(replies);
    } finally {
      await up('kafka');
    }
  });

  it('a budget still stops a team, and a gateway can start', async () => {
    const small = await hookTeam({ budget_inr: 0.004 });
    await down('kafka');
    try {
      const statuses = (await both(small, 8)).map((r) => r.status);
      expect(statuses[0]).toBe(200);
      expect(statuses.at(-1)).toBe(429);
      await stopApp('gateway-2');
      await startApp('gateway-2');
      expect(await ready(GATEWAY_2)).toMatchObject({ ready: true, kafka: false });
      expect((await ask(warm, `restarted ${uid()}`, {}, {}, GATEWAY_2)).status).toBe(200);
    } finally {
      await up('kafka');
    }
  });
});

describe('stored provider keys', () => {
  it('a gateway that starts while Kafka is down has all of them', () =>
    withStoredKey(async (ending) => {
      await down('kafka');
      try {
        await stopApp('gateway-2');
        await startApp('gateway-2');
        expect(await ready(GATEWAY_2)).toMatchObject({ ready: true, kafka: false });
        expect(await keyUsed(GATEWAY_2)).toBe(ending);
      } finally {
        await up('kafka');
      }
    }));
});

describe('Redis down', () => {
  it('requests go on with local limits, and shared limits come back', async () => {
    const limited = await hookTeam({ rpm: 10 });
    await ask(limited, 'warm');
    await ask(limited, 'warm', {}, {}, GATEWAY_2);
    await down('redis');
    try {
      const replies = await both(warm, 10);
      expect(replies.map((r) => r.status)).toEqual(replies.map(() => 200));
      // Each gateway allows its share, so the total stays near the limit and is never unlimited.
      const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => ask(limited, `burst ${uid()}`, {}, {}, i % 2 ? GATEWAY : GATEWAY_2)));
      const passed = burst.filter((r) => r.status === 200).length;
      expect(passed).toBeGreaterThan(0);
      expect(passed).toBeLessThanOrEqual(20);
      expect(burst.every((r) => r.status === 200 || r.status === 429)).toBe(true);
    } finally {
      await up('redis');
    }
    await healthy();
    const q = `cache works again ${uid()}, does it not?`;
    await ask(warm, q);
    expect((await ask(warm, q)).headers.get('x-tomato-cache')).toBe('hit');
  });

  it('with Kafka down as well, each gateway still enforces the budget from its own memory', async () => {
    const small = await hookTeam({ budget_inr: 0.004 });
    for (const g of [GATEWAY, GATEWAY_2]) await ask(small, 'warm', {}, {}, g);
    await down('kafka');
    await down('redis');
    try {
      const statuses = (await both(small, 16)).map((r) => r.status);
      expect(statuses.slice(-2)).toEqual([429, 429]);
    } finally {
      await up('redis');
      await up('kafka');
    }
  });

  // Checked from outside: a gateway on the wrong Redis reports that all is well.
  it('after it is back, what each gateway spends is in the shared counter again', async () => {
    const redis = createRedis({ timeoutMs: 1000, enableOfflineQueue: true, maxRetriesPerRequest: 1 });
    try {
      for (const g of [GATEWAY, GATEWAY_2]) {
        const team = await adminTeam(admin);
        await eventually(async () => (await ask(team.key, `counted ${uid()}`, {}, {}, g)).status === 200, `an answer from ${g}`);
        expect(Number(await redis.hget(keys.spend(team.id, periodKey('monthly', Date.now())), 'mc')), g).toBeGreaterThan(0);
      }
    } finally {
      redis.disconnect();
    }
  });
});

describe('Postgres down', () => {
  it('known keys keep working, an unknown key is a 503 and not a 401, and the ledger catches up', async () => {
    const cold = await hookTeam({}, GATEWAY);
    await down('postgres');
    let replies: Reply[];
    try {
      replies = await both(warm, 10);
      expect(replies.map((r) => r.status)).toEqual(replies.map(() => 200));
      const unknown = await ask(cold, 'x', {}, {}, GATEWAY_2);
      expect(unknown.status).toBe(503);
      expect(unknown.body.error.code).toBe('service_unavailable');
    } finally {
      await up('postgres');
    }
    await eventually(async () => (await ask(cold, 'x', {}, {}, GATEWAY_2)).status === 200, 'cold key', 20_000);
    await chargedOnce(replies);
  });
});

// Not right after a restart of Kafka: together the two can stall the worker, which is an older problem of its own (docs/TEST_REPORT.md).
describe('stored provider keys and Postgres', () => {
  it('while Postgres is away, the known ones keep working', () =>
    withStoredKey(async (ending) => {
      await down('postgres');
      try {
        for (let i = 0; i < 5; i++) {
          expect([await keyUsed(GATEWAY), await keyUsed(GATEWAY_2)]).toEqual([ending, ending]);
          await sleep(1000);
        }
      } finally {
        await up('postgres');
      }
    }));
});

describe('ClickHouse down', () => {
  it('requests are not slower, and the traces arrive afterwards', async () => {
    await down('clickhouse');
    let replies: Reply[];
    try {
      replies = await both(warm, 10);
      expect(replies.map((r) => r.status)).toEqual(replies.map(() => 200));
      expect(replies.map((r) => r.ms).sort((a, b) => a - b)[5]).toBeLessThan(500);
    } finally {
      await up('clickhouse');
    }
    await eventually(async () => (await traceOf(replies[9] as Reply)).requests.length === 1, 'trace', 40_000);
  });
});

describe('processes', () => {
  it('worker down: requests and budgets go on, and nothing is charged twice or lost', async () => {
    const small = await hookTeam({ budget_inr: 0.004 });
    await stopApp('worker');
    let replies: Reply[];
    try {
      replies = await both(warm, 10);
      expect(replies.map((r) => r.status)).toEqual(replies.map(() => 200));
      expect((await both(small, 8)).at(-1)?.status).toBe(429);
    } finally {
      await startApp('worker');
    }
    await chargedOnce(replies);
  });

  it('an eval run goes on while every gateway and the eval runner are replaced', async () => {
    const { prompts } = (await admin('GET', '/prompts')).body as { prompts: { id: string; name: string }[] };
    // Slow enough that the run is still going after all three restarts.
    for (const provider of ['openai', 'anthropic']) await fault({ provider, mode: 'slow', delay_ms: 1500, route: 'chat' });
    try {
      const started = await admin('POST', '/evals/runs', { prompt_id: prompts.find((p) => p.name === 'refund-resolution')?.id, versions: [1, 2], models: ['gpt-6-luna', 'claude-haiku-5-5'] });
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      const now = async () => (await admin('GET', `/evals/runs/${started.body.run_id}`)).body.run;
      await eventually(async () => (await now()).done > 2, 'the first cases', 60_000);
      const doneAt: number[] = [];
      for (const app of ['gateway-1', 'gateway-2', 'eval-runner'] as const) {
        await stopApp(app);
        await startApp(app);
        doneAt.push((await now()).done);
      }
      expect((await now()).status, 'still going after the last restart').not.toBe('done');
      await clearFaults();
      const run = await eventually(async () => {
        const r = await now();
        return r.status !== 'queued' && r.status !== 'running' && r;
      }, 'the run', 120_000);
      expect(run).toMatchObject({ status: 'done', done: 96, total: 96 });
      expect(doneAt.at(-1)).toBeGreaterThan(0);
      expect(run.results.filter((r: { error: string | null }) => r.error)).toEqual([]);
      expect(new Set(run.results.map((r: { case_id: string; version: number; model: string }) => `${r.case_id}/${r.version}/${r.model}`)).size).toBe(96);
    } finally {
      await clearFaults();
    }
  });

  it('a gateway that is told to stop finishes its open stream first', async () => {
    const res = await fetch(`${GATEWAY_2}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${warm}`, 'content-type': 'application/json' },
      // The in-process mock takes about two seconds for this.
      body: JSON.stringify({ model: 'mock-small', stream: true, messages: [{ role: 'user', content: 'stay open' }] }),
    });
    const [text] = await Promise.all([res.text(), sleep(300).then(() => stopApp('gateway-2'))]);
    expect(text).toContain('[DONE]');
    await startApp('gateway-2');
  });
});
