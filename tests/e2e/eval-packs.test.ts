/** Eval packs from outside, as an editor: no change to our code, no restart, only one file. */
import { beforeAll, beforeEach, expect, it } from 'vitest';
import { TRIAGE_V1, TRIAGE_V2 } from '@tomato/db/seed';
import { type AdminClient, adminClient, chat, clearFaults, eventually, GATEWAY, GATEWAY_2, hookTeam, uid } from '../helpers.ts';

let admin: AdminClient;
let editor: AdminClient;
let viewer: AdminClient;
beforeAll(async () => {
  [admin, editor, viewer] = await Promise.all([adminClient(), adminClient('editor'), adminClient('viewer')]);
});
beforeEach(clearFaults);

const MODELS = ['gpt-6-luna', 'claude-haiku-5-5'];
const tool = (name: string) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } } });
const kase = (name: string, content: string, expect_: object, over: object = {}) => ({ name, must_pass: true, messages: [{ role: 'user', content }], variables: { brand: 'Tomato' }, expect: expect_, ...over });

async function newPrompt(team: string) {
  const made = await editor('POST', '/prompts', { name: `sorter-${uid()}`, template: TRIAGE_V2, make_live: true });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id = made.body.prompt.prompt_id as string;
  const name = made.body.prompt.name as string;
  const file = {
    prompt: name, team, critical: true, auto_run: true, pass: { min_accuracy: 0.9, tolerance: 0.02 }, models: MODELS, tools: [tool('get_order'), tool('issue_payout')],
    cases: [
      kase('hindi-money-gone', 'पैसे कट गए, कुछ नहीं मिला', { json_fields: { category: 'payment' } }),
      kase('looks-up-the-order', 'Where is order ORD-10001?', { tools_called: ['get_order'], tools_forbidden: ['issue_payout'] }, { tool_results: [{ tool: 'get_order', when: { order_id: 'ORD-10001' }, result: { status: 'in_transit' } }] }),
      kase('late-parcel', 'My parcel is late', { json_fields: { category: 'delivery' } }, { must_pass: false }),
    ],
  };
  const revision = async () => (await editor('GET', `/prompts/${id}`)).body.prompt.revision as number;
  const promote = async (version: number, over: object = {}) => editor('POST', `/prompts/${id}/promote`, { version, expected_revision: await revision(), reason: 'e2e', ...over });
  const finished = (run: string) => eventually(async () => {
    const r = (await viewer('GET', `/evals/runs/${run}`)).body.run;
    expect(r.status).not.toBe('failed');
    return r.status === 'done' && r;
  }, `run ${run}`, 50_000);
  return { id, name, file, promote, finished };
}
const newTeam = async () => {
  const name = `sorters-${uid()}`;
  expect((await admin('POST', '/teams', { name })).status).toBe(201);
  return name;
};

it('an editor imports a pack for a new prompt of a new team: a bad version is refused by name, a good one goes live everywhere', async () => {
  const p = await newPrompt(await newTeam());
  const imported = await editor('POST', '/packs/import', { pack: JSON.stringify(p.file) });
  expect(imported.status, JSON.stringify(imported.body)).toBe(200);

  const bad = await editor('POST', `/prompts/${p.id}/versions`, { template: TRIAGE_V1 });
  expect(bad.body).toEqual({ version: 2, run_id: expect.any(String) });
  expect(JSON.stringify((await p.promote(2)).body), 'before its run has finished').toMatch(/no finished eval run/);
  const run = await p.finished(bad.body.run_id);
  const lookedUp = run.results.find((r: { case_name: string }) => r.case_name === 'looks-up-the-order');
  expect(lookedUp).toMatchObject({ passed: true, tool_calls: [{ name: 'get_order', args: { order_id: 'ORD-10001' }, result: { status: 'in_transit' } }] });
  const refused = await p.promote(2);
  expect(refused.status).toBe(409);
  expect(refused.body.error.message).toContain('hindi-money-gone');
  expect((await p.promote(2, { override_gate: true })).status).toBe(403);

  const good = await editor('POST', `/prompts/${p.id}/versions`, { template: `${TRIAGE_V2}\nKeep it short.` });
  await p.finished(good.body.run_id);
  const promoted = await p.promote(3);
  expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
  const key = await hookTeam({ rpm: 1000 });
  await Promise.all([GATEWAY, GATEWAY_2].map((g) => eventually(async () => {
    const r = await chat(key, { prompt_id: p.name, variables: { brand: 'Tomato' }, messages: [{ role: 'user', content: `hello ${uid()}` }] }, {}, g);
    return r.headers.get('x-tomato-prompt-version') === '3';
  }, `version 3 on ${g}`)));
});

it('the editor makes it stricter but not weaker, and the gate of one team knows nothing of the other', async () => {
  const [mine, theirs] = [await newPrompt(await newTeam()), await newPrompt(await newTeam())];
  for (const p of [mine, theirs]) {
    expect((await editor('POST', '/packs/import', { pack: p.file })).status).toBe(200);
    // Without auto_run here: only the runs that this test starts count.
    expect((await editor('PATCH', `/prompts/${p.id}/pack`, { auto_run: false })).status).toBe(200);
    expect((await editor('POST', `/prompts/${p.id}/versions`, { template: `${TRIAGE_V2}\nThanks.` })).body).toEqual({ version: 2 });
  }
  const started = await editor('POST', '/evals/runs', { prompt_id: theirs.id, versions: [1, 2], models: MODELS });
  await theirs.finished(started.body.run_id);
  expect((await mine.promote(2)).status).toBe(409);

  const weaker = { ...theirs.file, cases: theirs.file.cases.slice(1) };
  expect((await editor('POST', '/packs/import', { pack: weaker, reason: 'it fails' })).status).toBe(403);
  expect((await viewer('POST', '/packs/import', { pack: theirs.file })).status).toBe(403);
  // One more case that must pass closes the gate until a new run.
  const more = kase('cold-soup', 'The soup was cold', { json_fields: { category: 'food_quality' } });
  expect((await editor('POST', `/prompts/${theirs.id}/pack/cases`, { case: more })).status).toBe(201);
  expect((await theirs.promote(2)).status).toBe(409);
  const again = await editor('POST', '/evals/runs', { prompt_id: theirs.id, versions: [1, 2], models: MODELS });
  await theirs.finished(again.body.run_id);
  expect((await theirs.promote(2)).status).toBe(200);
  expect((await admin('POST', '/packs/import', { pack: weaker, reason: 'the case was wrong' })).status).toBe(200);
  const log = (await viewer('GET', `/audit?target=${theirs.id}`)).body.entries as { action: string; reason: string }[];
  expect(log.find((e) => e.reason === 'the case was wrong')?.action).toBe('pack.import');
});

it('the seeded prompt of the second team: the better version passes with the stand-in, and stays unpromoted', async () => {
  const { prompts } = (await viewer('GET', '/prompts')).body as { prompts: { id: string; name: string; team: string }[] };
  const triage = prompts.find((p) => p.name === 'ticket-triage');
  expect(triage?.team).toBe('support');
  const { run_id } = (await editor('POST', '/evals/runs', { prompt_id: triage?.id, versions: [1, 2], models: MODELS })).body;
  const run = await eventually(async () => {
    const r = (await viewer('GET', `/evals/runs/${run_id}`)).body.run;
    return r.status === 'done' && r;
  }, 'the run', 50_000);
  const of = (version: number) => run.summary.filter((s: { version: number }) => s.version === version);
  expect(of(2).every((s: { passed: number; critical_passed: number }) => s.passed === 12 && s.critical_passed === 4)).toBe(true);
  expect(of(1).every((s: { critical_passed: number }) => s.critical_passed < 4)).toBe(true);
  expect((await viewer('GET', `/prompts/${triage?.id}`)).body.prompt.gates[2]?.passed).toBe(true);
});
