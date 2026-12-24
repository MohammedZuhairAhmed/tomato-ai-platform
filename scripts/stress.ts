/**
 * Stress test: raises the load step by step until something gives, and says what one gateway can carry.
 *
 *   pnpm stress                                       streams, 50 to 800 at a time, against both gateways
 *   GATEWAYS=http://127.0.0.1:8080 pnpm stress        one gateway only
 *   LEVELS=100,200,400 LEVEL_S=30 pnpm stress         other steps, longer
 *   SHAPE=short pnpm stress                           short answers without streaming: requests per second
 *
 * Every step keeps N requests open for LEVEL_S seconds and then prints one line. Half of the requests go to
 * each provider, and half of them use the cache path (all questions are new, so that is the longest path).
 * At the end it compares the number of answers with the number of charges in the ledger: load must not lose any.
 *
 * Needs the provider stand-in at a realistic pace (STANDIN_TTFB_MS=200 STANDIN_CHUNK_MS=20),
 * EVAL_HOOKS_ENABLED=true and DAILY_CAP_INR_EVAL=100000, or the daily cap for test teams stops it.
 * CPU and memory come from the /metrics of each gateway, so give the addresses of the gateways and not
 * of a load balancer. Behind one, as in Kubernetes, set GATEWAY_METRICS=false. Client, stand-in and stores usually share the computer: when it is full, the
 * numbers are those of the computer. "cores" is the figure to carry over: CPU used by one gateway.
 */
import { createClickHouse } from '@tomato/analytics';
import { and, count, createDb, eq, inArray, schema } from '@tomato/db';
import { envBool, envNum, envStr, sha256 } from '@tomato/shared';
import { Agent, request } from 'undici';

const GATEWAYS = envStr('GATEWAYS', 'http://127.0.0.1:8080,http://127.0.0.1:8081').split(',');
const SHAPE = envStr('SHAPE', 'stream') as 'stream' | 'short';
const LEVELS = envStr('LEVELS', SHAPE === 'stream' ? '50,100,200,400,600,800' : '25,50,100,200,300').split(',').map(Number);
const LEVEL_S = envNum('LEVEL_S', 12);
const TARGET_MS = envNum('TARGET_OVERHEAD_MS', 50);
/** Test teams may send 2000 requests a minute each and have 100 open. */
const PER_TEAM = SHAPE === 'stream' ? 60 : 6;
const dispatcher = new Agent({ connections: 2000, pipelining: 1 });

const percentile = (values: number[], p: number): number => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? Number.NaN;
const word = (): string => Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function newKey(): Promise<string> {
  const r = await request(`${GATEWAYS[0]}/api/eval/team`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rpm: 2000, budget_inr: 1000 }) });
  const body = (await r.body.json()) as { api_key?: string };
  if (!body.api_key) throw new Error(`no test team: ${JSON.stringify(body)}. Wait a minute between runs`);
  return body.api_key;
}

interface Level {
  from: number;
  to: number;
  ok: number;
  ttfb: number[];
  failures: Map<string, number>;
}

async function one(n: number, key: string, level: Level): Promise<void> {
  const started = performance.now();
  const stream = SHAPE === 'stream';
  try {
    const res = await request(`${GATEWAYS[n % GATEWAYS.length]}/v1/chat/completions`, {
      method: 'POST', dispatcher, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: (n >> 1) % 2 ? 'gpt-6-luna' : 'claude-haiku-5-5', stream, ...((n >> 2) % 2 ? { temperature: 0.7 } : {}), ...(stream ? {} : { max_tokens: 8 }),
        messages: [{ role: 'user', content: `Write 100 words about delivery question ${word()} ${word()}` }],
      }),
    });
    let first = 0;
    let tail = '';
    for await (const chunk of res.body) {
      first ||= performance.now() - started;
      tail = (tail + (chunk as Buffer).toString('latin1')).slice(-300);
    }
    if (res.statusCode === 200 && (!stream || tail.includes('[DONE]'))) {
      level.ok++;
      level.ttfb.push(first);
    } else {
      fail(level, `${res.statusCode} ${/"code":"(\w+)"/.exec(tail)?.[1] ?? 'stream cut'}`);
      // As asked by Retry-After. A gateway that has too much to do refuses new requests.
      if (res.headers['retry-after']) await new Promise((r) => setTimeout(r, 1000));
    }
  } catch (e) {
    fail(level, (e as Error).message);
  }
}
const fail = (l: Level, why: string): void => void l.failures.set(why, (l.failures.get(why) ?? 0) + 1);

interface Usage {
  cpu: number;
  mb: number;
  lagMs: number;
}
async function usage(gateway: string): Promise<Usage> {
  if (!envBool('GATEWAY_METRICS', true)) return { cpu: Number.NaN, mb: Number.NaN, lagMs: Number.NaN };
  const text = await (await request(`${gateway}/metrics`)).body.text();
  const value = (name: string): number => Number(new RegExp(`^${name} (\\S+)$`, 'm').exec(text)?.[1] ?? Number.NaN);
  return { cpu: value('process_cpu_seconds_total'), mb: value('process_resident_memory_bytes') / 1e6, lagMs: value('nodejs_eventloop_lag_p99_seconds') * 1000 };
}

const keys = await Promise.all(Array.from({ length: Math.min(55, Math.ceil(Math.max(...LEVELS) / PER_TEAM)) }, newKey));
const { db, pool } = createDb({ name: 'stress', max: 1 });
const ch = createClickHouse();
const teams = (await db.select({ id: schema.apiKeys.teamId }).from(schema.apiKeys).where(inArray(schema.apiKeys.keyHash, keys.map(sha256)))).map((r) => r.id);

let n = 0;
let answered = 0;
async function run(open: number, seconds: number, ramp: number): Promise<{ level: Level; cores: number[]; mb: number[]; lag: number[] }> {
  const level: Level = { from: 0, to: 0, ok: 0, ttfb: [], failures: new Map() };
  const until = Date.now() + ramp + seconds * 1000;
  const users = Array.from({ length: open }, async (_, i) => {
    await sleep((i * ramp) / open);
    while (Date.now() < until) await one(n++, keys[i % keys.length] as string, level);
  });
  await sleep(ramp);
  const before = await Promise.all(GATEWAYS.map(usage));
  level.from = Date.now();
  await sleep(until - Date.now());
  const after = await Promise.all(GATEWAYS.map(usage));
  level.to = Date.now();
  await Promise.all(users);
  const s = (level.to - level.from) / 1000;
  answered += level.ok;
  return { level, cores: after.map((a, i) => (a.cpu - (before[i] as Usage).cpu) / s), mb: after.map((a) => a.mb), lag: after.map((a) => a.lagMs) };
}

const began = Date.now();
await run(20, 3, 500);
const results: { open: number; r: Awaited<ReturnType<typeof run>> }[] = [];
console.log(`${GATEWAYS.length} gateway(s), ${SHAPE === 'stream' ? 'streams of about 130 pieces' : 'short answers, no streaming'}, ${LEVEL_S} s per step\n`);
for (const open of LEVELS) {
  results.push({ open, r: await run(open, LEVEL_S, Math.min(3000, open * 10)) });
  const r = results.at(-1)?.r as Awaited<ReturnType<typeof run>>;
  const failed = [...r.level.failures].map(([k, v]) => `${v} x ${k}`).join(', ');
  process.stderr.write(`  ${open} open: ${r.level.ok} answered, ${failed || 'none failed'}\n`);
}
const loadEnded = Date.now();

// Every answered request must be in the ledger. Two lines appear when a provider was tried twice, so events are counted.
let charged = 0;
let caughtUp = 0;
for (let i = 0; i < 120 && charged < answered; i++) {
  const [row] = await db.select({ n: count(schema.ledgerEntries.eventId) }).from(schema.ledgerEntries).where(and(inArray(schema.ledgerEntries.teamId, teams), eq(schema.ledgerEntries.kind, 'usage'), eq(schema.ledgerEntries.line, 0)));
  charged = row?.n ?? 0;
  caughtUp = Date.now() - loadEnded;
  if (charged < answered) await sleep(500);
}
const overhead = async (from: number, to: number): Promise<[number, number]> => {
  const q = await ch.query({
    query: 'SELECT quantile(0.5)(overhead_ms) AS p50, quantile(0.95)(overhead_ms) AS p95 FROM requests FINAL WHERE team_id IN {teams:Array(String)} AND status = 200 AND ts >= fromUnixTimestamp64Milli({from:Int64}) AND ts < fromUnixTimestamp64Milli({to:Int64})',
    query_params: { teams, from, to }, format: 'JSONEachRow',
  });
  const [row] = await q.json<{ p50: number; p95: number }>();
  return [row?.p50 ?? Number.NaN, row?.p95 ?? Number.NaN];
};
await sleep(3000);

console.log('  open   per second   failed   first byte p50/p95   overhead p50/p95   cores per gateway   memory        loop lag p99');
let best = 0;
for (const { open, r } of results) {
  const { level } = r;
  const failed = [...level.failures.values()].reduce((a, b) => a + b, 0);
  const [p50, p95] = await overhead(level.from, level.to);
  if (failed === 0 && p95 < TARGET_MS) best = Math.max(best, open);
  const each = (v: number[], digits = 0) => v.map((x) => x.toFixed(digits)).join(' / ');
  console.log(
    `${String(open).padStart(6)}   ${(level.ok / ((level.to - level.from) / 1000)).toFixed(0).padStart(10)}   ${String(failed).padStart(6)}   ${`${percentile(level.ttfb, 0.5).toFixed(0)} / ${percentile(level.ttfb, 0.95).toFixed(0)} ms`.padStart(18)}   ${`${p50.toFixed(1)} / ${p95.toFixed(1)} ms`.padStart(16)}   ${each(r.cores, 2).padStart(17)}   ${`${each(r.mb)} MB`.padStart(12)}   ${each(r.lag)} ms`,
  );
}
console.log(`\nMost with no failure and overhead p95 under ${TARGET_MS} ms: ${best} at a time.`);
console.log(`Ledger: ${charged} of ${answered} answered requests are charged${charged >= answered ? `, the last one ${(caughtUp / 1000).toFixed(1)} s after the load ended` : ''}. Whole test: ${((Date.now() - began) / 1000).toFixed(0)} s.`);
await Promise.all([ch.close(), pool.end(), dispatcher.close()]);
process.exit(best > 0 && charged >= answered ? 0 : 1);
