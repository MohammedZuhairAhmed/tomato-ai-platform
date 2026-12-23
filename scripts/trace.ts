/**
 * Everything the platform knows about one request, in the order it happened.
 *
 *   pnpm trace <id>             from the running system (Docker, or the native scripts if those are used)
 *   pnpm trace <id> k8s         logs from Kubernetes instead. Use scripts/k8s.sh trace <id>, which opens the stores
 *
 * <id> is what the caller has: the `x-request-id` or `x-tomato-trace-id` header, `error.trace_id` from an
 * error, a `request_id` from a log line, or the id that OpenAI or Anthropic gave for the call.
 *
 * It puts three sources together: spans from ClickHouse, charges from the Postgres ledger, and the log
 * lines of every service that carry the id. A source that is down is reported and left out.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createClickHouse, findTraceId, getTrace } from '@tomato/analytics';
import { createDb, ledgerOfTrace } from '@tomato/db';
import { formatInr } from '@tomato/shared';

const [given, where = existsSync('.data/pids/gateway-1') ? 'native' : 'docker'] = process.argv.slice(2);
if (!given || !['native', 'docker', 'k8s'].includes(where)) {
  console.error('usage: pnpm trace <trace id, request id or provider request id> [docker|native|k8s]');
  process.exit(2);
}

interface Row {
  at: number;
  from: string;
  what: string;
  detail: string;
}
const rows: Row[] = [];
const problems: string[] = [];
const attempt = async <T>(what: string, work: () => Promise<T> | T): Promise<T | null> => {
  try {
    return await work();
  } catch (e) {
    problems.push(`${what}: ${(e as Error).message.split('\n')[0]}`);
    return null;
  }
};
const short = (o: Record<string, unknown>, skip: string[] = []): string =>
  Object.entries(o)
    .filter(([k, v]) => !skip.includes(k) && v !== null && v !== '' && v !== undefined && v !== false)
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' ');

const ch = createClickHouse();
const { db, pool } = createDb({ name: 'trace', max: 1 });
const id = (await attempt('ClickHouse', () => findTraceId(ch, given))) ?? given;
const trace = await attempt('ClickHouse', () => getTrace(ch, id));
const first = Math.min(...(trace?.spans.map((s) => s.start_ms) ?? []));

const SHOWN = ['error.type', 'error.message', 'gen_ai.request.model', 'http.response.status_code', 'tomato.skipped', 'tomato.key', 'tomato.retry', 'tomato.provider_request_id', 'gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens', 'tomato.cache', 'tomato.team'];
for (const s of trace?.spans ?? []) {
  const facts = Object.fromEntries(SHOWN.filter((k) => s.attributes[k] !== undefined).map((k) => [k.replace(/^(tomato|gen_ai|http)\./, ''), s.attributes[k]]));
  rows.push({ at: s.start_ms, from: s.service, what: `span ${s.name}${s.status === 'error' ? ' FAILED' : ''}`, detail: `${s.duration_ms.toFixed(1)} ms ${short(facts)}` });
}
const charges = await attempt('Postgres', () => ledgerOfTrace(db, id, Number.isFinite(first) ? new Date(first) : new Date()));
for (const c of charges ?? []) {
  rows.push({ at: c.recorded_at.getTime(), from: 'worker', what: 'charged in the ledger', detail: `${formatInr(-c.amount_mc)} for ${c.tokens} tokens, ${c.provider}/${c.model}, ${c.team_id}, prices ${c.pricing_version}` });
}

const LOGS: Record<string, () => string> = {
  native: () => readdirSync('.data/logs').filter((f) => f.endsWith('.log')).map((f) => readFileSync(`.data/logs/${f}`, 'utf8')).join('\n'),
  docker: () => run('docker', ['compose', '--env-file', '.env', '-f', 'infra/docker-compose.yml', 'logs', '--no-log-prefix', '--no-color']),
  k8s: () => run('kubectl', [...(process.env.KUBE_CONTEXT ? ['--context', process.env.KUBE_CONTEXT] : []), '-n', 'tomato', 'logs', '-l', 'app.kubernetes.io/part-of=tomato', '--all-containers', '--tail=-1', '--max-log-requests=50']),
};
function run(command: string, args: string[]): string {
  const r = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1024 ** 3 });
  if (r.error || r.status !== 0) throw r.error ?? new Error(r.stderr.trim() || `${command} failed`);
  return r.stdout;
}
const lines = (await attempt(`Logs (${where})`, () => LOGS[where]?.() ?? ''))?.split('\n').filter((l) => l.includes(id)) ?? [];
for (const line of lines) {
  try {
    const l = JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown>;
    if (l.trace_id !== id) continue;
    const by = l.instance && l.service === 'gateway' ? String(l.instance) : String(l.service);
    rows.push({ at: Date.parse(String(l.ts)), from: by, what: `${String(l.level).toUpperCase()} ${l.msg}`, detail: short(l, ['ts', 'level', 'service', 'instance', 'msg', 'trace_id']) });
  } catch {
    // Not one of our lines.
  }
}
await Promise.allSettled([ch.close(), pool.end()]);

rows.sort((a, b) => a.at - b.at);
console.log(`Trace ${id}`);
const start = rows[0]?.at ?? 0;
if (rows.length) console.log(`Started ${new Date(start).toISOString()}. Milliseconds since then, who, what:\n`);
for (const r of rows) console.log(`${(r.at - start).toFixed(0).padStart(7)}  ${r.from.padEnd(13)} ${r.what}\n${' '.repeat(23)}${r.detail}`);
for (const p of problems) console.log(`\nLeft out, ${p}`);
if (!rows.length) console.log('Nothing found. Traces take about two seconds to arrive, and are kept for 14 days (TRACE_RETENTION_DAYS).');
process.exit(rows.length ? 0 : 1);
