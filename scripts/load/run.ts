/**
 * Load tests for production scale. docs/LOAD_TESTS.md explains each one and how to read the result.
 *
 *   pnpm load mix         a realistic mix, faster and faster, until a limit breaks. Finds the load we may claim
 *   pnpm load spike       ten times the normal load within a second
 *   pnpm load noisy       one team sends 20 times its limit. Do the others notice?
 *   pnpm load limits      500 requests at once against a limit of 100, and 300 against a budget for 50
 *   pnpm load worker      how many charges a second the worker writes, after a pile-up
 *   pnpm load bigdata     millions of rows, 10,000 teams and a big cache        (bigdata clean  removes them)
 *   pnpm load failures    each store, the worker, a gateway and a provider go away under load
 *   pnpm load soak        MINUTES=60 at 60 % of the claimed load
 *   pnpm load estimate    what production needs, calculated from the measurements above
 *
 *   pnpm load all         everything above except the soak, about 35 minutes
 *
 * All model calls go to the stand-in. Nothing here can reach a real provider: ready() refuses it.
 */
import { spawn } from 'node:child_process';
import { EventProducer } from '@tomato/kafka';
import { envNum, newTraceId, newUlid, TOPICS, type UsageEvent } from '@tomato/shared';
import { request } from 'undici';
import { sql } from '@tomato/db';
import { bigdata } from './bigdata.ts';
import { estimate } from './estimate.ts';
import {
  broken, checkLedger, claimed, close, companyTeams, cores, coresText, db, GATEWAYS, good, invalid, kill, ledgerOk, ledgerText, type LoadTeam, makeTeams, mean, OVERHEAD, overhead,
  percentile, ready, redis, refused, row, type Run, type Sample, save, send, sleep, standin, start, stop, TARGET, tally, watch,
} from './lib.ts';

const during = (run: Run, fromS: number, toS: number): Sample[] => run.samples.filter((s) => s.at >= fromS * 1000 && s.at < toS * 1000);
const ms = (n: number): string => `${n.toFixed(1)} ms`;

/** Opens connections and compiles the code, so that the first seconds of a test are not about that. */
const warmUp = async (teams: LoadTeam[]): Promise<void> => void (await send([{ rps: 15, seconds: 5 }], teams));

async function mix(): Promise<void> {
  const steps = (process.env.STEPS ?? '10,20,30,40,60,80,100,130,160').split(',').map(Number);
  const seconds = envNum('STEP_S', 30);
  const teams = await companyTeams();
  await warmUp(teams);
  console.log(`Requests per second, ${seconds} s each. 70% streams, 20% short, 10% tool calls; 40 teams; 30% repeated questions; 10% with a phone number\n`);
  console.log(row(['rps', 5], ['open', 6], ['answered', 9], ['refused', 8], ['broken', 7], ['cache', 6], ['first byte p50/p95', 20], ['overhead p50/p95/p99', 24], ['CPU cores', 0]));
  let best: Record<string, unknown> | null = null;
  const table: Record<string, unknown>[] = [];
  let note = '';
  for (const rps of steps) {
    const redis0 = await redisUse();
    const stopWatch = watch();
    const run = await send([{ rps, seconds }], teams);
    const readings = await stopWatch();
    const redis1 = await redisUse();
    // The first quarter is left out: streams are still piling up to their normal number.
    const from = seconds / 4;
    const list = during(run, from, seconds);
    const o = await overhead(teams, run.startAt + from * 1000, run.startAt + seconds * 1000);
    const c = cores(readings, run.startAt + from * 1000, run.startAt + seconds * 1000);
    const why = invalid(c, run.generatorBusy);
    const bad = broken(run.samples);
    const ledger = await checkLedger(teams, run);
    const ttfb = list.filter(good).map((s) => s.ttfb);
    const open = Math.max(...readings.map((r) => r.gateways.reduce((a, g) => a + (g.inFlight || 0), 0)));
    const ok = !bad.length && o.p95 < OVERHEAD.p95 && o.p99 < OVERHEAD.p99 && ledgerOk(ledger) && !run.samples.some(refused);
    const step = {
      rps, open, answered: run.samples.filter(good).length, refused: run.samples.filter(refused).length, broken: tally(bad), cache_hit_rate: run.samples.filter((s) => s.hit).length / run.samples.length,
      ttfb_p50: percentile(ttfb, 0.5), ttfb_p95: percentile(ttfb, 0.95), overhead: o, cores: c, pg_connections: Math.max(...readings.map((r) => r.pgConnections)),
      redis_commands_per_request: (redis1.commands - redis0.commands) / run.samples.length, redis_ms_per_request: ((redis1.cpuS - redis0.cpuS) * 1000) / run.samples.length, bytes_per_request: mean(run.samples.map((s) => s.bytes)), gateway_mb: readings.at(-1)?.gateways.map((g) => Math.round(g.mb)), ledger: ledgerText(ledger), passed: ok, invalid: why,
    };
    table.push(step);
    console.log(row([rps, 5], [open, 6], [step.answered, 9], [step.refused, 8], [bad.length, 7], [`${(step.cache_hit_rate * 100).toFixed(0)}%`, 6], [`${step.ttfb_p50.toFixed(0)} / ${step.ttfb_p95.toFixed(0)} ms`, 20], [`${o.p50.toFixed(1)} / ${o.p95.toFixed(1)} / ${o.p99.toFixed(1)}`, 24], [coresText(c), 0]));
    if (bad.length) console.log(`       broken: ${tally(bad)}, for example trace ${bad[0]?.trace || 'none'}`);
    if (!ledgerOk(ledger)) console.log(`       ledger: ${ledgerText(ledger)}`);
    if (why) {
      note = `Stopped at ${rps}: ${why}. The real limit may be higher.`;
      break;
    }
    if (!ok) break;
    best = step;
  }
  const claimed_rps = (best?.rps as number | undefined) ?? 0;
  console.log(`\nClaimed: ${claimed_rps} requests per second, ${best?.open ?? 0} open at once, with ${GATEWAYS.length} gateways. ${note}`);
  save('mix', claimed_rps > 0, { claimed_rps, claimed: best, gateways: GATEWAYS.length, note, steps: table });
}
/** Of the Redis for limits and budgets. It works on one core, so its time per request says how many of them a load needs. */
async function redisUse(): Promise<{ commands: number; cpuS: number }> {
  const text = `${await redis.info('stats')}\n${await redis.info('cpu')}`;
  const v = (name: string): number => Number(new RegExp(`^${name}:([\\d.]+)`, 'm').exec(text)?.[1] ?? 0);
  return { commands: v('total_commands_processed'), cpuS: v('used_cpu_sys') + v('used_cpu_user') };
}

/** Overhead per slice of time, to see when things are normal again. */
async function slices(teams: LoadTeam[], run: Run, until: number, step = 5): Promise<{ from: number; p95: number; broken: number; refused: number; answered: number }[]> {
  await overhead(teams, run.startAt, run.endAt);
  const out = [];
  for (let s = 0; s < until; s += step) {
    const list = during(run, s, s + step);
    const ttfb = list.filter(good).map((x) => x.ttfb);
    out.push({ from: s, p95: percentile(ttfb, 0.95), broken: broken(list).length, refused: list.filter(refused).length, answered: list.filter(good).length });
  }
  return out;
}

async function spike(): Promise<void> {
  const normal = Math.max(2, claimed() * envNum('NORMAL', 0.2));
  const high = normal * 10;
  const hold = envNum('HOLD_S', 60);
  const after = envNum('AFTER_S', 60);
  const teams = await companyTeams();
  await warmUp(teams);
  console.log(`${normal} requests per second, then ${high} for ${hold} s, then ${normal} again\n`);
  const run = await send([{ rps: normal, seconds: 20 }, { rps: high, seconds: hold }, { rps: normal, seconds: after }], teams);
  const s = await slices(teams, run, 20 + hold + after);
  const usual = percentile(during(run, 5, 20).filter(good).map((x) => x.ttfb), 0.95);
  console.log(row(['second', 6], ['answered', 9], ['refused', 8], ['broken', 7], ['first byte p95', 16]));
  for (const x of s) console.log(row([x.from, 6], [x.answered, 9], [x.refused, 8], [x.broken, 7], [Number.isNaN(x.p95) ? '-' : ms(x.p95), 16]));
  const normalAgain = s.find((x, i) => x.from >= 20 + hold && s.slice(i).every((y) => !(y.p95 > usual * 1.5) && y.broken + y.refused === 0));
  const recovery = normalAgain ? normalAgain.from - 20 - hold : Number.POSITIVE_INFINITY;
  const bad = broken(run.samples);
  const ledger = await checkLedger(teams, run);
  console.log(`\nBroken: ${tally(bad)}\nRefused with Retry-After: ${tally(run.samples.filter(refused))}\nNormal again ${recovery} s after the spike\nLedger: ${ledgerText(ledger)}`);
  save('spike', recovery <= 30 && ledgerOk(ledger) && bad.length === 0, { normal, high, hold, recovery_s: recovery, broken: tally(bad), refused: run.samples.filter(refused).length, ledger: ledgerText(ledger), slices: s, generator_busy: run.generatorBusy });
}

async function noisy(): Promise<void> {
  const quietRps = Math.max(5, claimed() * 0.3);
  const seconds = envNum('STEP_S', 40);
  const rpm = 300;
  const loud = (rpm / 60) * 20;
  const quiet = await makeTeams(Array.from({ length: 10 }, () => ({ group: 'quiet', weight: 1 })));
  await warmUp(quiet);
  const alone = await send([{ rps: quietRps, seconds }], quiet);
  const noise = (await makeTeams([{ group: 'noisy', rpm, weight: 1 }])) as LoadTeam[];
  console.log(`Ten quiet teams with ${quietRps} requests per second, first alone, then beside a team with a limit of ${rpm} a minute that sends ${loud * 60}\n`);
  const [together, storm] = await Promise.all([send([{ rps: quietRps, seconds }], quiet), send([{ rps: loud, seconds }], noise, { simple: true })]);
  const p95 = (r: Run): number => percentile(during(r, 5, seconds).filter(good).map((s) => s.ttfb), 0.95);
  const [o1, o2] = [await overhead(quiet, alone.startAt + 5000, alone.startAt + seconds * 1000), await overhead(quiet, together.startAt + 5000, together.startAt + seconds * 1000)];
  const passed = storm.samples.filter(good).length;
  const allowed = rpm * (seconds / 60) + rpm;
  const rise = p95(together) / p95(alone) - 1;
  const quietBad = together.samples.filter((s) => !good(s));
  console.log(`Quiet teams alone:     first byte p95 ${ms(p95(alone))}, overhead p95 ${ms(o1.p95)}`);
  console.log(`Quiet teams beside it: first byte p95 ${ms(p95(together))} (${rise >= 0 ? '+' : ''}${(rise * 100).toFixed(0)}%), overhead p95 ${ms(o2.p95)}, refused or broken: ${tally(quietBad)}`);
  console.log(`Noisy team: ${passed} answered (at most ${allowed} are allowed), the rest: ${tally(storm.samples.filter((s) => !good(s)))}`);
  save('noisy', quietBad.length === 0 && rise <= 0.2 && passed <= allowed && broken(storm.samples).length === 0, { quiet_rps: quietRps, noisy_rps: loud, rise, alone_ms: p95(alone), together_ms: p95(together), overhead_alone: o1, overhead_together: o2, noisy_passed: passed, noisy_allowed: allowed });
}

interface Answer {
  status: number;
  code: string;
  retryAfter: string | undefined;
}
async function ask(gateway: string, key: string): Promise<Answer> {
  const r = await request(`${gateway}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-6-luna', temperature: 0.7, max_tokens: 60, messages: [{ role: 'user', content: 'Write 40 words about tea' }] }),
  });
  const body = (await r.body.json()) as { error?: { code: string } };
  return { status: r.statusCode, code: body.error?.code ?? '', retryAfter: r.headers['retry-after'] as string | undefined };
}
const count = (list: Answer[]): string => {
  const n = new Map<string, number>();
  for (const a of list) n.set(`${a.status} ${a.code}`.trim(), (n.get(`${a.status} ${a.code}`.trim()) ?? 0) + 1);
  return [...n].map(([k, v]) => `${v} x ${k}`).join(', ');
};

async function limits(): Promise<void> {
  // Straight to both gateways, so that the limit has to hold across them.
  const [rate, probe] = (await makeTeams([{ rpm: 100 }, {}])) as [LoadTeam, LoadTeam];
  await Promise.all(GATEWAYS.map((g) => ask(g, probe.key)));
  const at = (i: number): string => GATEWAYS[i % GATEWAYS.length] as string;
  const burst = await Promise.all(Array.from({ length: 500 }, (_, i) => ask(at(i), rate.key)));
  const passed = burst.filter((a) => a.status === 200).length;
  const said = burst.every((a) => a.status === 200 || (a.status === 429 && Number(a.retryAfter) >= 1) || (a.status === 503 && a.code === 'overloaded'));
  console.log(`Limit of 100 a minute, 500 at once over ${GATEWAYS.length} gateways: ${count(burst)}`);

  await eventuallySpent(probe.id);
  const cost = (await spentMc(probe.id)) / GATEWAYS.length;
  const budgetInr = (cost * 50) / 1e6;
  const [poor] = (await makeTeams([{ budgetInr }])) as [LoadTeam];
  const together = envNum('TOGETHER', 90);
  const answers: Answer[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: together }, async () => {
    while (next < 300) answers.push(await ask(at(next++), poor.key));
  }));
  const paid = answers.filter((a) => a.status === 200).length;
  const over = Math.max(0, paid * cost - cost * 50);
  const last = await ask(at(0), poor.key);
  await sleep(4000);
  const debt = (await spentMc(poor.id)) - cost * 50;
  console.log(`Budget for 50 requests (₹${budgetInr.toFixed(4)}), 300 sent, ${together} at once: ${count(answers)}`);
  console.log(`Overshoot: ${paid - 50} requests, ₹${(over / 1e6).toFixed(4)}. It can be at most what was open at once (${together}). In the ledger: ₹${(debt / 1e6).toFixed(4)} over, which is carried over as debt.`);
  console.log(`The next request: ${last.status} ${last.code}`);
  // The bucket gives one request back every 0.6 s while the 500 are being answered.
  save('limits', passed <= 105 && said && paid <= 50 + together && last.code === 'budget_exceeded', { rate_passed: passed, rate: count(burst), budget_paid: paid, budget: count(answers), overshoot_inr: over / 1e6, debt_inr: debt / 1e6, next: last });
}
const spentMc = async (teamId: string): Promise<number> => Number((await db.execute<{ mc: string }>(sql`select coalesce(-sum(amount_mc), 0) as mc from ledger_entries where team_id = ${teamId} and kind = 'usage'`)).rows[0]?.mc ?? 0);
async function eventuallySpent(teamId: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const { rows } = await db.execute<{ n: number }>(sql`select count(*)::int as n from ledger_entries where team_id = ${teamId} and kind = 'usage'`);
    if ((rows[0]?.n ?? 0) >= GATEWAYS.length) return;
    await sleep(250);
  }
  throw new Error('the first charges never arrived');
}

async function worker(): Promise<void> {
  const events = envNum('EVENTS', 50_000);
  const teams = await makeTeams(Array.from({ length: 40 }, () => ({})));
  const producer = new EventProducer({ deliveryTimeoutMs: 60_000 });
  for (let i = 0; i < 50 && !producer.healthy; i++) await sleep(200);
  await stop('worker');
  console.log(`The worker is stopped. ${events} charges are written to Kafka.`);
  const usage = { prompt_tokens: 100, completion_tokens: 130, total_tokens: 230, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } };
  for (let sent = 0; sent < events; sent += 2000) {
    await Promise.all(Array.from({ length: Math.min(2000, events - sent) }, (_, i) => {
      const team = teams[(sent + i) % teams.length] as LoadTeam;
      const e: UsageEvent = { schema_version: 1, kind: 'usage', event_id: newUlid(), ts: new Date().toISOString(), team_id: team.id, key_id: null, trace_id: newTraceId(), status: 'ok', provisional_mc: 0, attempts: [{ provider: 'openai', model: 'gpt-6-luna', estimated: false, usage }] };
      return producer.send(TOPICS.usage, team.id, e);
    }));
  }
  await producer.close();
  const written = async (): Promise<number> => (await db.execute<{ n: number }>(sql`select count(*)::int as n from ledger_entries where team_id = any(${sql.param(teams.map((t) => t.id))}::text[]) and kind = 'usage'`)).rows[0]?.n ?? 0;
  await start('worker');
  let from = 0;
  let n = 0;
  for (let i = 0; i < 1200 && n < events; i++) {
    n = await written();
    if (n > 0 && !from) from = Date.now();
    await sleep(250);
  }
  const seconds = (Date.now() - from) / 1000;
  const { rows } = await db.execute<{ mc: string; sum: string }>(sql`select (select sum(spent_mc) from balances where period = 'monthly' and team_id = any(${sql.param(teams.map((t) => t.id))}::text[])) as mc, (select -sum(amount_mc) from ledger_entries where kind = 'usage' and team_id = any(${sql.param(teams.map((t) => t.id))}::text[])) as sum`);
  const same = rows[0]?.mc === rows[0]?.sum;
  const perSecond = n / seconds;
  console.log(`${n} of ${events} charges in ${seconds.toFixed(1)} s: ${perSecond.toFixed(0)} per second with one worker. Balances ${same ? 'match' : 'DO NOT match'} the ledger.`);
  save('worker', n === events && same, { events, seconds, per_second: perSecond, balances_match: same });
}

interface Outage {
  name: string;
  down: () => Promise<unknown>;
  up: () => Promise<unknown>;
  /** What callers may notice. Everything else is a failure of the design. */
  allowed: string;
  ok: (list: Sample[], downS: number) => boolean;
}
async function failures(): Promise<void> {
  const rps = Math.max(5, claimed() * 0.5);
  const outage = envNum('OUTAGE_S', 30);
  const only = process.env.ONLY?.split(',');
  const none = (list: Sample[]): boolean => list.length === 0;
  const store = (name: 'kafka' | 'redis' | 'postgres' | 'clickhouse' | 'worker'): Outage => ({ name, down: () => stop(name), up: () => start(name), allowed: 'nothing', ok: none });
  const list: Outage[] = [
    store('kafka'), store('redis'), store('postgres'), store('clickhouse'), store('worker'),
    // The streams it had open are lost, and until the proxy notices, some new requests.
    { name: 'gateway', down: () => kill('gateway-2'), up: () => start('gateway-2'), allowed: 'its open streams, and new requests for up to 5 s', ok: (b, downS) => b.every((s) => (s.code === 'cut' || s.code === 'network' || s.status === 502) && s.at < (downS + 5) * 1000) },
    { name: 'openai', down: () => standin('POST', { provider: 'openai', mode: 'error', status: 500 }), up: () => standin('DELETE'), allowed: 'nothing', ok: none },
  ];
  const teams = await companyTeams();
  await warmUp(teams);
  const table: Record<string, unknown>[] = [];
  let all = true;
  console.log(`${rps} requests per second. 15 s normal, ${outage} s without one part, 45 s after it is back\n`);
  for (const o of list.filter((x) => !only || only.includes(x.name))) {
    const total = 15 + outage + 45;
    let downAt = 0;
    let upAt = 0;
    const during15 = async (): Promise<void> => {
      await sleep(1500 + 15_000);
      downAt = Date.now();
      await o.down();
      await sleep(Math.max(0, downAt + outage * 1000 - Date.now()));
      upAt = Date.now();
      await o.up();
    };
    const [run] = await Promise.all([send([{ rps, seconds: total }], teams), during15()]);
    const off = (downAt - run.startAt) / 1000;
    const on = (upAt - run.startAt) / 1000;
    const bad = broken(run.samples);
    const p95 = (a: number, b: number): number => percentile(during(run, a, b).filter(good).map((s) => s.ttfb), 0.95);
    const usual = p95(5, 15);
    const trouble = bad.length ? Math.max(0, ...bad.map((s) => s.at / 1000 - off)) : 0;
    const ledger = await checkLedger(teams, run);
    const fine = o.ok(bad, off) && !run.samples.some(refused) && ledgerOk(ledger);
    all &&= fine;
    table.push({ part: o.name, passed: fine, broken: tally(bad), refused: tally(run.samples.filter(refused)), first_byte_p95: { before: usual, during: p95(off, on), after: p95(on + 10, total) }, last_error_after_s: trouble, ledger: ledgerText(ledger), example: bad[0]?.trace });
    console.log(`${fine ? 'PASS' : 'FAIL'}  ${o.name.padEnd(11)} broken: ${tally(bad)}${bad.length ? `, the last ${trouble.toFixed(1)} s after it went away. Allowed: ${o.allowed}` : ''}`);
    console.log(`                  first byte p95: ${ms(usual)} before, ${ms(p95(off, on))} during, ${ms(p95(on + 10, total))} after`);
    console.log(`                  ledger: ${ledgerText(ledger)}${bad[0]?.trace ? `\n                  example: pnpm trace ${bad[0].trace}` : ''}`);
    await sleep(10_000);
  }
  save('failures', all, { rps, outage_s: outage, parts: table });
}

async function soak(): Promise<void> {
  const minutes = envNum('MINUTES', 60);
  const rps = Math.max(2, claimed() * 0.6);
  const teams = await companyTeams();
  await warmUp(teams);
  console.log(`${rps} requests per second for ${minutes} minutes\n`);
  const every = Math.max(1, Math.round(minutes / 12));
  // Keeping an hour of samples is fine: a few hundred bytes each.
  const seen: Sample[] = [];
  const began = Date.now();
  const timer = setInterval(() => {
    const recent = seen.splice(0);
    console.log(`${((Date.now() - began) / 60_000).toFixed(0).padStart(4)} min  ${recent.filter(good).length} answered, broken: ${tally(broken(recent))}, first byte p95 ${ms(percentile(recent.filter(good).map((s) => s.ttfb), 0.95))}`);
  }, every * 60_000);
  const stopWatch = watch(10_000);
  const run = await send([{ rps, seconds: minutes * 60 }], teams, { onSamples: (s) => void seen.push(...s) });
  clearInterval(timer);
  const readings = await stopWatch();
  const third = (minutes * 60_000) / 3;
  const part = (n: number) => readings.filter((r) => r.at >= run.startAt + n * third && r.at < run.startAt + (n + 1) * third);
  const memory: Record<string, { middle: number; last: number; growth: number }> = {};
  for (const name of Object.keys(readings.at(-1)?.parts ?? {})) {
    const [middle, last] = [part(1), part(2)].map((p) => mean(p.map((r) => r.parts[name]?.mb ?? Number.NaN))) as [number, number];
    memory[name] = { middle, last, growth: last / middle - 1 };
  }
  const o = [0, 1, 2].map((n) => overhead(teams, run.startAt + n * third, run.startAt + (n + 1) * third));
  const [o1, o2, o3] = await Promise.all(o);
  const bad = broken(run.samples);
  const ledger = await checkLedger(teams, run, 300);
  // The stores fill their caches on purpose, up to a limit of their own. Our programs must stay flat.
  const ours = Object.entries(memory).filter(([n]) => !/postgres|redis|kafka|clickhouse/.test(n));
  // Ten megabytes more or less is how a garbage collector breathes.
  const growing = ours.filter(([, m]) => m.growth > 0.1 && m.last - m.middle > 10);
  console.log(`\n${run.samples.filter(good).length} answered, broken: ${tally(bad)}`);
  console.log(`Overhead p95 in the three thirds: ${[o1, o2, o3].map((x) => ms(x?.p95 ?? Number.NaN)).join(', ')}`);
  for (const [n, m] of Object.entries(memory)) console.log(`  ${n.padEnd(18)} ${m.middle.toFixed(0).padStart(6)} MB, then ${m.last.toFixed(0).padStart(6)} MB  ${m.growth >= 0 ? '+' : ''}${(m.growth * 100).toFixed(0)}%`);
  console.log(`Postgres connections: ${Math.max(...readings.map((r) => r.pgConnections))} at most\nLedger: ${ledgerText(ledger)}`);
  save('soak', bad.length === 0 && growing.length === 0 && ledgerOk(ledger) && (o3?.p95 ?? 99) < OVERHEAD.p95, { minutes, rps, answered: run.samples.filter(good).length, broken: tally(bad), overhead: [o1, o2, o3], memory, ledger: ledgerText(ledger) });
}

/** One process per test, so that one that stops early does not take the others with it. */
async function all(): Promise<void> {
  const failed: string[] = [];
  for (const args of [['mix'], ['limits'], ['noisy'], ['spike'], ['worker'], ['failures'], ['bigdata'], ['bigdata', 'clean'], ['estimate']]) {
    const code = await new Promise((done) => spawn(process.execPath, ['--import', 'tsx', 'scripts/load/run.ts', ...args], { stdio: 'inherit' }).on('exit', done));
    if (code !== 0) failed.push(args.join(' '));
    console.log('');
    // The one before may have left work behind that would count against the next.
    await sleep(10_000);
  }
  console.log(failed.length ? `Not passed: ${failed.join(', ')}` : 'All passed. The long run is separate: MINUTES=60 pnpm load soak');
  if (failed.length) process.exitCode = 1;
}

const TESTS: Record<string, () => Promise<void>> = { mix, spike, noisy, limits, worker, failures, soak, bigdata: () => bigdata(process.argv[3]), estimate, all };
const name = process.argv[2] ?? '';
const test = TESTS[name];
if (!test) {
  console.error(`usage: pnpm load ${Object.keys(TESTS).join('|')}`);
  process.exit(2);
}
try {
  if (name !== 'estimate') await ready();
  console.log(`--- ${name}: ${new Date().toISOString()}, through ${TARGET}\n`);
  await test();
} catch (e) {
  console.error(`\nSTOPPED  ${name}: ${(e as Error).message}`);
  process.exitCode = 1;
}
await standin('DELETE').catch(() => {});
await close();
process.exit();
