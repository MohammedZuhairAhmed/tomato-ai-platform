import { expect, it } from 'vitest';
import { RunError } from '../src/gateway-client.ts';
import { throughOutages } from '../src/outage.ts';
import { reasonOf } from '../src/worker.ts';

/** As drizzle wraps it: the message is the query, the cause is what happened. */
const failedQuery = (cause: Error) => new Error('Failed query: insert into "eval_results" values ($1)', { cause });
const away = failedQuery(new Error('Connection terminated unexpectedly'));
const live = new AbortController().signal;

it('goes on after a short outage, and gives up after the last wait', async () => {
  let n = 0;
  const waits: number[] = [];
  const failing = (times: number) => async () => {
    if (n++ < times) throw away;
    return 'done';
  };
  expect(await throughOutages(failing(2), live, [1, 2], (_e, ms) => waits.push(ms))).toBe('done');
  expect([n, waits]).toEqual([3, [1, 2]]);
  n = 0;
  await expect(throughOutages(failing(9), live, [1, 2], () => {})).rejects.toBe(away);
  expect(n).toBe(3);
});
it('does not repeat what would fail again, or what somebody stopped', async () => {
  let n = 0;
  const once = (e: Error) => async () => {
    n++;
    throw e;
  };
  for (const e of [new RunError('no budget'), failedQuery(new Error('column "x" does not exist'))]) await expect(throughOutages(once(e), live, [1], () => {})).rejects.toBe(e);
  await expect(throughOutages(once(away), AbortSignal.abort(), [1], () => {})).rejects.toBe(away);
  expect(n).toBe(3);
});
it('the reason on the page never shows a query', () => {
  expect(reasonOf(away)).toMatch(/^The database was not reachable/);
  expect(reasonOf(new RunError('no budget'))).toBe('no budget');
  expect(reasonOf(failedQuery(new Error('column "x" does not exist')))).toBe('column "x" does not exist');
});
