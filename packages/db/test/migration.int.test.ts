/** Upgrade of a database that already has eval runs: from the release of the morning of 27 December. */
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { envStr } from '@tomato/shared';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { addPromptVersion, checkEvalGate, createDb, eq, loadPack, schema, sql, SYSTEM } from '../src/index.ts';
import { runMigrations } from '../src/migrate.ts';

const name = `migration_test_${randomUUID().slice(0, 8)}`;
const url = new URL(envStr('DATABASE_URL'));
const root = createDb({ max: 1 });
const folder = mkdtempSync(join(tmpdir(), 'migrations-'));
let test: ReturnType<typeof createDb>;

beforeAll(async () => {
  await root.db.execute(sql.raw(`create database ${name}`));
  url.pathname = `/${name}`;
  vi.stubEnv('DATABASE_URL', url.toString());
  test = createDb({ max: 2 });
  await test.db.execute(sql`create extension if not exists vector`);
  // The folder as it was before eval packs.
  cpSync(fileURLToPath(new URL('../migrations', import.meta.url)), folder, { recursive: true });
  const journal = join(folder, 'meta/_journal.json');
  const all = JSON.parse(readFileSync(journal, 'utf8')) as { entries: { idx: number }[] };
  writeFileSync(journal, JSON.stringify({ ...all, entries: all.entries.filter((e) => e.idx <= 5) }));
  await migrate(test.db, { migrationsFolder: folder });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
  await test?.pool.end();
  await root.db.execute(sql.raw(`drop database if exists ${name}`));
  await root.pool.end();
});

it('old runs keep counting, the 24 cases become the pack of the refund agent, and budgets get a part for evals', async () => {
  const { db } = test;
  const summary = [1, 2].flatMap((version) => ['gpt-6-luna', 'claude-haiku-5-5'].map((model) => ({ version, model, passed: 20 + version, total: 24, accuracy: (20 + version) / 24, critical_passed: 8, critical_total: 8, p50_ms: 1, p95_ms: 1, mean_cost_mc: 1, errors: 0 })));
  // Written in SQL, because the code of today already knows the new columns.
  await db.execute(sql`insert into teams (id, name, routing, rpm, pii, created_via_eval_hook) values ('team_refund_agent', 'refund-agent', '{"default":"cheapest"}', 1, '{}', false), ('team_x', 'x', '{"default":"cheapest"}', 1, '{}', false), ('team_hook', 'hook', '{"default":"cheapest"}', 1, '{}', true)`);
  await db.execute(sql`insert into budgets (team_id, period, limit_mc) values ('team_refund_agent', 'daily', 50000000), ('team_refund_agent', 'monthly', 500000000), ('team_x', 'daily', null), ('team_x', 'monthly', 7000000), ('team_hook', 'monthly', 5000000)`);
  await db.execute(sql`insert into prompts (id, name, live_version, critical) values ('p1', 'refund-resolution', 1, true), ('p2', 'other', 1, true)`);
  await db.execute(sql`insert into prompt_versions (prompt_id, version, template, variables, sha256, created_by) values ('p1', 1, 'a', '[]', 'x', 't'), ('p1', 2, 'b', '[]', 'x', 't')`);
  await db.execute(sql`insert into eval_datasets (id, name) values ('dataset_refund_queries', 'refund-queries'), ('dataset_other', 'other')`);
  await db.execute(sql`insert into eval_cases (id, dataset_id, name, input, expected, critical) values ('c1', 'dataset_refund_queries', 'one', '{"messages":[{"role":"user","content":"hi"}],"variables":{}}', '{"decision":"eligible"}', true)`);
  await db.execute(sql`insert into eval_runs (id, dataset_id, prompt_id, versions, models, status, summary, created_by) values ('r1', 'dataset_refund_queries', 'p1', '[1,2]', '["gpt-6-luna","claude-haiku-5-5"]', 'done', ${JSON.stringify(summary)}::jsonb, 't')`);
  await db.execute(sql`insert into eval_results (run_id, case_id, version, model, passed, scores, latency_ms, cost_mc) values ('r1', 'c1', 2, 'gpt-6-luna', true, '{}', 1, 1)`);

  await runMigrations();

  const pack = await loadPack(db, 'p1');
  expect(pack?.dataset).toMatchObject({ id: 'dataset_refund_queries', kind: 'refund_agent', teamId: 'team_refund_agent', revision: 1, models: ['gpt-6-luna', 'claude-haiku-5-5'], pass: { or_one_case: true } });
  expect(await loadPack(db, 'p2')).toBeNull();
  const [prompt] = await db.select().from(schema.prompts).where(eq(schema.prompts.id, 'p1'));
  expect(await checkEvalGate(db, prompt!, 2)).toMatchObject({ passed: true, runId: 'r1' });
  // The version that is still running during the deploy writes rows without the new columns.
  await db.execute(sql`insert into eval_runs (id, dataset_id, prompt_id, versions, models, created_by) values ('r2', 'dataset_refund_queries', 'p1', '[1]', '["gpt-6-luna"]', 't')`);
  await db.execute(sql`insert into budgets (team_id, period, limit_mc) values ('team_hook', 'daily', 1)`);
  expect(await addPromptVersion(db, 'p1', { template: 'c' }, SYSTEM)).toBe(3);

  const budgets = await db.select().from(schema.budgets);
  const part = (team: string, period: string) => budgets.find((b) => b.teamId === team && b.period === period)?.evalLimitMc;
  expect([part('team_refund_agent', 'daily'), part('team_refund_agent', 'monthly'), part('team_x', 'daily'), part('team_x', 'monthly'), part('team_hook', 'monthly')]).toEqual([20_000_000, 100_000_000, null, 700_000, 0]);
});
