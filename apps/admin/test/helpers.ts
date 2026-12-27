import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type Db, deleteTeam, hashPassword, schema, SYSTEM } from '@tomato/db';
import { envStr } from '@tomato/shared';
import { and, inArray, isNull } from '@tomato/db';

const APP = join(import.meta.dirname, '..');
const PORT = Number(process.env.ADMIN_TEST_PORT ?? 3010);
/** ADMIN_TEST_URL points the tests at a server that is already running. */
export const BASE = process.env.ADMIN_TEST_URL ?? `http://127.0.0.1:${PORT}`;
/** A separate Redis database, so that faults, breakers and eval jobs of a test never reach a running gateway. */
export const REDIS_URL = process.env.ADMIN_TEST_URL ? envStr('REDIS_URL') : `${envStr('REDIS_URL').replace(/\/\d*$/, '')}/9`;
const SERVER = join(APP, '.next/standalone/apps/admin/server.js');
export const canRun = Boolean(process.env.ADMIN_TEST_URL) || existsSync(SERVER);

/** Starts the production build. `env` can break a dependency on purpose, e.g. a wrong ClickHouse address. */
export async function startServer(port = PORT, env: Record<string, string> = {}): Promise<{ url: string; stop: () => Promise<void> }> {
  const child: ChildProcess = spawn(process.execPath, [SERVER], {
    env: { ...process.env, REDIS_URL, ...env, NODE_ENV: 'production', PORT: String(port), HOSTNAME: '127.0.0.1' },
    stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`The admin server did not start. Is port ${port} in use?`);
    if (await fetch(`${url}/healthz`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    url,
    stop: () =>
      new Promise((resolve) => {
        child.once('exit', () => resolve());
        child.kill('SIGTERM');
      }),
  };
}

export type Role = 'viewer' | 'editor' | 'admin';
export const PASSWORD = 'correct horse battery';

export async function createUser(db: Db, role: Role): Promise<{ id: string; email: string }> {
  const id = `user_${randomUUID()}`;
  const email = `${role}-${id.slice(5, 13)}@test.example`;
  await db.insert(schema.adminUsers).values({ id, email, name: `Test ${role}`, passwordHash: await hashPassword(PASSWORD), role });
  return { id, email };
}

export const post = (path: string, body: unknown, headers: Record<string, string> = {}, base = BASE): Promise<Response> =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** Signs in and returns a small client that sends the session cookie. */
export async function signIn(email: string, base = BASE) {
  const res = await post('/api/admin/login', { email, password: PASSWORD }, {}, base);
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0] ?? '';
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + path, {
      method,
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/json', ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    let json: any = null; // Answers have many shapes, and the tests assert on them.
    try {
      json = JSON.parse(text);
    } catch {
      // An HTML page.
    }
    return { status: r.status, headers: r.headers, text, json };
  };
  return { cookie, setCookie, call };
}
export type Client = Awaited<ReturnType<typeof signIn>>;

/**
 * Hides what these users made, so test runs do not fill the lists of a shared database. Teams are
 * soft-deleted like in the UI, because a budget message for one may still be on its way through Kafka.
 */
export async function removeCreatedBy(db: Db, emails: string[]): Promise<void> {
  const { auditLog, evalCases, evalDatasets, evalResults, evalRuns, promptEvents, prompts, promptVersions, teams } = schema;
  const made = await db
    .select({ action: auditLog.action, target: auditLog.target })
    .from(auditLog)
    .where(and(inArray(auditLog.actor, emails), inArray(auditLog.action, ['team.create', 'prompt.create'])));
  const ids = (action: string) => ['none', ...made.filter((m) => m.action === action).map((m) => m.target)];
  const live = await db.select({ id: teams.id }).from(teams).where(and(inArray(teams.id, ids('team.create')), isNull(teams.deletedAt)));
  for (const t of live) await deleteTeam(db, t.id, SYSTEM, 'test clean-up');

  const promptIds = ids('prompt.create');
  const runIds = ['none', ...(await db.select({ id: evalRuns.id }).from(evalRuns).where(inArray(evalRuns.promptId, promptIds))).map((r) => r.id)];
  await db.delete(evalResults).where(inArray(evalResults.runId, runIds));
  await db.delete(evalRuns).where(inArray(evalRuns.id, runIds));
  const packIds = ['none', ...(await db.select({ id: evalDatasets.id }).from(evalDatasets).where(inArray(evalDatasets.promptId, promptIds))).map((d) => d.id)];
  await db.delete(evalCases).where(inArray(evalCases.datasetId, packIds));
  await db.delete(evalDatasets).where(inArray(evalDatasets.id, packIds));
  await db.delete(promptEvents).where(inArray(promptEvents.promptId, promptIds));
  await db.delete(promptVersions).where(inArray(promptVersions.promptId, promptIds));
  await db.delete(prompts).where(inArray(prompts.id, promptIds));
}
