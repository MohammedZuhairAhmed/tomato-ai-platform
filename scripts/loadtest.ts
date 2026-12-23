/**
 * Load test: many streams at once, and how much time the gateway itself adds.
 *
 *   pnpm loadtest                                  50 streams at a time, 500 in total
 *   CONCURRENCY=100 TOTAL=2000 pnpm loadtest
 *   RAMP_MS=0 pnpm loadtest                        all streams start in the same instant, and stay in step
 *
 * Needs the running system with the provider stand-in and EVAL_HOOKS_ENABLED=true. It measures twice:
 *   from outside  the same streams sent straight to the stand-in and through the gateway
 *   from inside   overhead_ms on every trace: total time minus the time spent waiting for providers
 * Every question is new, so every request takes the longest path: cache lookup, embedding, vector
 * search, routing, provider, ledger event and trace.
 */
import { createClickHouse } from '@tomato/analytics';
import { createDb, eq, schema } from '@tomato/db';
import { envNum, envStr, sha256 } from '@tomato/shared';

const GATEWAY = envStr('GATEWAY_URL', 'http://127.0.0.1:8080');
const STANDIN = envStr('OPENAI_BASE_URL', 'http://127.0.0.1:9100/openai/v1');
const CONCURRENCY = envNum('CONCURRENCY', 50);
const TOTAL = envNum('TOTAL', 500);
/** Streams start spread over this time, as users would. */
const RAMP_MS = envNum('RAMP_MS', 3000);
const MODEL = 'gpt-6-luna';

interface Sample {
  ttfb: number;
  total: number;
  ok: boolean;
}
const percentile = (values: number[], p: number): number => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? Number.NaN;
const show = (name: string, values: number[]) =>
  console.log(`${name.padEnd(44)} p50 ${percentile(values, 0.5).toFixed(1).padStart(7)}   p95 ${percentile(values, 0.95).toFixed(1).padStart(7)}   p99 ${percentile(values, 0.99).toFixed(1).padStart(7)} ms`);

/** Letters only: a new number would tell the cache at once that nothing can match. */
const word = (): string => Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');

async function oneStream(url: string, key: string, extra: object): Promise<Sample> {
  const started = performance.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: `Write 100 words about delivery question ${word()} ${word()}` }], ...extra }),
  });
  let ttfb = 0;
  let tail = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body ?? []) {
    ttfb ||= performance.now() - started;
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-200);
  }
  return { ttfb, total: performance.now() - started, ok: res.status === 200 && tail.includes('[DONE]') };
}

/** Keeps exactly CONCURRENCY streams open until `total` are done. */
async function run(url: string, key: string, total: number, extra: object = {}): Promise<{ samples: Sample[]; seconds: number }> {
  const samples: Sample[] = [];
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async (_, n) => {
      await new Promise((r) => setTimeout(r, (n * RAMP_MS) / CONCURRENCY));
      while (next++ < total) samples.push(await oneStream(url, key, extra));
    }),
  );
  return { samples, seconds: (performance.now() - started) / 1000 };
}

const hook = await fetch(`${GATEWAY}/api/eval/team`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rpm: 2000, budget_inr: 1000 }) });
const { api_key: key } = (await hook.json()) as { api_key: string };
const direct = { url: `${STANDIN}/chat/completions`, extra: { reasoning_effort: 'none' } };
const gateway = `${GATEWAY}/v1/chat/completions`;

// Short answers first. A process that has just started is slower until its code is compiled, and the
// numbers here are for a running system. See the README for the first second after a start.
await run(direct.url, 'warm-up', CONCURRENCY, { ...direct.extra, max_completion_tokens: 5 });
await run(gateway, key, CONCURRENCY * 6, { max_tokens: 5 });
const from = Date.now();
const a = await run(direct.url, 'load-test', Math.min(TOTAL, 200), direct.extra);
const b = await run(gateway, key, TOTAL);
const failed = b.samples.filter((s) => !s.ok).length;

console.log(`\n${TOTAL} streams through the gateway, ${CONCURRENCY} at a time: ${failed} failed, ${(TOTAL / b.seconds).toFixed(0)} streams per second\n`);
show('Straight to the stand-in: first byte', a.samples.map((s) => s.ttfb));
show('Through the gateway: first byte', b.samples.map((s) => s.ttfb));
show('Straight to the stand-in: whole stream', a.samples.map((s) => s.total));
show('Through the gateway: whole stream', b.samples.map((s) => s.total));

const { db, pool } = createDb({ name: 'loadtest', max: 1 });
const ch = createClickHouse();
const [row] = await db.select({ team: schema.apiKeys.teamId }).from(schema.apiKeys).where(eq(schema.apiKeys.keyHash, sha256(key)));
let overhead: number[] = [];
for (let i = 0; i < 60 && overhead.length < TOTAL; i++) {
  await new Promise((r) => setTimeout(r, 500));
  const q = await ch.query({ query: 'SELECT overhead_ms FROM requests FINAL WHERE team_id = {team:String} AND ts >= fromUnixTimestamp64Milli({from:Int64})', query_params: { team: row?.team, from }, format: 'JSONEachRow' });
  overhead = (await q.json<{ overhead_ms: number }>()).map((r) => r.overhead_ms);
}
show(`Gateway overhead (${overhead.length} traces)`, overhead);
await Promise.all([ch.close(), pool.end()]);
const p95 = percentile(overhead, 0.95);
console.log(`\nTarget: overhead p95 under 50 ms. ${p95 < 50 && failed === 0 && overhead.length >= TOTAL ? 'Met.' : 'NOT met.'}`);
process.exit(p95 < 50 && failed === 0 ? 0 : 1);
