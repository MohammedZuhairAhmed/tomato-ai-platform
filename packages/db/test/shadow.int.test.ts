/** Shadow tests against a real Postgres: who may start one, for which team and model, and how it ends. */
import { newUlid } from '@tomato/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { type Actor, createDb, createTeam, deleteTeam, endShadowTest, eq, isShadowRunning, loadSnapshot, schema, startShadowTest, updateTeam, voteShadow } from '../src/index.ts';

const { db, pool } = createDb();
const actor = (role: Actor['role']): Actor => ({ name: `shadow-${role}`, role });
const admin = actor('admin');
const teams: string[] = [];
const team = async (over: Partial<Parameters<typeof createTeam>[1]> = {}) => {
  const { team: t } = await createTeam(db, { name: `t-${newUlid()}`, rpm: 60, routing: { default: 'cheapest', routes: {} }, ...over }, admin);
  teams.push(t.id);
  return t;
};
const inHours = (h: number) => new Date(Date.now() + h * 3600_000);
const start = (teamId: string, over: object = {}, by = admin) => startShadowTest(db, { teamId, modelId: 'claude-haiku-5-5', percent: 5, dailyLimitInr: 20, endsAt: inHours(24), ...over }, by);
const configOf = async (id: string) => (await loadSnapshot(db)).teams.find((t) => t.id === id);
afterAll(async () => {
  for (const id of teams) await deleteTeam(db, id, admin).catch(() => {});
  await pool.end();
});

it('travels inside the settings of the team, and is gone from there when it ends', async () => {
  const t = await team();
  const { id } = await start(t.id);
  expect((await configOf(t.id))?.shadow).toEqual({ id, model: 'claude-haiku-5-5', percent: 5, daily_limit_mc: 20_000_000, ends_at: expect.any(String) });
  await expect(start(t.id)).rejects.toThrow(/already has a running/);
  await endShadowTest(db, id, admin);
  expect((await configOf(t.id))?.shadow).toBeNull();
  await expect(endShadowTest(db, id, admin)).rejects.toMatchObject({ code: 'conflict' });
  await start(t.id);
});
it('ends with its team', async () => {
  const t = await team();
  const { id } = await start(t.id);
  await deleteTeam(db, t.id, admin);
  const [row] = await db.select().from(schema.shadowTests).where(eq(schema.shadowTests.id, id));
  expect(row && isShadowRunning(row)).toBe(false);
  expect(row?.endedAt).toBeInstanceOf(Date);
});
it('one whose time is over makes room for the next, without anybody ending it', async () => {
  const t = await team();
  const { id } = await start(t.id);
  const past = new Date(Date.now() - 1000);
  await db.update(schema.shadowTests).set({ endsAt: past }).where(eq(schema.shadowTests.id, id));
  await db.update(schema.teams).set({ shadow: { id, model: 'claude-haiku-5-5', percent: 5, daily_limit_mc: 1, ends_at: past.toISOString() } }).where(eq(schema.teams.id, t.id));
  await start(t.id);
  const [old] = await db.select().from(schema.shadowTests).where(eq(schema.shadowTests.id, id));
  expect(old && isShadowRunning(old)).toBe(false);
  expect(old?.endedAt?.getTime()).toBe(past.getTime());
});

describe('what is refused', () => {
  it.each(['editor', 'viewer'] as const)('an %s cannot start or end one', async (role) => {
    const t = await team();
    await expect(start(t.id, {}, actor(role))).rejects.toMatchObject({ code: 'forbidden' });
    const { id } = await start(t.id);
    await expect(endShadowTest(db, id, actor(role))).rejects.toMatchObject({ code: 'forbidden' });
  });
  it.each([[{ percent: 0 }], [{ percent: 101 }], [{ percent: 2.5 }], [{ dailyLimitInr: 0 }], [{ endsAt: inHours(-1) }], [{ endsAt: inHours(24 * 8) }], [{ modelId: 'made-up' }], [{ modelId: 'mock-small' }]])('%j', async (over) => {
    await expect(start((await team()).id, over)).rejects.toMatchObject({ code: 'invalid_request' });
  });
  it('a company that is not on the list of the team', async () => {
    const t = await team();
    await updateTeam(db, t.id, { allowedProviders: ['openai'] }, admin);
    await expect(start(t.id)).rejects.toThrow(/may not send anything to anthropic/);
    await updateTeam(db, t.id, { allowedProviders: ['openai', 'anthropic'] }, admin);
    await start(t.id);
  });
  it('a team of the test hook', async () => {
    await expect(start((await team({ createdViaEvalHook: true })).id)).rejects.toThrow(/test hook/);
  });
});

it('one vote per person and pair, the first one, and not from a viewer', async () => {
  const { id } = await start((await team()).id);
  const trace = newUlid();
  await voteShadow(db, id, trace, 'real', actor('editor'));
  await expect(voteShadow(db, id, trace, 'shadow', actor('editor'))).rejects.toMatchObject({ code: 'conflict' });
  await voteShadow(db, id, trace, 'same', admin);
  await expect(voteShadow(db, id, trace, 'same', actor('viewer'))).rejects.toMatchObject({ code: 'forbidden' });
});
