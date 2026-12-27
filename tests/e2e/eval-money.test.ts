/** Who pays for evals: the team that owns the pack, up to its part, and nobody else. */
import { createDb, eq, inArray, schema } from '@tomato/db';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { type AdminClient, adminClient, adminTeam, ask, clearFaults, eventually, fault, KEYS, providerRequests, sleep, uid } from '../helpers.ts';

const { db, pool } = createDb({ name: 'eval-money' });
let admin: AdminClient;
beforeAll(async () => {
  admin = await adminClient();
});
beforeEach(clearFaults);
afterAll(() => pool.end());

const MODELS = ['gpt-6-luna', 'claude-haiku-5-5'];
async function teamWithPack(evalInr: number, cases = 6) {
  // One request a minute: if evals counted, the second call would be refused.
  const team = await adminTeam(admin, { rpm: 1, budgets: [{ period: 'monthly', limit_inr: 100, limit_tokens: null, eval_inr: evalInr }] });
  const made = await admin('POST', '/prompts', { name: `money-${uid()}`, template: 'Answer for {{brand}}.', make_live: true, team_id: team.id });
  const promptId = made.body.prompt.prompt_id as string;
  const pack = {
    prompt: made.body.prompt.name, team: team.name, models: MODELS,
    cases: Array.from({ length: cases }, (_, i) => ({ name: `case-${i}`, messages: [{ role: 'user', content: `How do I cancel? ${i} ${uid()}` }], variables: { brand: 'Tomato' }, expect: i === 0 ? { rubric: 'It says how to cancel an order' } : { must_match: 'cancel' } })),
  };
  const r = await admin('POST', '/packs/import', { pack });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const run = async () => (await admin('POST', '/evals/runs', { prompt_id: promptId, versions: [1], models: MODELS })) as { status: number; body: { run_id: string; error?: { message: string } } };
  const ended = (id: string) => eventually(async () => {
    const x = (await admin('GET', `/evals/runs/${id}`)).body.run;
    return (x.status === 'done' || x.status === 'failed') && x;
  }, 'the end of the run', 50_000);
  return { team, promptId, run, ended };
}

it('every call of a run is in the ledger of that team with the exact amount, judge included', async () => {
  const { team, run, ended } = await teamWithPack(50);
  const { body } = await run();
  const r = await ended(body.run_id);
  expect(r.status, r.error).toBe('done');
  const traces = r.results.map((x: { trace_id: string }) => x.trace_id) as string[];
  const lines = await eventually(async () => {
    const all = await db.select().from(schema.ledgerEntries).where(inArray(schema.ledgerEntries.traceId, traces));
    return all.length >= 14 && all;
  }, 'twelve answers and two judge calls in the ledger', 20_000);
  await sleep(1500);
  expect(lines).toHaveLength(14);
  expect(lines.every((l) => l.teamId === team.id && l.purpose === 'eval')).toBe(true);
  // The run shows the cost of the candidates. What is left are the two judges.
  const modelOf = new Map(r.results.map((x: { trace_id: string; model: string }) => [x.trace_id, x.model]));
  const sum = (own: boolean) => lines.filter((l) => (modelOf.get(l.traceId as string) === l.model) === own).reduce((n, l) => n - l.amountMc, 0);
  expect(sum(true)).toBe(r.results.reduce((n: number, x: { cost_mc: number }) => n + x.cost_mc, 0));
  expect(sum(false)).toBeGreaterThan(0);

  // Its own limit of one request a minute is untouched, and so are its numbers on the dashboard.
  expect((await ask(team.key, `hello ${uid()}`)).status).toBe(200);
  const total = lines.reduce((n, l) => n - l.amountMc, 0);
  const d = await eventually(async () => {
    const x = (await admin('GET', `/dashboard?range=15m&team=${team.id}`)).body;
    return Number(x.totals.eval_cost_mc) === total && x.totals.requests === 1 && x;
  }, 'one request, and the money for the evals', 20_000);
  expect(Number(d.totals.cost_mc)).toBeGreaterThan(total);
  expect(d.teams).toHaveLength(1);
  expect((await admin('GET', `/teams/${team.id}`)).body.evals.spent.monthly).toBe(total);
});

it('evals stop at their part, normal requests go on, and the run continues when there is more', async () => {
  const { team, run, ended } = await teamWithPack(0.001, 40);
  // The ledger is 1 to 2 seconds behind. The stand-in would answer everything before that, a real model would not.
  for (const provider of ['openai', 'anthropic']) await fault({ provider, mode: 'slow', delay_ms: 500, route: 'chat' });
  const { body } = await run();
  const r = await ended(body.run_id);
  expect(r.status).toBe('failed');
  expect(r.error).toMatch(/of its monthly budget that is for evals/);
  expect(r.done).toBeGreaterThan(0);
  expect(r.done).toBeLessThan(80);
  await clearFaults();
  expect((await ask(team.key, `still here ${uid()}`)).status).toBe(200);
  const again = await run();
  expect(again.status).toBe(429);
  expect((await admin('POST', `/evals/runs/${body.run_id}/continue`, {})).status).toBe(429);

  expect((await admin('PUT', `/teams/${team.id}/budgets`, { period: 'monthly', limit_inr: 100, limit_tokens: null, eval_inr: 101 })).status).toBe(400);
  expect((await admin('PUT', `/teams/${team.id}/budgets`, { period: 'monthly', limit_inr: 100, limit_tokens: null, eval_inr: 50 })).status).toBe(200);
  expect((await admin('POST', `/evals/runs/${body.run_id}/continue`, {})).status).toBe(200);
  expect(await ended(body.run_id)).toMatchObject({ status: 'done', done: 80 });
});

it('normal requests can use what evals leave', async () => {
  const team = await adminTeam(admin, { rpm: 100, budgets: [{ period: 'monthly', limit_inr: 0.004, limit_tokens: null, eval_inr: 0.004 }] });
  const statuses: number[] = [];
  for (let i = 0; i < 8; i++) statuses.push((await ask(team.key, `spend ${i} ${uid()}`)).status);
  expect(statuses[1], 'the whole budget is there, although all of it may be used for evals').toBe(200);
  expect(statuses.at(-1)).toBe(429);
});

it('X-Tomato-Bill-Team from any other key is a 403, and charges nobody', async () => {
  const victim = await adminTeam(admin);
  const mark = `mark ${uid()}`;
  const r = await ask(KEYS.search, mark, {}, { 'X-Tomato-Bill-Team': victim.id });
  expect(r.status).toBe(403);
  expect(r.body.error.code).toBe('forbidden');
  expect(JSON.stringify(await providerRequests())).not.toContain(mark);
  await sleep(1500);
  expect((await db.select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.teamId, victim.id))).filter((l) => l.kind === 'usage')).toEqual([]);
  expect(await db.select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.traceId, r.headers.get('x-tomato-trace-id') as string))).toEqual([]);
});
