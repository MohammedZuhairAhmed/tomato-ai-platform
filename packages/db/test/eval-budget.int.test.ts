/** The part of a team's budget that is for evals. */
import { inrToMc, newUlid, periodKey } from '@tomato/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { type Actor, and, createDb, createTeam, eq, evalBudget, evalsStopped, schema, setBudget } from '../src/index.ts';

const { db, pool } = createDb();
const admin: Actor = { name: 'eval-budget', role: 'admin' };
afterAll(() => pool.end());

const newTeam = async (budgets: Parameters<typeof createTeam>[1]['budgets'], over: object = {}) =>
  (await createTeam(db, { name: `evals-${newUlid()}`, routing: { default: 'cheapest', routes: {} }, rpm: 1, budgets, ...over }, admin)).team.id;
const monthly = (limitInr: number | null, evalInr?: number | null) => ({ period: 'monthly' as const, limitInr, limitTokens: null, evalInr });
const parts = async (id: string) => (await evalBudget(db, id))!.parts.map((p) => [p.period, p.limit_mc / inrToMc(1)]);
const charge = (teamId: string, inr: number, purpose: 'eval' | null = 'eval', day = periodKey('daily', Date.now())) =>
  db.insert(schema.ledgerEntries).values({ eventId: newUlid(), teamId, kind: 'usage', amountMc: -inrToMc(inr), purpose, periodKey: day, ts: new Date() });

describe('the part for evals', () => {
  it('is a tenth, unless somebody says otherwise, and ₹25 a day without a budget', async () => {
    expect(await parts(await newTeam([monthly(1000)]))).toEqual([['monthly', 100]]);
    expect(await parts(await newTeam([monthly(1000, 250)]))).toEqual([['monthly', 250]]);
    expect(await parts(await newTeam([]))).toEqual([['daily', 25]]);
  });
  it('cannot be larger than the budget', async () => {
    await expect(newTeam([monthly(10, 11)])).rejects.toMatchObject({ param: 'eval_inr' });
    const id = await newTeam([monthly(100, 50)]);
    await expect(setBudget(db, id, monthly(20, 30), admin)).rejects.toMatchObject({ param: 'eval_inr' });
    await expect(setBudget(db, id, monthly(null, 30), admin)).rejects.toMatchObject({ param: 'eval_inr' });
    // Not named: it stays, and never above the new limit.
    await setBudget(db, id, monthly(80), admin);
    expect(await parts(id)).toEqual([['monthly', 50]]);
    await setBudget(db, id, monthly(20), admin);
    expect(await parts(id)).toEqual([['monthly', 20]]);
  });
  it('counts only charges for evals, by day and by month', async () => {
    const id = await newTeam([{ ...monthly(100, 10), period: 'daily' }, monthly(1000, 30)]);
    await charge(id, 500, null);
    await charge(id, 9);
    expect(evalsStopped((await evalBudget(db, id))!)).toBeNull();
    await charge(id, 1);
    expect(evalsStopped((await evalBudget(db, id))!)).toMatch(/has used ₹10\.00 of the ₹10\.00 of its daily budget that is for evals.*IST/);
    expect((await evalBudget(db, id))!.spent).toEqual({ daily: inrToMc(10), monthly: inrToMc(10) });
  });
  it('0 switches evals off, and teams of the test hook have none', async () => {
    expect(evalsStopped((await evalBudget(db, await newTeam([monthly(100, 0)])))!)).toMatch(/switched off/);
    const hook = await newTeam([monthly(5)], { createdViaEvalHook: true });
    expect(evalsStopped((await evalBudget(db, hook))!)).toMatch(/switched off/);
    const [row] = await db.select().from(schema.budgets).where(and(eq(schema.budgets.teamId, hook), eq(schema.budgets.period, 'monthly')));
    expect(row?.evalLimitMc).toBe(0);
  });
});
