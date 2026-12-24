/** What all load tests share: teams, sending, measuring, and the check that every answer was charged once. */
import { execFile, fork } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { createClickHouse } from '@tomato/analytics';
import { createDb, createTeam, sql, SYSTEM } from '@tomato/db';
import { createRedis } from '@tomato/redis';
import { EMBEDDING_MODEL, envNum, envStr } from '@tomato/shared';
import type { Message, Plan, Sample, TeamKey } from './generator.ts';

export type { Sample, TeamKey } from './generator.ts';
export const exec = promisify(execFile);
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const { db, pool } = createDb({ name: 'load', max: 4, statementTimeoutMs: 600_000 });
export const ch = createClickHouse();
export const redis = createRedis({ timeoutMs: 5000 });
export const close = async (): Promise<void> => {
  redis.disconnect();
  await Promise.allSettled([ch.close(), pool.end()]);
};

export const GATEWAYS = envStr('GATEWAYS', 'http://127.0.0.1:8080,http://127.0.0.1:8081').split(',');
/** Through the proxy, as callers do. It also notices when a gateway is gone. */
export const TARGET = envStr('TARGET', 'http://127.0.0.1:8000');
const STANDIN = envStr('STANDIN_URL', 'http://127.0.0.1:9100');
const GENERATORS = envNum('GENERATORS', 2);
export const OVERHEAD = { p95: 50, p99: 100 };

// ---------- the system under test ----------

/** The native scripts leave process ids in a folder. Otherwise it is Docker Compose. */
export const NATIVE = existsSync('.data/pids/gateway-1');
export const compose = (...args: string[]) => exec('docker', ['compose', '--env-file', '.env', '-f', 'infra/docker-compose.yml', ...args]);
type Store = 'postgres' | 'redis' | 'kafka' | 'clickhouse';
type App = 'worker' | 'gateway-1' | 'gateway-2';
const isStore = (s: Store | App): s is Store => ['postgres', 'redis', 'kafka', 'clickhouse'].includes(s);
const names = (s: Store | App): string[] => (s === 'redis' ? ['redis', 'redis-cache'] : [s]);
// Servers started by the native scripts keep running, so their output must not be waited for.
const native = (script: string, ...args: string[]) => exec('bash', ['-c', `scripts/native/${script}.sh ${args.join(' ')} >/dev/null 2>&1`]);
export const stop = (s: Store | App) => (!NATIVE ? compose('stop', ...names(s)) : isStore(s) ? native('infra', 'down', s) : native('apps', 'stop', s));
// Without --no-deps, compose would also start whatever a test has just stopped.
export const start = (s: Store | App) => (!NATIVE ? compose('up', '-d', '--wait', '--no-deps', ...names(s)) : isStore(s) ? native('infra', 'up', s) : native('apps', 'start', s));
/** No goodbye, as when the machine is gone. */
export const kill = async (s: App): Promise<void> => {
  if (NATIVE) process.kill(Number(readFileSync(`.data/pids/${s}`, 'utf8')), 'SIGKILL');
  else await compose('kill', s);
};
export const standin = (method: 'POST' | 'DELETE', body?: object) => fetch(`${STANDIN}/_control`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });

export async function ready(): Promise<void> {
  if (process.env.USE_STANDIN !== 'true' && !/^USE_STANDIN="?true"?\s*$/m.test(readFileSync('.env', 'utf8'))) throw new Error('USE_STANDIN is not true. A load test must never reach a real provider.');
  for (const url of [...GATEWAYS.map((g) => `${g}/readyz`), `${TARGET}/healthz`, `${STANDIN}/healthz`]) {
    const ok = await fetch(url).then((r) => r.ok, () => false);
    if (!ok) throw new Error(`${url} does not answer. Start the system first, see docs/LOAD_TESTS.md`);
  }
  const t = performance.now();
  await fetch(`${STANDIN}/openai/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer pace-check', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-6-luna', reasoning_effort: 'none', max_completion_tokens: 2, messages: [{ role: 'user', content: 'hi' }] }) }).then((r) => r.text());
  if (performance.now() - t < 150) throw new Error('The stand-in answers too quickly for a load test. Restart it with STANDIN_TTFB_MS=200 STANDIN_CHUNK_MS=20');
}

// ---------- teams ----------

export interface NewTeam {
  group?: string;
  weight?: number;
  rpm?: number;
  budgetInr?: number;
}
export interface LoadTeam extends TeamKey {
  id: string;
}
/** Directly into the database: the public hook allows 60 teams a minute and 2000 requests a minute each. */
export async function makeTeams(list: NewTeam[]): Promise<LoadTeam[]> {
  const run = Date.now().toString(36);
  const out: LoadTeam[] = [];
  for (const [i, t] of list.entries()) {
    const { team, apiKey } = await createTeam(
      db,
      {
        name: `load-${run}-${i}`, routing: { default: 'cheapest', routes: {} }, rpm: t.rpm ?? 60_000, createdViaEvalHook: true, expiresAt: new Date(Date.now() + 86_400_000),
        budgets: [{ period: 'monthly', limitInr: t.budgetInr ?? 1_000_000, limitTokens: null }],
      },
      SYSTEM,
    );
    out.push({ id: team.id, key: apiKey, group: t.group ?? 'all', weight: t.weight ?? 1 });
  }
  return out;
}
/** 40 teams as at a company: three of them make half of the traffic. */
export async function companyTeams(): Promise<LoadTeam[]> {
  const teams = await makeTeams(Array.from({ length: 40 }, (_, i) => ({ weight: i < 3 ? 1 / 6 : 0.5 / 37 })));
  // Every gateway meets every key once. A key it has never seen cannot be checked while Postgres is away, which is right, but not what is tested here.
  for (const { key } of teams) await Promise.all(GATEWAYS.map((g) => fetch(`${g}/v1/models`, { headers: { authorization: `Bearer ${key}` } }).then((r) => r.text())));
  return teams;
}

// ---------- sending ----------

export interface Run {
  startAt: number;
  endAt: number;
  samples: Sample[];
  /** How busy the busiest sending process was, 0 to 1. Above 0.8 the numbers are about it, not about the gateway. */
  generatorBusy: number;
}
export async function send(phases: Plan['phases'], teams: TeamKey[], opts: { simple?: boolean; onSamples?: (s: Sample[]) => void } = {}): Promise<Run> {
  const startAt = Date.now() + 1500;
  const samples: Sample[] = [];
  const busy = await Promise.all(
    Array.from({ length: GENERATORS }, () =>
      new Promise<number>((resolve, reject) => {
        const child = fork(new URL('./generator.ts', import.meta.url), { execArgv: ['--import', 'tsx'] });
        let result: number | null = null;
        child.on('message', (m: Message) => {
          if ('samples' in m) {
            for (const s of m.samples) samples.push(s);
            opts.onSamples?.(m.samples);
          } else result = m.busy;
        });
        child.on('exit', () => (result === null ? reject(new Error('a sending process ended early')) : resolve(result)));
        child.send({ target: TARGET, share: 1 / GENERATORS, startAt, phases, teams: teams.map(({ key, group, weight }) => ({ key, group, weight })), simple: opts.simple ?? false } satisfies Plan);
      }),
    ),
  );
  return { startAt, endAt: Date.now(), samples, generatorBusy: Math.max(...busy) };
}

// ---------- numbers ----------

export const percentile = (values: number[], p: number): number => {
  const v = [...values].sort((a, b) => a - b);
  return v[Math.min(v.length - 1, Math.floor(v.length * p))] ?? Number.NaN;
};
export const good = (s: Sample): boolean => s.status === 200 && s.code === '';
/** 429 and 503 "overloaded" are the system protecting itself, if they say when to come back. */
export const refused = (s: Sample): boolean => (s.status === 429 || (s.status === 503 && s.code === 'overloaded')) && s.retryAfter;
export const broken = (list: Sample[]): Sample[] => list.filter((s) => !good(s) && !refused(s));
export function tally(list: Sample[]): string {
  const n = new Map<string, number>();
  for (const s of list) n.set(`${s.status || 'no answer'} ${s.code}`, (n.get(`${s.status || 'no answer'} ${s.code}`) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} x ${k}`).join(', ') || 'none';
}

export interface Overhead {
  n: number;
  p50: number;
  p95: number;
  p99: number;
}
/** Time inside the gateway, from its own traces. Waits until the traces of the period have arrived. */
export async function overhead(teams: LoadTeam[], from: number, to: number): Promise<Overhead> {
  const q = async (): Promise<Overhead> => {
    const r = await ch.query({
      query: `SELECT count() AS n, quantile(0.5)(overhead_ms) AS p50, quantile(0.95)(overhead_ms) AS p95, quantile(0.99)(overhead_ms) AS p99 FROM requests FINAL
              WHERE team_id IN {teams:Array(String)} AND status = 200 AND ts >= fromUnixTimestamp64Milli({from:Int64}) AND ts < fromUnixTimestamp64Milli({to:Int64})`,
      query_params: { teams: teams.map((t) => t.id), from: Math.round(from), to: Math.round(to) }, format: 'JSONEachRow',
    });
    return (await r.json<Overhead>())[0] as Overhead;
  };
  let last = await q();
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    const now = await q();
    if (now.n > 0 && now.n === last.n) return now;
    last = now;
  }
  return last;
}

export interface Charged {
  answered: number;
  missing: string[];
  double: string[];
  /** Seconds until the last charge was there. */
  caughtUpS: number;
}
/** Every answer that did not come from the cache is in the ledger, and in it once. */
export async function checkLedger(teams: LoadTeam[], run: Run, waitS = 120): Promise<Charged> {
  const wanted = new Set(run.samples.filter((s) => good(s) && !s.hit).map((s) => s.trace));
  const began = Date.now();
  for (;;) {
    const r = await db.execute<{ trace_id: string; events: number }>(sql`
      select trace_id, count(distinct event_id)::int as events from ledger_entries
      where team_id = any(${sql.param(teams.map((t) => t.id))}::text[]) and kind = 'usage' and model <> ${EMBEDDING_MODEL.id} and ts >= ${new Date(run.startAt - 5000)} group by trace_id`);
    const seen = new Map(r.rows.map((x) => [x.trace_id, x.events]));
    const missing = [...wanted].filter((t) => !seen.has(t));
    if (missing.length === 0 || Date.now() - began > waitS * 1000) {
      return { answered: wanted.size, missing, double: [...seen].filter(([, n]) => n > 1).map(([t]) => t), caughtUpS: (Date.now() - run.endAt) / 1000 };
    }
    await sleep(500);
  }
}
export const ledgerText = (c: Charged): string =>
  `${c.answered} answers to charge, ${c.missing.length} missing${c.missing.length ? ` (e.g. ${c.missing[0]})` : ''}, ${c.double.length} double, complete ${c.caughtUpS.toFixed(1)} s after the end`;
export const ledgerOk = (c: Charged): boolean => c.missing.length === 0 && c.double.length === 0;

// ---------- watching the machines ----------

export interface Reading {
  at: number;
  /** Cores in use since the last reading, and megabytes, per part of the system. */
  parts: Record<string, { cores: number; mb: number }>;
  gateways: { mb: number; heapMb: number; lagMs: number; inFlight: number; spool: number }[];
  pgConnections: number;
}
const gatewayReading = async (url: string): Promise<Reading['gateways'][number]> => {
  const t = await fetch(`${url}/metrics`, { signal: AbortSignal.timeout(3000) }).then((r) => r.text(), () => '');
  const v = (name: string): number => Number(new RegExp(`^${name} (\\S+)$`, 'm').exec(t)?.[1] ?? Number.NaN);
  return { mb: v('process_resident_memory_bytes') / 1e6, heapMb: v('nodejs_heap_size_used_bytes') / 1e6, lagMs: v('nodejs_eventloop_lag_p99_seconds') * 1000, inFlight: v('gateway_in_flight'), spool: v('gateway_usage_spool_depth') };
};
async function partsNative(last: Map<string, [number, number]>): Promise<Reading['parts']> {
  const { stdout } = await exec('bash', ['-c', 'for f in .data/pids/* .data/redis-*.pid .data/kafka.pid .data/clickhouse.pid; do [ -f "$f" ] && echo "$(basename "$f" .pid) $(ps -o cputimes=,rss= -p "$(cat "$f")")"; done; echo "postgres $(ps -C postgres -o cputimes=,rss= | awk \'{c+=$1; r+=$2} END {print c, r}\')"']);
  const now = Date.now() / 1000;
  const out: Reading['parts'] = {};
  for (const line of stdout.trim().split('\n')) {
    const [name, cpu, rss] = line.trim().split(/\s+/);
    if (!name || rss === undefined) continue;
    const [at, before] = last.get(name) ?? [now, Number(cpu)];
    last.set(name, [now, Number(cpu)]);
    out[name] = { cores: now > at ? (Number(cpu) - before) / (now - at) : 0, mb: Number(rss) / 1024 };
  }
  return out;
}
async function partsDocker(): Promise<Reading['parts']> {
  const { stdout: ids } = await compose('ps', '-q');
  const { stdout } = await exec('docker', ['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}', ...ids.trim().split('\n')]);
  const mb = (s: string): number => Number.parseFloat(s) * (/GiB/.test(s) ? 1024 : /KiB/.test(s) ? 1 / 1024 : 1);
  return Object.fromEntries(
    stdout.trim().split('\n').map((l) => {
      const [name = '', cpu = '0', mem = '0'] = l.split('|');
      // tomato-load-gateway-1-1: the project comes first and the number of the copy last.
      return [name.replace(/^tomato(-load)?-/, '').replace(/-\d+$/, ''), { cores: Number.parseFloat(cpu) / 100, mb: mb(mem.split('/')[0] ?? '0') }];
    }),
  );
}
/** Takes a reading every few seconds until it is stopped. */
export function watch(everyMs = 3000): () => Promise<Reading[]> {
  const readings: Reading[] = [];
  const last = new Map<string, [number, number]>();
  let on = true;
  const loop = (async () => {
    while (on) {
      const at = Date.now();
      const [parts, gateways, pg] = await Promise.all([
        (NATIVE ? partsNative(last) : partsDocker()).catch(() => ({})),
        Promise.all(GATEWAYS.map(gatewayReading)),
        pool.query<{ n: number }>('select count(*)::int as n from pg_stat_activity').then((r) => r.rows[0]?.n ?? 0, () => Number.NaN),
      ]);
      readings.push({ at, parts, gateways, pgConnections: pg });
      while (on && Date.now() - at < everyMs) await sleep(100);
    }
  })();
  return async () => {
    on = false;
    await loop;
    return readings;
  };
}
export const mean = (v: number[]): number => v.filter(Number.isFinite).reduce((a, b, _, all) => a + b / all.length, 0);
/** Average cores per part between two moments. */
export function cores(readings: Reading[], from: number, to: number): Record<string, number> {
  const inside = readings.filter((r) => r.at >= from + 3000 && r.at <= to + 1500);
  const all = [...new Set(inside.flatMap((r) => Object.keys(r.parts)))];
  return Object.fromEntries(all.map((n) => [n, mean(inside.map((r) => r.parts[n]?.cores ?? Number.NaN))]));
}
export const coresText = (c: Record<string, number>): string => Object.entries(c).filter(([, v]) => v >= 0.05).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(', ');
/** Node programs have one core. Above 80 % of it the stand-in, and not the gateway, sets the pace. */
export const invalid = (c: Record<string, number>, generatorBusy: number): string => {
  const s = c['provider-standin'] ?? c.standin ?? 0;
  return generatorBusy > 0.8 ? `the sending program was ${(generatorBusy * 100).toFixed(0)}% busy, use GENERATORS=${GENERATORS + 2}` : s > 0.8 ? `the stand-in used ${s.toFixed(2)} cores` : '';
};

// ---------- reports ----------

export interface Report {
  test: string;
  passed: boolean;
  at: string;
  data: Record<string, unknown>;
}
export function save(test: string, passed: boolean, data: Record<string, unknown>): void {
  mkdirSync('reports', { recursive: true });
  writeFileSync(`reports/${test}.json`, JSON.stringify({ test, passed, at: new Date().toISOString(), data } satisfies Report, null, 2));
  if (!passed) process.exitCode = 1;
  console.log(`\n${passed ? 'PASS' : 'FAIL'}  ${test}   (reports/${test}.json)`);
}
export const load = (test: string): Report | null => (existsSync(`reports/${test}.json`) ? (JSON.parse(readFileSync(`reports/${test}.json`, 'utf8')) as Report) : null);
/** The load that the mix test found the system can carry, in requests per second. */
export function claimed(): number {
  const rps = Number(process.env.CLAIM_RPS ?? (load('mix')?.data.claimed_rps as number | undefined));
  if (!rps) throw new Error('Run `pnpm load mix` first, or set CLAIM_RPS: this test needs to know what the system can carry.');
  return rps;
}
export const row = (...cells: [string | number, number][]): string => cells.map(([v, w]) => String(v).padStart(w)).join('  ');
