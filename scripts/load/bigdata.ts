/** Does it still work after a year of use? Rows are written straight into the stores, then the same questions are asked again. */
import { byModel, byTeam, ensureSchema, overview, series } from '@tomato/analytics';

import { envNum } from '@tomato/shared';
import { broken, ch, checkLedger, claimed, companyTeams, good, ledgerOk, ledgerText, type LoadTeam, makeTeams, overhead, percentile, pool, save, send, sleep, start, stop, tally } from './lib.ts';

const SIZE = {
  ledger: envNum('LEDGER_ROWS', 5_000_000),
  teams: envNum('TEAMS', 10_000),
  /** Of one team with one system prompt: the worst case, because all of them are compared. */
  cache: envNum('CACHE_ROWS', 50_000),
  /** Of other teams. A row with its 1536 numbers takes about 6 KB, so 100,000 are 600 MB. */
  otherCache: envNum('OTHER_CACHE_ROWS', 100_000),
  traces: envNum('TRACE_ROWS', 2_000_000),
};
const CHUNK = 500_000;
const SHOPS = 'bakery florist pharmacy butcher grocer kiosk cafe diner tailor cobbler printer jeweller optician barber salon garage nursery library museum theatre cinema laundry dairy brewery winery distillery'.split(' ');
const timed = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
  const t = Date.now();
  const r = await work();
  console.log(`  ${what.padEnd(58)} ${((Date.now() - t) / 1000).toFixed(1).padStart(7)} s`);
  return r;
};

async function clean(): Promise<void> {
  await timed('teams, keys, balances', async () => {
    await pool.query(`delete from cache_entries where id like 'cache_big_%'`);
    for (const t of ['api_keys', 'budgets', 'balances', 'cache_entries', 'ledger_entries']) await pool.query(`delete from ${t} where team_id like 'team_big_%'`);
    await pool.query(`delete from teams where id like 'team_big_%'`);
  });
  await timed('traces', async () => void (await ch.command({ query: `ALTER TABLE requests DELETE WHERE startsWith(team_id, 'team_big_')`, clickhouse_settings: { mutations_sync: '1' } })));
  await timed('vacuum', async () => void (await pool.query('vacuum analyze ledger_entries, cache_entries, teams, balances')));
}

async function fill(template: LoadTeam): Promise<void> {
  console.log(`Writing ${SIZE.teams.toLocaleString('en-IN')} teams, ${SIZE.ledger.toLocaleString('en-IN')} ledger lines, ${SIZE.otherCache.toLocaleString('en-IN')} cache entries of other teams, ${SIZE.traces.toLocaleString('en-IN')} traces`);
  await timed('teams', async () => {
    // Copies of a real team. Not "eval hook" teams, so that every gateway loads them all when it starts.
    const copy = async (table: string, change: Record<string, string>): Promise<void> => {
      const { rows } = await pool.query<{ column_name: string }>(`select column_name from information_schema.columns where table_name = $1 order by ordinal_position`, [table]);
      const columns = rows.map((r) => r.column_name);
      const idColumn = table === 'teams' ? 'id' : 'team_id';
      await pool.query(`insert into ${table} (${columns.join(', ')}) select ${columns.map((c) => change[c] ?? `t.${c}`).join(', ')} from ${table} t, generate_series(1, ${SIZE.teams}) n where t.${idColumn} = $1 on conflict do nothing`, [template.id]);
    };
    await copy('teams', { id: `'team_big_' || n`, name: `'big-' || n`, created_via_eval_hook: 'false', expires_at: 'null' });
    await copy('api_keys', { id: `'key_big_' || n`, team_id: `'team_big_' || n`, key_hash: `md5('big' || n) || md5('key' || n)` });
    await copy('budgets', { team_id: `'team_big_' || n` });
    await copy('balances', { team_id: `'team_big_' || n` });
  });
  for (let done = 0; done < SIZE.ledger; done += CHUNK) {
    await timed(`ledger, ${(done + CHUNK).toLocaleString('en-IN')} lines`, async () =>
      void (await pool.query(`insert into ledger_entries (event_id, line, team_id, kind, period_key, amount_mc, tokens, provider, model, pricing_version, trace_id, ts)
        select 'big_' || n, 0, 'team_big_' || (1 + n % ${SIZE.teams}), 'usage', to_char(now() - (n % 300) * interval '1 day', 'YYYY-MM-DD'), -(n % 9000), 200, 'openai', 'gpt-6-luna', 'big', md5(n::text), now() - (n % 300) * interval '1 day' - (n % 86400) * interval '1 second'
        from generate_series(${done + 1}, ${Math.min(SIZE.ledger, done + CHUNK)}) n on conflict do nothing`)));
  }
  await timed('traces', async () => {
    await ensureSchema(ch);
    await ch.command({
      query: `INSERT INTO requests (request_id, trace_id, ts, team_id, team, route, provider, model, status, cache, tokens_in, tokens_out, cost_mc, latency_ms, ttfb_ms, overhead_ms)
        SELECT concat('big_', toString(number)), lower(hex(MD5(toString(number)))), now64(3) - toIntervalSecond(number % 1200000), concat('team_big_', toString(1 + number % ${SIZE.teams})), concat('big-', toString(1 + number % ${SIZE.teams})),
          'big/cheapest', 'openai', 'gpt-6-luna', if(number % 200 = 0, 503, 200), 'miss', 100, 130, number % 9000, 1000 + number % 3000, 200 + number % 300, 3 + number % 20 FROM numbers(${SIZE.traces})`,
    });
  });
}

/** Copies one real cache entry many times, each with its own vector, so that all of them are candidates for the next question. */
async function fillCache(team: LoadTeam): Promise<string> {
  const system = 'You answer questions about the big cache.';
  await one(team, system, 'Which documents does a new shop have to send before the first delivery can start?');
  let id = '';
  for (let i = 0; i < 50 && !id; i++) {
    await sleep(200);
    id = (await pool.query<{ id: string }>('select id from cache_entries where team_id = $1 limit 1', [team.id])).rows[0]?.id ?? '';
  }
  if (!id) throw new Error('the first answer was not cached');
  const copy = (teamId: string, n: number, prefix: string) =>
    pool.query(
      `with v as materialized (select k, (select array_agg((random() - 0.5)::real) from generate_series(1, 1536) where k > 0)::vector(1536) as e from generate_series(1, 200) k)
       insert into cache_entries (id, team_id, cache_epoch, system_hash, prompt_ref, route, context_hash, params_hash, question, guard_tokens, embedding, response, provider, model, expires_at)
       select $2 || n, ${teamId}, c.cache_epoch, c.system_hash, c.prompt_ref, c.route, c.context_hash, c.params_hash, 'question ' || n, c.guard_tokens, v.e, c.response, c.provider, c.model, now() + interval '1 day'
       from cache_entries c, generate_series(1, ${n}) n join v on v.k = 1 + n % 200 where c.id = $1 on conflict do nothing`,
      [id, prefix],
    );
  await timed(`cache of one team, ${SIZE.cache.toLocaleString('en-IN')} entries`, () => copy('c.team_id', SIZE.cache, `cache_big_${team.id}_`));
  await timed(`cache of others, ${SIZE.otherCache.toLocaleString('en-IN')} entries`, () => copy(`'team_big_' || (1 + n % ${SIZE.teams})`, SIZE.otherCache, 'cache_big_'));
  await timed('analyze', () => pool.query('vacuum analyze cache_entries, ledger_entries, teams, balances'));
  return system;
}
async function one(team: LoadTeam, system: string, question: string): Promise<{ ms: number; cache: string }> {
  const t = performance.now();
  const r = await fetch(`${process.env.TARGET ?? 'http://127.0.0.1:8000'}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${team.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-6-luna', messages: [{ role: 'system', content: system }, { role: 'user', content: question }] }),
  });
  await r.text();
  return { ms: performance.now() - t, cache: r.headers.get('x-tomato-trace-id') ?? '' };
}

/** The three queries that touch the big tables, as Postgres runs them. */
async function explain(team: LoadTeam): Promise<Record<string, number>> {
  const run = async (query: string, values: unknown[]): Promise<number> => {
    const time = async (): Promise<number> => ((await pool.query<{ 'QUERY PLAN': [{ 'Execution Time': number }] }>(`explain (analyze, format json) ${query}`, values)).rows[0] as { 'QUERY PLAN': [{ 'Execution Time': number }] })['QUERY PLAN'][0]['Execution Time'];
    // The second time, with everything in memory.
    await time();
    return time();
  };
  const c = (await pool.query('select * from cache_entries where team_id = $1 limit 1', [team.id])).rows[0] as Record<string, unknown>;
  const scope = 'team_id = $1 and cache_epoch = $2 and system_hash = $3 and prompt_ref = $4 and route = $5 and context_hash = $6 and params_hash = $7 and md5(guard_tokens) = md5($8) and guard_tokens = $8 and expires_at > now()';
  const values = [c.team_id, c.cache_epoch, c.system_hash, c.prompt_ref, c.route, c.context_hash, c.params_hash, c.guard_tokens];
  return {
    'nearest cached question (limit 100)': await run(`select id from (select * from cache_entries where ${scope} limit ${envNum('CACHE_MAX_ENTRIES_PER_SCOPE', 1000)}) c order by embedding <=> $9::vector limit 1`, [...values, c.embedding]),
    'anything cached at all': await run(`select 1 from cache_entries where ${scope} limit 1`, values),
    'charges of one trace': await run(`select * from ledger_entries where trace_id = $1 and ts >= now() - interval '1 day'`, ['x']),
    'top spending teams of a day': await run(`select team_id, sum(amount_mc) from ledger_entries where kind = 'usage' and period_key = to_char(now(), 'YYYY-MM-DD') and ts >= now() - interval '2 days' group by team_id order by 2 limit 5`, []),
  };
}

const boot = async (): Promise<{ seconds: number; mb: number }> => {
  await stop('gateway-2');
  const t = Date.now();
  await start('gateway-2');
  const seconds = (Date.now() - t) / 1000;
  const url = (process.env.GATEWAYS ?? 'http://127.0.0.1:8080,http://127.0.0.1:8081').split(',')[1] ?? '';
  const metrics = await fetch(`${url}/metrics`).then((r) => r.text());
  return { seconds, mb: Number(/^process_resident_memory_bytes (\S+)$/m.exec(metrics)?.[1] ?? 0) / 1e6 };
};

export async function bigdata(what?: string): Promise<void> {
  if (what === 'clean') return clean();
  const [template, big] = (await makeTeams([{}, {}])) as [LoadTeam, LoadTeam];
  const before = await boot();
  await fill(template);
  const system = await fillCache(big);
  const after = await boot();
  // The other gateway learns about the teams within a minute, from its regular look at Postgres.
  console.log(`\nA gateway starts in ${after.seconds.toFixed(1)} s with ${SIZE.teams} teams and needs ${after.mb.toFixed(0)} MB (${before.seconds.toFixed(1)} s and ${before.mb.toFixed(0)} MB without them)`);

  const queries = await explain(big);
  for (const [name, t] of Object.entries(queries)) console.log(`  ${name.padEnd(40)} ${t.toFixed(1).padStart(8)} ms`);
  const now = Date.now();
  const range = { from: new Date(now - 7 * 86_400_000), to: new Date(now) };
  const t0 = performance.now();
  await Promise.all([overview(ch, range), byTeam(ch, range), byModel(ch, range), series(ch, { ...range, bucketS: 10_800 })]);
  const dashboardMs = performance.now() - t0;
  console.log(`  ${'dashboard, 7 days of ClickHouse'.padEnd(40)} ${dashboardMs.toFixed(0).padStart(8)} ms`);

  const asked = await Promise.all(SHOPS.map(async (shop, i) => {
    await sleep(i * 300);
    return one(big, system, `Which documents does a new ${shop} have to send before the first delivery can start?`);
  }));
  const bigTeam = await overhead([big], now, Date.now());
  console.log(`  ${'the team with the big cache, first byte p95'.padEnd(40)} ${percentile(asked.map((a) => a.ms), 0.95).toFixed(0)} ms, overhead p95 ${bigTeam.p95.toFixed(1)} ms`);

  const rps = Math.max(5, claimed() * 0.5);
  console.log(`\nThe mix again with ${rps} requests per second for 60 s, across at least one regular look at Postgres`);
  const teams = await companyTeams();
  const run = await send([{ rps, seconds: 70 }], teams);
  const o = await overhead(teams, run.startAt + 10_000, run.startAt + 70_000);
  const ledger = await checkLedger(teams, run);
  const bad = broken(run.samples);
  console.log(`${run.samples.filter(good).length} answered, broken: ${tally(bad)}, overhead p50 ${o.p50.toFixed(1)}, p95 ${o.p95.toFixed(1)}, p99 ${o.p99.toFixed(1)} ms\nLedger: ${ledgerText(ledger)}`);
  const lookup = queries['nearest cached question (limit 100)'] as number;
  save('bigdata', bad.length === 0 && ledgerOk(ledger) && o.p95 < 50 && after.seconds < 30 && dashboardMs < 3000 && lookup < 100, { size: SIZE, boot_before: before, boot_after: after, queries_ms: queries, dashboard_ms: dashboardMs, big_cache_team: { ttfb_p95: percentile(asked.map((a) => a.ms), 0.95), overhead: bigTeam }, mix: { rps, overhead: o, broken: tally(bad), ledger: ledgerText(ledger) } });
  console.log('Remove the rows with: pnpm load bigdata clean');
}
