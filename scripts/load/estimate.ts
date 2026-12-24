/** What production needs. Every line says whether its input was measured, and shows the formula. */
import { load, save } from './lib.ts';

const STREAM_S = 5;
/** Nothing runs at its limit: room for a spike, and for one part of three being away. */
const HEADROOM = 0.6;
const LEVELS = [100, 1000, 20_000];

interface MixData {
  claimed_rps: number;
  gateways: number;
  claimed: { open: number; cores: Record<string, number>; redis_commands_per_request: number; redis_ms_per_request: number; bytes_per_request: number; pg_connections: number; cache_hit_rate: number };
}

export async function estimate(): Promise<void> {
  const mix = load('mix')?.data as unknown as MixData | undefined;
  if (!mix?.claimed) throw new Error('Run `pnpm load mix` first.');
  const c = mix.claimed;
  const gatewayCores = ['gateway-1', 'gateway-2'].reduce((a, n) => a + (c.cores[n] ?? 0), 0);
  const streamsPerCore = c.open / Math.max(0.01, gatewayCores);
  const chargesPerWorker = load('worker')?.data.per_second as number | undefined;
  const charges = 2 - c.cache_hit_rate;
  const rows: [string, string, (rps: number) => string, string][] = [
    ['Open requests', 'calculated', (r) => fmt(r * STREAM_S), `requests per second x ${STREAM_S} s`],
    ['Gateways of one core', 'calculated from measured', (r) => fmt(Math.max(2, (r * STREAM_S) / (streamsPerCore * HEADROOM))), `open requests / (${streamsPerCore.toFixed(0)} per core measured x ${HEADROOM})`],
    ['Workers for billing', chargesPerWorker ? 'calculated from measured' : 'NOT MEASURED, run pnpm load worker', (r) => (chargesPerWorker ? fmt(Math.max(1, (r * charges) / (chargesPerWorker * HEADROOM))) : '?'), `charges (${charges.toFixed(2)} per request at most, with embeddings) / (${chargesPerWorker?.toFixed(0) ?? '?'} per second measured x ${HEADROOM})`],
    ['Kafka partitions', 'calculated', (r) => fmt(chargesPerWorker ? Math.max(12, (2 * r * charges) / (chargesPerWorker * HEADROOM)) : 12), 'twice the workers, at least 12, because adding some later moves teams'],
    ['Redis commands per second', 'calculated from measured', (r) => fmt(r * c.redis_commands_per_request), `${c.redis_commands_per_request.toFixed(1)} per request measured`],
    ['Redis of one core, for limits', 'calculated from measured', (r) => fmt(Math.max(1, (r * c.redis_ms_per_request) / 1000 / HEADROOM)), `${c.redis_ms_per_request.toFixed(2)} ms of its core per request measured, at ${HEADROOM * 100}% use. Team keys can be spread over a cluster`],
    ['Postgres connections', 'calculated', (r) => fmt(Math.max(2, (r * STREAM_S) / (streamsPerCore * HEADROOM)) * 10 + 40), '10 per gateway + 40 for the others. Above about 200: PgBouncer'],
    ['Ledger lines per day', 'calculated', (r) => fmt(r * charges * 86_400 * 0.4), 'charges per second x a day, at 40% of the peak on average'],
    ['Trace rows per day', 'calculated', (r) => fmt(r * 9 * 86_400 * 0.4), 'about 9 rows per request (1 request, 7 spans, 1 payload)'],
    ['To callers, Mbit per second', 'calculated from measured', (r) => fmt((r * c.bytes_per_request * 8) / 1e6), `${(c.bytes_per_request / 1000).toFixed(1)} KB per answer measured`],
    ['Tokens per minute at the providers', 'guess', (r) => fmt(r * 60 * 700), '700 tokens per request. This is their limit, not ours, and usually the first to be reached'],
  ];
  console.log(`From the measured load: ${mix.claimed_rps} requests per second, ${c.open} open at once, ${gatewayCores.toFixed(2)} cores in ${mix.gateways} gateways\n`);
  console.log(`${'Requests per second at the peak'.padEnd(36)}${LEVELS.map((l) => fmt(l).padStart(14)).join('')}`);
  for (const [name, source, f, formula] of rows) console.log(`${name.padEnd(36)}${LEVELS.map((l) => f(l).padStart(14)).join('')}   ${source}: ${formula}`);
  console.log('\nOne computer cannot show whether the last column is true: that needs a cluster, and load from many machines.');
  save('estimate', true, { from: mix.claimed_rps, streams_per_core: streamsPerCore, rows: rows.map(([name, source, f, formula]) => ({ name, source, formula, values: Object.fromEntries(LEVELS.map((l) => [l, f(l)])) })) });
}
const fmt = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} bn` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} m` : Math.ceil(n).toLocaleString('en-US'));
