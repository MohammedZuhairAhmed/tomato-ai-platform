/** Takes eval runs from the BullMQ queue. One run at a time; inside a run, cases run in parallel. */
import { schema } from '@tomato/db';
import { createBlockingRedis } from '@tomato/redis';
import { DelayedError, type Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import { and, asc, inArray, lte } from '@tomato/db';
import { RunError } from './gateway-client.ts';
import { describeError, log } from './log.ts';
import { isOutage, throughOutages } from './outage.ts';
import { executeRun, markFailed, type RunDeps } from './run.ts';

export const QUEUE_NAME = 'evals';
export interface EvalJob {
  run_id: string;
}

/** Waits before another try when the database was away for a moment. */
const OUTAGE_WAITS_MS = [2_000, 10_000];

/** For the page of the run. The message of a failed query is the query, which helps nobody there. */
export const reasonOf = (e: unknown): string =>
  e instanceof RunError ? e.message : isOutage(e) ? 'The database was not reachable. The answers so far are stored. Continue the run when it is back.' : describeError(e);

const STOPPING = new Error('the eval runner is shutting down');

export function startWorker(deps: RunDeps, queueName = QUEUE_NAME): { worker: Worker<EvalJob>; stop: () => Promise<void> } {
  const stopping = new AbortController();
  const connection = createBlockingRedis();

  const process = async (job: Job<EvalJob>, token?: string): Promise<void> => {
    const runId = job.data.run_id;
    const started = Date.now();
    log('info', 'eval run started', { run_id: runId, attempt: job.attemptsMade + 1 });
    try {
      const outcome = await throughOutages(
        () => executeRun(deps, runId, stopping.signal),
        stopping.signal,
        OUTAGE_WAITS_MS,
        (e, wait_ms) => log('warn', 'the database was away, the eval run goes on in a moment', { run_id: runId, error: describeError(e), wait_ms }),
      );
      log('info', 'eval run finished', { run_id: runId, outcome, ms: Date.now() - started });
    } catch (e) {
      if (e === STOPPING) {
        // Back into the queue, so the next process continues where this one stopped.
        await job.moveToDelayed(Date.now() + 1000, token);
        throw new DelayedError();
      }
      const message = reasonOf(e);
      const final = e instanceof RunError || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      log('error', 'eval run failed', { run_id: runId, error: describeError(e), will_retry: !final });
      if (final) await markFailed(deps.db, runId, message);
      if (e instanceof RunError) throw new UnrecoverableError(message);
      throw e;
    }
  };

  const worker = new Worker<EvalJob>(queueName, process, {
    connection,
    concurrency: 1,
    // A crashed process leaves its job locked. After this time another process takes it over.
    lockDuration: 60_000,
    maxStalledCount: 5,
  });
  worker.on('error', (e) => log('error', 'queue error', { error: describeError(e) }));

  return {
    worker,
    async stop() {
      stopping.abort(STOPPING);
      await worker.close();
      connection.disconnect();
    },
  };
}

/**
 * Runs that were waiting when Redis lost its data would wait forever. Adding them again is safe: the
 * run id is the job id, and BullMQ ignores an id it already has. With `minAgeMs` a run that somebody is
 * putting into the queue at this moment is left to them.
 */
export async function requeueUnfinished(deps: Pick<RunDeps, 'db'>, queueName = QUEUE_NAME, minAgeMs = 0): Promise<number> {
  const { evalRuns } = schema;
  const runs = await deps.db.select({ id: evalRuns.id }).from(evalRuns).where(and(inArray(evalRuns.status, ['queued', 'running']), lte(evalRuns.createdAt, new Date(Date.now() - minAgeMs)))).orderBy(asc(evalRuns.createdAt));
  const connection = createBlockingRedis();
  const queue = new Queue<EvalJob>(queueName, { connection });
  let added = 0;
  try {
    for (const r of runs) {
      // A job that BullMQ gave up on still occupies the id, so it is removed first.
      const old = await queue.getJob(r.id);
      if (old && !(await old.isFailed())) continue;
      await old?.remove();
      added++;
      await queue.add('run', { run_id: r.id }, { jobId: r.id });
    }
  } finally {
    await queue.close();
    connection.disconnect();
  }
  return added;
}
