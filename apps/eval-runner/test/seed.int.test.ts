/** The seed on an empty database, then again after an admin changed things. */
import { randomUUID } from 'node:crypto';
import { createDb, schema, setBudget, SYSTEM, updateTeam } from '@tomato/db';
import { refreshDemoOrders, seed } from '@tomato/db/seed';
import { envStr } from '@tomato/shared';
import { count, eq, sql } from '@tomato/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../../packages/db/src/migrate.ts';

const { adminUsers, budgets, demoOrders, demoRefunds, evalCases, evalDatasets, evalRuns, prompts, promptVersions, teams } = schema;
const original = envStr('DATABASE_URL');
const name = `seed_test_${randomUUID().slice(0, 8)}`;
const admin = createDb({ max: 1 });
let test: ReturnType<typeof createDb>;

beforeAll(async () => {
  await admin.db.execute(sql.raw(`create database ${name}`));
  const url = new URL(original);
  url.pathname = `/${name}`;
  vi.stubEnv('DATABASE_URL', url.toString());
  for (const k of ['REFUND_AGENT_API_KEY', 'EVAL_RUNNER_API_KEY', 'SEARCH_API_KEY', 'MARKETING_API_KEY']) vi.stubEnv(k, '');
  await runMigrations();
  test = createDb({ max: 2 });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await test?.pool.end();
  await admin.db.execute(sql.raw(`drop database if exists ${name}`));
  await admin.pool.end();
});

const casesOf = async (id: string) => (await test.db.select({ n: count() }).from(evalCases).where(eq(evalCases.datasetId, id)))[0]?.n;

describe('seed', () => {
  it('fills an empty database and prints each generated key once', async () => {
    const lines: string[] = [];
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SEED_ADMIN_PASSWORD', 'a long test password');
    await seed((l) => lines.push(l));
    vi.stubEnv('NODE_ENV', 'test');
    expect(lines.filter((l) => /_API_KEY=tmt_/.test(l))).toHaveLength(4);
    // In production only users with a password from the environment exist.
    expect((await test.db.select().from(adminUsers)).map((u) => u.role)).toEqual(['admin']);
    expect(lines.join('\n')).toContain('SEED_EDITOR_PASSWORD is not set');
    expect((await test.db.select().from(prompts))[0]).toMatchObject({ name: 'refund-resolution', liveVersion: 1, critical: true });
    expect(await casesOf('dataset_refund_queries')).toBe(24);
    const [triage] = await test.db.select().from(prompts).where(eq(prompts.name, 'ticket-triage'));
    expect(triage).toMatchObject({ liveVersion: 1, critical: true, teamId: 'team_support' });
    const [pack] = await test.db.select().from(evalDatasets).where(eq(evalDatasets.promptId, triage!.id));
    expect(pack).toMatchObject({ kind: 'generic', revision: 1, teamId: 'team_support', autoRun: true });
    expect(await casesOf(pack!.id)).toBe(12);
    expect((await test.db.select({ n: count() }).from(evalRuns))[0]?.n).toBe(0);
  });

  it('keeps admin changes and refreshes only orders that nobody refunded', async () => {
    const { db } = test;
    await updateTeam(db, 'team_search', { rpm: 7, blockedTopics: ['politics'] }, SYSTEM);
    await setBudget(db, 'team_marketing', { period: 'monthly', limitInr: 42, limitTokens: null }, SYSTEM);
    await db.delete(evalCases).where(eq(evalCases.id, 'case_ask-no-details'));
    const old = new Date(Date.now() - 100 * 86_400_000);
    await db.update(demoOrders).set({ deliveredAt: old }).where(eq(demoOrders.status, 'delivered'));
    await db.insert(demoRefunds).values({ id: 'refund_x', orderId: 'ORD-48213', amountInr: 1899, reason: 'x' });

    const lines: string[] = [];
    await seed((l) => lines.push(l));
    expect(lines.join('\n')).not.toContain('tmt_');
    expect((await db.select().from(teams).where(eq(teams.id, 'team_search')))[0]).toMatchObject({ rpm: 7, blockedTopics: ['politics'] });
    expect((await db.select().from(budgets).where(eq(budgets.teamId, 'team_marketing'))).find((b) => b.period === 'monthly')?.limitMc).toBe(42_000_000);
    expect(await casesOf('dataset_refund_queries')).toBe(23);
    expect((await db.select({ n: count() }).from(promptVersions))[0]?.n, 'two of each prompt').toBe(4);
    const days = async (id: string) => (Date.now() - ((await db.select().from(demoOrders).where(eq(demoOrders.id, id)))[0]?.deliveredAt?.getTime() ?? 0)) / 86_400_000;
    expect(Math.floor(await days('ORD-48227'))).toBe(1);
    expect(Math.floor(await days('ORD-48213'))).toBe(100);

    // A day later the order can be refunded again. The refunds that belong to the examples stay.
    const examples = async () => (await db.select().from(demoRefunds)).filter((r) => r.id.startsWith('refund_seed_')).length;
    const before = await examples();
    await db.update(demoOrders).set({ refundedAt: new Date() }).where(eq(demoOrders.id, 'ORD-48213'));
    await db.update(demoRefunds).set({ createdAt: new Date(Date.now() - 25 * 3_600_000) }).where(eq(demoRefunds.id, 'refund_x'));
    await refreshDemoOrders(db);
    expect(await db.select().from(demoRefunds).where(eq(demoRefunds.id, 'refund_x'))).toEqual([]);
    expect((await db.select().from(demoOrders).where(eq(demoOrders.id, 'ORD-48213')))[0]?.refundedAt).toBeNull();
    expect(Math.floor(await days('ORD-48213'))).toBe(2);
    expect([before > 0, await examples()]).toEqual([true, before]);
  });
});
