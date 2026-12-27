/** One eval run: every case x prompt version x model, stored as it goes, so a restart can continue. */
import { type Db, evalBudget, evalsStopped, loadCatalogue, loadPricing, PLATFORM_TEAM, schema } from '@tomato/db';
import type { TraceSender } from '@tomato/shared/telemetry';
import { selectCard } from '@tomato/shared';
import { and, asc, count, eq, inArray, isNull } from '@tomato/db';
import { type GatewayClient, RunError } from './gateway-client.ts';
import { log } from './log.ts';
import { type Candidate, playCase } from './play-case.ts';
import { playerFor } from './players/index.ts';
import { summarise } from './scorers.ts';

const { evalCases, evalDatasets, evalResults, evalRuns, prompts, promptVersions } = schema;

export interface RunDeps {
  db: Db;
  client: GatewayClient;
  traces: TraceSender;
  concurrency: number;
}

/** Throws the abort reason when `signal` stops it. Everything finished until then is kept. */
export async function executeRun(deps: RunDeps, runId: string, signal: AbortSignal): Promise<'done' | 'skipped'> {
  const { db } = deps;
  const [run] = await db.select().from(evalRuns).where(eq(evalRuns.id, runId));
  if (!run) throw new RunError(`there is no eval run ${runId}`);
  // The queue can deliver a job twice. A finished run must not be paid for again.
  if (run.status === 'done') return 'skipped';

  const [prompt] = await db.select().from(prompts).where(eq(prompts.id, run.promptId));
  const versions = await db
    .select()
    .from(promptVersions)
    .where(and(eq(promptVersions.promptId, run.promptId), inArray(promptVersions.version, run.versions)));
  const [dataset] = await db.select().from(evalDatasets).where(eq(evalDatasets.id, run.datasetId));
  if (!dataset) throw new RunError('the eval pack does not exist any more');
  // Fixed when the run started. Runs from before packs have no list, so they get theirs now.
  const caseIds = run.caseIds ?? (await fixCases(db, run.id, dataset.id));
  const cases = caseIds.length ? await db.select().from(evalCases).where(inArray(evalCases.id, caseIds)).orderBy(asc(evalCases.id)) : [];
  const player = playerFor(dataset.kind);
  const tools = run.tools ?? dataset.tools;
  if (!prompt || cases.length !== caseIds.length || versions.length !== new Set(run.versions).size || cases.length === 0) {
    throw new RunError('the prompt, one of its versions or the cases do not exist any more');
  }
  const card = selectCard(await loadPricing(db), Date.now());
  deps.client.catalogue = await loadCatalogue(db);
  // The team that owns the pack pays, judge included, up to the part of its budget that is for evals.
  const payer = dataset.teamId ?? PLATFORM_TEAM;
  const checkBudget = async (): Promise<void> => {
    const b = await evalBudget(db, payer);
    if (!b) throw new RunError('the team that owns this eval pack does not exist any more, so nobody can pay for the run');
    const why = evalsStopped(b);
    if (why) throw new RunError(why);
    deps.client.payer = { id: payer, name: b.team, allowed: b.allowed_providers };
  };
  await checkBudget();

  // Results with an error are played again: the reason (an outage, a rate limit) may be gone.
  const finished = await db.select().from(evalResults).where(and(eq(evalResults.runId, runId), isNull(evalResults.error)));
  const done = new Set(finished.map((r) => `${r.caseId}/${r.version}/${r.model}`));
  const candidates: Candidate[] = versions.flatMap((v) =>
    run.models.map((model) => ({ promptName: prompt.name, version: v.version, variableNames: v.variables, model })),
  );
  const todo = cases.flatMap((c) =>
    candidates.filter((k) => !done.has(`${c.id}/${k.version}/${k.model}`)).map((candidate) => ({ c, candidate })),
  );
  await db
    .update(evalRuns)
    .set({ status: 'running', error: null, done: done.size, total: cases.length * candidates.length })
    .where(eq(evalRuns.id, runId));

  // If one worker fails for good (bad key, budget), the others stop too instead of failing one by one.
  const failFast = new AbortController();
  const both = AbortSignal.any([signal, failFast.signal]);
  const worker = async (): Promise<void> => {
    for (let job = todo.shift(); job; job = todo.shift()) {
      const { c, candidate } = job;
      await checkBudget();
      const r = await playCase({ client: deps.client, traces: deps.traces, card, player, tools }, c, candidate, both);
      if (r.error) log('warn', 'eval case has no result', { trace_id: r.traceId, run_id: runId, case_id: c.id, version: candidate.version, model: candidate.model, error: r.error });
      const row = { ...r, runId, caseId: c.id, version: candidate.version, model: candidate.model };
      await db
        .insert(evalResults)
        .values(row)
        .onConflictDoUpdate({ target: [evalResults.runId, evalResults.caseId, evalResults.version, evalResults.model], set: r });
      const [n] = await db.select({ n: count() }).from(evalResults).where(eq(evalResults.runId, runId));
      await db.update(evalRuns).set({ done: n?.n ?? 0 }).where(eq(evalRuns.id, runId));
    }
  };
  const workers = Array.from({ length: deps.concurrency }, () =>
    worker().catch((e: unknown) => {
      failFast.abort(e);
      throw e;
    }),
  );
  const outcomes = await Promise.allSettled(workers);
  signal.throwIfAborted();
  if (outcomes.some((o) => o.status === 'rejected')) throw failFast.signal.reason;

  const results = await db
    .select({ r: evalResults, critical: evalCases.critical })
    .from(evalResults)
    .innerJoin(evalCases, eq(evalCases.id, evalResults.caseId))
    .where(eq(evalResults.runId, runId));
  const summary = summarise(results.map(({ r, critical }) => ({ ...r, critical })), run.versions, run.models);
  await db.update(evalRuns).set({ status: 'done', summary, finishedAt: new Date() }).where(eq(evalRuns.id, runId));
  return 'done';
}

async function fixCases(db: Db, runId: string, datasetId: string): Promise<string[]> {
  const rows = await db.select({ id: evalCases.id }).from(evalCases).where(and(eq(evalCases.datasetId, datasetId), isNull(evalCases.retiredAt))).orderBy(asc(evalCases.id));
  const caseIds = rows.map((r) => r.id);
  await db.update(evalRuns).set({ caseIds }).where(eq(evalRuns.id, runId));
  return caseIds;
}

export async function markFailed(db: Db, runId: string, error: string): Promise<void> {
  await db.update(evalRuns).set({ status: 'failed', error: error.slice(0, 500), finishedAt: new Date() }).where(eq(evalRuns.id, runId));
}
