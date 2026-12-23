/**
 * Starts the default comparison: refund-resolution v1 and v2 on two models.
 *   pnpm --filter @tomato/eval-runner enqueue            start it and exit
 *   pnpm --filter @tomato/eval-runner enqueue --wait     also wait and print the table
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createDb, schema } from '@tomato/db';
import { DATASET_ID, PROMPT_NAME } from '@tomato/db/seed';
import { createBlockingRedis } from '@tomato/redis';
import { formatInr, newUlid } from '@tomato/shared';
import { Queue } from 'bullmq';
import { eq } from '@tomato/db';
import { type EvalJob, QUEUE_NAME } from './worker.ts';

const { values } = parseArgs({
  // pnpm passes a "--" on to the script.
  args: process.argv.slice(2).filter((a) => a !== '--'),
  options: {
    versions: { type: 'string', default: '1,2' },
    models: { type: 'string', default: 'gpt-6-luna,claude-haiku-5-5' },
    wait: { type: 'boolean', default: false },
  },
});
const versions = values.versions.split(',').map(Number);
const models = values.models.split(',');
const { evalRuns, prompts } = schema;

const { db, pool } = createDb({ max: 2, name: 'eval-enqueue' });
const connection = createBlockingRedis();
const queue = new Queue<EvalJob>(QUEUE_NAME, { connection });
try {
  const [prompt] = await db.select({ id: prompts.id }).from(prompts).where(eq(prompts.name, PROMPT_NAME));
  if (!prompt) throw new Error(`There is no prompt "${PROMPT_NAME}". Run pnpm db:seed first.`);
  const id = `run_${newUlid()}`;
  await db.insert(evalRuns).values({ id, datasetId: DATASET_ID, promptId: prompt.id, versions, models, createdBy: 'cli' });
  await queue.add('run', { run_id: id }, { jobId: id });
  console.log(`Eval run ${id} is queued: versions ${versions.join(', ')} on ${models.join(', ')}.`);
  if (values.wait) await waitFor(id);
} finally {
  await queue.close();
  connection.disconnect();
  await pool.end();
}

async function waitFor(id: string): Promise<void> {
  for (;;) {
    const [run] = await db.select().from(evalRuns).where(eq(evalRuns.id, id));
    if (run?.status === 'failed') throw new Error(`The run failed: ${run.error}`);
    if (run?.status === 'done') {
      console.table(
        run.summary?.map((s) => ({
          prompt: `v${s.version}`,
          model: s.model,
          passed: `${s.passed}/${s.total}`,
          critical: `${s.critical_passed}/${s.critical_total}`,
          'p50 ms': s.p50_ms,
          'p95 ms': s.p95_ms,
          'mean cost': formatInr(s.mean_cost_mc),
          errors: s.errors,
        })),
      );
      return;
    }
    console.log(`${run?.status}: ${run?.done}/${run?.total || '?'}`);
    await sleep(2000);
  }
}
