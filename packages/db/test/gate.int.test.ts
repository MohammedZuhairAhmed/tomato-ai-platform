/** The eval gate and rollback against a real Postgres. */
import { newUlid } from '@tomato/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { type Actor, addPromptVersion, createDb, createPrompt, eq, importPack, loadPack, promotePrompt, rollbackPrompt, schema } from '../src/index.ts';

const { db, pool } = createDb();
const admin: Actor = { name: 'gate-test', role: 'admin' };
const editor: Actor = { name: 'gate-test', role: 'editor' };
afterAll(() => pool.end());

/** A finished run in which every model gave the same score to the live version and `ok` to version 2. */
async function run(promptId: string, model: string, ok: boolean, at: number): Promise<void> {
  const dataset = (await loadPack(db, promptId))?.dataset;
  const datasetId = dataset?.id as string;
  const row = { model, total: 20, critical_total: 2, p50_ms: 1, p95_ms: 1, mean_cost_mc: 1, errors: 0 };
  await db.insert(schema.evalRuns).values({
    id: `run_${newUlid()}`, datasetId, packRevision: dataset?.revision ?? null, promptId, versions: [1, 2], models: [model], status: 'done', createdBy: 'gate-test', createdAt: new Date(at),
    summary: [{ ...row, version: 1, passed: 18, accuracy: 0.9, critical_passed: 2 }, { ...row, version: 2, passed: ok ? 19 : 17, accuracy: ok ? 0.95 : 0.85, critical_passed: ok ? 2 : 1 }],
  });
}
const prompt = (critical: boolean) => createPrompt(db, { name: `gate-${newUlid().toLowerCase()}`, template: 'one', critical, makeLive: true }, admin);

describe('eval gate', () => {
  it('a failure on one model is not hidden by a later run on another, only by a better result on the same one', async () => {
    const p = await prompt(true);
    await importPack(db, {
      prompt: p.name, models: ['gpt-6-luna', 'claude-haiku-5-5'],
      cases: [{ name: 'a', must_pass: true, messages: [{ role: 'user', content: 'hi' }], expect: { must_match: 'hi' } }],
    }, {}, editor);
    await addPromptVersion(db, p.prompt_id, { template: 'two' }, editor);
    const promote = async () => {
      const [now] = await db.select().from(schema.prompts).where(eq(schema.prompts.id, p.prompt_id));
      return promotePrompt(db, p.prompt_id, { version: 2, expectedRevision: now?.revision as number, reason: 'test' }, editor);
    };
    const t = Date.now() - 60_000;
    await run(p.prompt_id, 'gpt-6-luna', false, t);
    await run(p.prompt_id, 'claude-haiku-5-5', true, t + 1000);
    await expect(promote()).rejects.toThrow(/critical case\(s\) failed on gpt-6-luna/);
    await run(p.prompt_id, 'gpt-6-luna', true, t + 2000);
    expect((await promote()).live?.version).toBe(2);
  });
});

it('two rollbacks go two steps back', async () => {
  let p = await prompt(false);
  for (const version of [2, 3]) {
    await addPromptVersion(db, p.prompt_id, { template: `v${version}` }, editor);
    const [now] = await db.select().from(schema.prompts).where(eq(schema.prompts.id, p.prompt_id));
    p = await promotePrompt(db, p.prompt_id, { version, expectedRevision: now?.revision as number, reason: 'test' }, editor);
  }
  p = await rollbackPrompt(db, p.prompt_id, { expectedRevision: p.revision, reason: 'test' }, editor);
  expect(p.live?.version).toBe(2);
  p = await rollbackPrompt(db, p.prompt_id, { expectedRevision: p.revision, reason: 'test' }, editor);
  expect(p.live?.version).toBe(1);
});
