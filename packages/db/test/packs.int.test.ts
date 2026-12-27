/** Eval packs against a real Postgres: who may change what, revisions, and which runs open the gate. */
import { newUlid } from '@tomato/shared';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type Actor, addCase, addPromptVersion, checkEvalGate, createDb, createPrompt, createTeam, deletePack, desc, editCase, eq, importPack, insertRun, loadPack, promotePrompt, retireCase, schema, updatePackSettings,
} from '../src/index.ts';

const { db, pool } = createDb({ max: 8 });
const admin: Actor = { name: 'packs-admin', role: 'admin' };
const editor: Actor = { name: 'packs-editor', role: 'editor' };
const viewer: Actor = { name: 'packs-viewer', role: 'viewer' };
afterAll(() => pool.end());

const MODELS = ['gpt-6-luna', 'claude-haiku-5-5'];
const kase = (name: string, over: object = {}) => ({ name, must_pass: true, messages: [{ role: 'user', content: `about ${name}` }], variables: { brand: 'Tomato' }, expect: { must_match: 'hi' }, ...over });
const promptRow = async (id: string) => (await db.select().from(schema.prompts).where(eq(schema.prompts.id, id)))[0]!;
const lastAudit = async (id: string) => (await db.select().from(schema.auditLog).where(eq(schema.auditLog.target, id)).orderBy(desc(schema.auditLog.id)).limit(1))[0];

async function setup(over: object = {}, team?: string) {
  const p = await createPrompt(db, { name: `pack-${newUlid().toLowerCase()}`, template: 'for {{brand}}', makeLive: true }, editor);
  await addPromptVersion(db, p.prompt_id, { template: 'two for {{brand}}' }, editor);
  const file = { prompt: p.name, ...(team && { team }), critical: true, pass: { min_accuracy: 0.5, tolerance: 0.02 }, models: MODELS, cases: [kase('one'), kase('two', { must_pass: false })], ...over };
  const result = await importPack(db, file, {}, editor);
  return { id: p.prompt_id, name: p.name, file, result };
}
/** A finished run of the prompt's pack as it is now. `fails` names cases that fail for version 2. */
async function finishedRun(promptId: string, fails: string[] = [], datasetId?: string) {
  const stored = (await loadPack(db, promptId))!;
  const run = await db.transaction((tx) => insertRun(tx, { datasetId: datasetId ?? stored.dataset.id, promptId, versions: [1, 2], models: MODELS, createdBy: 'test' }));
  const [row] = await db.select().from(schema.evalRuns).where(eq(schema.evalRuns.id, run!.id));
  const cases = (await db.select().from(schema.evalCases)).filter((c) => row!.caseIds!.includes(c.id));
  const summary = [];
  for (const version of [1, 2]) {
    for (const model of MODELS) {
      const passed = (c: (typeof cases)[number]) => version === 1 || !fails.includes(c.name);
      await db.insert(schema.evalResults).values(cases.map((c) => ({ runId: run!.id, caseId: c.id, version, model, passed: passed(c), scores: {}, latencyMs: 1, costMc: 1 })));
      const n = cases.filter(passed).length;
      const critical = cases.filter((c) => c.critical);
      summary.push({ version, model, passed: n, total: cases.length, accuracy: n / cases.length, critical_passed: critical.filter(passed).length, critical_total: critical.length, p50_ms: 1, p95_ms: 1, mean_cost_mc: 1, errors: 0 });
    }
  }
  await db.update(schema.evalRuns).set({ status: 'done', summary }).where(eq(schema.evalRuns.id, run!.id));
  return run!.id;
}
const gate = async (id: string) => checkEvalGate(db, await promptRow(id), 2);
const promote = async (id: string, actor = editor) => promotePrompt(db, id, { version: 2, expectedRevision: (await promptRow(id)).revision, reason: 'test' }, actor);

describe('importing', () => {
  it('switches the gate on together with the pack, and exports the same file again', async () => {
    const { id, file, result } = await setup();
    expect(result).toMatchObject({ revision: 1, needs_admin: false, pii: [], warnings: [] });
    expect((await promptRow(id)).critical).toBe(true);
    const stored = (await loadPack(db, id))!;
    expect(stored.pack).toMatchObject({ ...file, team: null });
    // Unchanged: nothing is written, so runs keep counting.
    expect((await importPack(db, stored.pack, {}, editor)).revision).toBe(1);
    expect(await lastAudit(id)).toMatchObject({ action: 'pack.import', actor: 'packs-editor' });
  });
  it('stores nothing when one thing is wrong, and says where', async () => {
    const { id, file } = await setup();
    const bad = { ...file, cases: [...file.cases, kase('three'), kase('four', { expect: { must_match: { pattern: '(' } } })] };
    await expect(importPack(db, bad, {}, admin)).rejects.toMatchObject({ code: 'invalid_request', extra: { issues: [{ path: expect.stringMatching(/^cases\.3\.expect\.must_match/) }] } });
    await expect(importPack(db, { ...file, models: [...MODELS, 'no-such-model'] }, {}, admin)).rejects.toMatchObject({ param: 'models.2' });
    await expect(importPack(db, { ...file, prompt: 'nobody', team: 'nobody' }, {}, admin)).rejects.toMatchObject({ extra: { issues: [{ path: 'prompt' }, { path: 'team' }] } });
    expect((await loadPack(db, id))!.cases).toHaveLength(2);
  });
  it('a preview shows the changes and writes nothing', async () => {
    const { id, file } = await setup();
    const r = await importPack(db, { ...file, cases: [kase('one', { variables: {} }), kase('new')] }, { preview: true }, editor);
    expect(r).toMatchObject({ needs_admin: true, changes: { added: ['new'], changed: ['one'], removed: ['two'] } });
    expect(r.warnings[0]).toMatch(/Version 2 needs the variable "brand".*one/);
    expect((await loadPack(db, id))!.dataset.revision).toBe(1);
  });
  it('two imports at the same moment: both are whole, one after the other', async () => {
    const { id, file } = await setup();
    const with_ = (n: string) => importPack(db, { ...file, cases: [...file.cases, kase(n)] }, {}, admin);
    const results = await Promise.allSettled([with_('left'), importPack(db, { ...file, cases: [...file.cases, kase('right')] }, { reason: 'x' }, admin)]);
    const { cases, dataset } = (await loadPack(db, id))!;
    const names = cases.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(3);
    expect(dataset.revision).toBe(1 + results.filter((r) => r.status === 'fulfilled').length);
    // With the revision they looked at, only the first one gets through.
    const both = await Promise.allSettled(['x', 'y'].map((n) => addCase(db, id, kase(n), { expectedRevision: dataset.revision }, editor)));
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
  it('asks before it stores what looks like personal data', async () => {
    const { id } = await setup();
    const c = kase('phone', { messages: [{ role: 'user', content: 'call me on 98765 43210' }] });
    await expect(addCase(db, id, c, {}, editor)).rejects.toMatchObject({ param: 'made_up_data', extra: { pii: ['PHONE'] } });
    expect((await addCase(db, id, c, { madeUpData: true }, editor)).revision).toBe(2);
    // The case that is there already needs no second tick.
    expect((await addCase(db, id, kase('plain'), {}, editor)).pii).toEqual([]);
  });
});

describe('stricter is free, weaker needs an admin and a reason', () => {
  it('an editor adds, marks and raises', async () => {
    const { id } = await setup();
    await addCase(db, id, kase('three'), {}, editor);
    const two = (await loadPack(db, id))!.cases.find((c) => c.name === 'two')!;
    await editCase(db, id, two.id, kase('two'), {}, editor);
    await updatePackSettings(db, id, { pass: { min_accuracy: 0.9, tolerance: 0 } }, {}, editor);
    expect((await loadPack(db, id))!).toMatchObject({ dataset: { revision: 4 }, pack: { pass: { min_accuracy: 0.9 } } });
  });
  it('an editor gets a 403 for everything that makes it weaker, and an admin needs a reason', async () => {
    const { id, file } = await setup();
    const [one, two] = (await loadPack(db, id))!.cases;
    const attempts: [string, (a: Actor, reason?: string) => Promise<unknown>][] = [
      ['remove a case', (a, reason) => retireCase(db, id, two!.id, { reason }, a)],
      ['change a case', (a, reason) => editCase(db, id, one!.id, kase('one', { expect: { must_match: 'anything' } }), { reason }, a)],
      ['remove a mark', (a, reason) => importPack(db, { ...file, cases: [kase('one', { must_pass: false }), kase('two')] }, { reason }, a)],
      ['lower the limit', (a, reason) => updatePackSettings(db, id, { pass: { min_accuracy: 0.1, tolerance: 0.02 } }, { reason }, a)],
      ['remove a model', (a, reason) => updatePackSettings(db, id, { models: ['gpt-6-luna'] }, { reason }, a)],
      ['switch the gate off', (a, reason) => updatePackSettings(db, id, { critical: false }, { reason }, a)],
    ];
    for (const [what, attempt] of attempts) {
      await expect(attempt(editor, 'please'), what).rejects.toMatchObject({ status: 403 });
      await expect(attempt(admin), what).rejects.toMatchObject({ param: 'reason' });
    }
    expect((await loadPack(db, id))!.dataset.revision).toBe(1);
    await attempts[0]![1](admin, 'asked twice');
    expect(await lastAudit(id)).toMatchObject({ actor: 'packs-admin', reason: 'asked twice', after: { removed: ['two'], weaker: ['removes two'] } });
    expect((await loadPack(db, id))!.cases.map((c) => c.name)).toEqual(['one']);
  });
  it('a viewer changes nothing', async () => {
    const { id, file } = await setup();
    await expect(importPack(db, file, { preview: true }, viewer)).rejects.toMatchObject({ status: 403 });
    await expect(addCase(db, id, kase('x'), {}, viewer)).rejects.toMatchObject({ status: 403 });
    await expect(deletePack(db, id, viewer)).rejects.toMatchObject({ status: 403 });
  });
  it('a pack that guards a critical prompt cannot be deleted, another one is only hidden and can come back', async () => {
    const { id, file } = await setup();
    await expect(deletePack(db, id, admin, 'x')).rejects.toMatchObject({ status: 409 });
    await updatePackSettings(db, id, { critical: false }, { reason: 'retired' }, admin);
    await deletePack(db, id, editor);
    expect(await loadPack(db, id)).toBeNull();
    expect((await importPack(db, file, {}, editor)).revision).toBe(2);
    expect((await loadPack(db, id))!.cases).toHaveLength(2);
  });
});

describe('the gate', () => {
  it('opens after a run of its own pack, and names the case that failed', async () => {
    const { id } = await setup();
    expect((await gate(id)).reason).toMatch(/no finished eval run on gpt-6-luna/);
    await finishedRun(id, ['one']);
    await expect(promote(id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/critical case\(s\) failed on gpt-6-luna: one/), extra: { gate: { failed: [{ case: 'one', model: 'gpt-6-luna' }] } } });
    const good = await finishedRun(id);
    expect(await gate(id)).toMatchObject({ passed: true, runId: good });
    expect((await promote(id)).live?.version).toBe(2);
  });
  it('a run of one team never opens the gate of another', async () => {
    const [a, b] = await Promise.all(['a', 'b'].map((n) => createTeam(db, { name: `packs-${n}-${newUlid()}`, routing: { default: 'cheapest', routes: {} }, rpm: 1 }, admin)));
    const [mine, theirs] = [await setup({}, a!.team.name), await setup({ cases: [kase('other')] }, b!.team.name)];
    expect((await promptRow(mine.id)).teamId).toBe(a!.team.id);
    await finishedRun(theirs.id);
    expect((await gate(theirs.id)).passed).toBe(true);
    expect((await gate(mine.id)).passed).toBe(false);
    // Not even a run of this prompt on the other pack.
    await finishedRun(mine.id, [], (await loadPack(db, theirs.id))!.dataset.id);
    expect((await gate(mine.id)).passed).toBe(false);
    await expect(importPack(db, { ...mine.file, team: b!.team.name }, {}, admin)).rejects.toMatchObject({ param: 'team' });
  });
  it('a new case closes the gate until a new run', async () => {
    const { id } = await setup();
    await finishedRun(id);
    expect((await gate(id)).passed).toBe(true);
    await addCase(db, id, kase('three'), {}, editor);
    expect((await gate(id)).passed).toBe(false);
    await finishedRun(id);
    expect((await gate(id)).passed).toBe(true);
  });
  it('a critical prompt without a pack stays closed', async () => {
    const p = await createPrompt(db, { name: `bare-${newUlid().toLowerCase()}`, template: 'x', critical: true, makeLive: true }, editor);
    await addPromptVersion(db, p.prompt_id, { template: 'y' }, editor);
    expect((await gate(p.prompt_id)).reason).toMatch(/no eval pack/);
  });
  it('an edit after a run leaves its cases as they were', async () => {
    const { id } = await setup();
    const runId = await finishedRun(id);
    const one = (await loadPack(db, id))!.cases.find((c) => c.name === 'one')!;
    await editCase(db, id, one.id, kase('one', { messages: [{ role: 'user', content: 'something else' }] }), { reason: 'x' }, admin);
    const [run] = await db.select().from(schema.evalRuns).where(eq(schema.evalRuns.id, runId));
    expect(run!.caseIds).toContain(one.id);
    const [old] = await db.select().from(schema.evalCases).where(eq(schema.evalCases.id, one.id));
    expect(old).toMatchObject({ input: { messages: [{ content: 'about one' }] }, retiredAt: expect.any(Date) });
  });
});

describe('automatic runs', () => {
  const autoRuns = async (id: string) => (await db.select().from(schema.evalRuns).where(eq(schema.evalRuns.promptId, id))).filter((r) => r.autoKey);
  it('a new version starts one against the live version, at most ten a day', async () => {
    const { id } = await setup({ auto_run: true });
    const version = await addPromptVersion(db, id, { template: 'three' }, editor);
    expect(await autoRuns(id)).toMatchObject([{ versions: [1, version], models: MODELS, status: 'queued', packRevision: 1, createdBy: 'packs-editor' }]);
    await Promise.all(Array.from({ length: 11 }, (_, i) => addPromptVersion(db, id, { template: `more ${i}` }, editor)));
    expect(await autoRuns(id)).toHaveLength(10);
    await db.update(schema.evalRuns).set({ status: 'failed' }).where(eq(schema.evalRuns.promptId, id));
  });
  it('none without the switch', async () => {
    const { id } = await setup();
    await addPromptVersion(db, id, { template: 'three' }, editor);
    expect(await autoRuns(id)).toEqual([]);
  });
});
