/** Custom routing policies against a real Postgres: roles, revisions, names and what they are allowed to break. */
import { newUlid, type PolicyDefinition, TOPICS } from '@tomato/shared';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type Actor, and, createDb, createPolicy, createTeam, deletePolicy, deleteTeam, desc, endSplit, eq, inArray, loadSnapshot, policyUsers, schema, updatePolicy, updateTeam,
} from '../src/index.ts';

const { db, pool } = createDb();
const actor = (role: Actor['role']): Actor => ({ name: 'policy-test', role });
const [admin, editor, viewer] = [actor('admin'), actor('editor'), actor('viewer')];
const definition = (models: string[], over: object = {}): PolicyDefinition => ({ kind: 'ordered', models, others: true, max_usd_per_m: null, max_first_byte_ms: null, ...over });
const input = (over: object = {}) => ({ name: `p-${newUlid().toLowerCase()}`, description: '', definition: definition(['gpt-6-luna']), ...over });
const made: { policies: string[]; teams: string[] } = { policies: [], teams: [] };
const policy = async (over: object = {}, by = editor) => {
  const p = await createPolicy(db, input(over), by);
  made.policies.push(p.id);
  return p;
};
const newTeam = async (routing: Parameters<typeof createTeam>[1]['routing']) => {
  const { team } = await createTeam(db, { name: `t-${newUlid()}`, rpm: 60, routing }, admin);
  made.teams.push(team.id);
  return team;
};
afterAll(async () => {
  for (const id of made.teams) await deleteTeam(db, id, admin).catch(() => {});
  for (const id of made.policies) await deletePolicy(db, id, admin).catch(() => {});
  await pool.end();
});

describe('saving a policy', () => {
  it('writes the policy, the audit row and the message for the gateways together', async () => {
    const p = await policy();
    const [row] = await db.select().from(schema.configOutbox).where(and(eq(schema.configOutbox.topic, TOPICS.policies), eq(schema.configOutbox.key, p.id)));
    expect(row?.payload).toEqual(p);
    const [log] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.target, p.id));
    expect(log).toMatchObject({ actor: 'policy-test', action: 'policy.create' });
    expect((await loadSnapshot(db)).policies).toContainEqual(p);
  });
  it('an editor may, a viewer may not', async () => {
    await expect(createPolicy(db, input(), viewer)).rejects.toMatchObject({ code: 'forbidden' });
    const p = await policy();
    await expect(updatePolicy(db, p.id, { description: 'x' }, 1, viewer)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(deletePolicy(db, p.id, viewer)).rejects.toMatchObject({ code: 'forbidden' });
  });
  it.each([['auto'], ['cheapest'], ['best-quality'], ['Has Spaces'], ['']])('refuses the name "%s"', async (name) => {
    await expect(createPolicy(db, input({ name }), editor)).rejects.toMatchObject({ code: 'invalid_request' });
  });
  it('a name is taken once, and free again after the policy is deleted', async () => {
    const p = await policy();
    await expect(createPolicy(db, input({ name: p.name }), editor)).rejects.toMatchObject({ code: 'conflict' });
    await deletePolicy(db, p.id, editor);
    expect((await policy({ name: p.name })).id).not.toBe(p.id);
  });
  it('refuses models that do not exist and limits that leave nothing', async () => {
    await expect(createPolicy(db, input({ definition: definition(['made-up']) }), editor)).rejects.toThrow(/no model called "made-up"/);
    await expect(createPolicy(db, input({ definition: definition(['mock-small']) }), editor)).rejects.toThrow(/no model called/);
    // gpt-6-sol costs 4 USD for 3 input and 1 output. `others` does not count: the policy itself must work.
    await expect(createPolicy(db, input({ definition: definition(['gpt-6-sol'], { max_usd_per_m: 1 }) }), editor)).rejects.toThrow(/No model can be used/);
    // A wish that nothing meets is only a wish.
    await policy({ definition: definition(['gpt-6-sol'], { max_first_byte_ms: 1 }) });
  });
  it('of two edits of the same revision only one wins', async () => {
    const p = await policy();
    const results = await Promise.allSettled(['a', 'b'].map((description) => updatePolicy(db, p.id, { description }, p.revision, editor)));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({ code: 'conflict' });
  });
});

describe('policies and teams', () => {
  it('a policy in use cannot be deleted, and the answer names the teams', async () => {
    const p = await policy();
    const [a, b] = [await newTeam({ default: p.id as never, routes: {} }), await newTeam({ default: 'cheapest', routes: { chat: p.id as never } })];
    expect((await policyUsers(db)).get(p.id)?.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
    await expect(deletePolicy(db, p.id, editor)).rejects.toThrow(new RegExp(`${a.name}.*${b.name}|${b.name}.*${a.name}`));
    for (const t of [a, b]) await updateTeam(db, t.id, { routing: { default: 'fastest', routes: {} } }, editor);
    await deletePolicy(db, p.id, editor);
    await expect(updateTeam(db, a.id, { routing: { default: p.id as never, routes: {} } }, editor)).rejects.toThrow(/does not exist any more/);
  });
  it('a team that starts to use a policy while it is being deleted never ends up without it', async () => {
    for (let i = 0; i < 5; i++) {
      const p = await policy();
      const t = await newTeam({ default: 'cheapest', routes: {} });
      const [saved, deleted] = await Promise.allSettled([updateTeam(db, t.id, { routing: { default: p.id as never, routes: {} } }, editor), deletePolicy(db, p.id, editor)]);
      expect([saved.status, deleted.status].sort()).toEqual(['fulfilled', 'rejected']);
    }
  });
  it('a route cannot have the name of a model', async () => {
    const t = await newTeam({ default: 'cheapest', routes: {} });
    await expect(updateTeam(db, t.id, { routing: { default: 'cheapest', routes: { 'gpt-6-sol': 'fastest' } } }, editor)).rejects.toThrow(/name of a model/);
  });
});

it('the audit log keeps what a policy was before', async () => {
  const p = await policy({ description: 'first' });
  await updatePolicy(db, p.id, { description: 'second' }, 1, editor);
  const [log] = await db.select().from(schema.auditLog).where(inArray(schema.auditLog.target, [p.id])).orderBy(desc(schema.auditLog.id)).limit(1);
  expect(log).toMatchObject({ action: 'policy.update', before: { description: 'first' }, after: { description: 'second' } });
});

describe('A/B tests', () => {
  const arms = (percent = 80) => ({ kind: 'split' as const, others: true, arms: [{ model: 'gpt-6-luna', percent }, { model: 'claude-haiku-5-5', percent: 100 - percent }] }) as PolicyDefinition;
  it('a changed share or model starts a new version, a new name or the same definition does not', async () => {
    let p = await policy({ definition: arms() });
    expect(p.version).toBe(1);
    p = await updatePolicy(db, p.id, { name: `renamed-${newUlid().toLowerCase()}` }, p.revision, editor);
    expect([p.version, p.revision]).toEqual([1, 2]);
    p = await updatePolicy(db, p.id, { definition: arms() }, p.revision, editor);
    expect([p.version, p.revision]).toEqual([1, 3]);
    p = await updatePolicy(db, p.id, { definition: arms(50) }, p.revision, editor);
    expect([p.version, p.revision]).toEqual([2, 4]);
  });
  it('is ended in one audited change, with the other model as the spare', async () => {
    const p = await policy({ definition: arms() });
    await expect(endSplit(db, p.id, 'claude-haiku-5-5', p.revision, viewer)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(endSplit(db, p.id, 'gpt-6-sol', p.revision, editor)).rejects.toMatchObject({ code: 'conflict' });
    const ended = await endSplit(db, p.id, 'claude-haiku-5-5', p.revision, editor);
    expect(ended).toMatchObject({ version: 2, definition: { kind: 'ordered', models: ['claude-haiku-5-5', 'gpt-6-luna'], others: true } });
    const [log] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.target, p.id)).orderBy(desc(schema.auditLog.id)).limit(1);
    expect(log?.action).toBe('policy.end_test');
    await expect(endSplit(db, p.id, 'gpt-6-luna', ended.revision, editor)).rejects.toMatchObject({ code: 'conflict' });
  });
  it('needs two models that exist', async () => {
    await expect(createPolicy(db, input({ definition: { kind: 'split', others: true, arms: [{ model: 'gpt-6-luna', percent: 50 }, { model: 'made-up', percent: 50 }] } }), editor)).rejects.toThrow(/no model called/);
  });
});
