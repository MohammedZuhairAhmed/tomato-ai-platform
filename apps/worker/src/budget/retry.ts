import { loadPricing } from '@tomato/db';
import type { Incoming } from '@tomato/kafka';
import type { Deps } from '../deps.ts';
import { sendToDlq } from '../dlq.ts';
import { isPoison } from '../errors.ts';
import { GroupConsumer } from '@tomato/kafka';
import type { RoleStates } from '../health.ts';
import { describeError, log, traceIdOf } from '../log.ts';
import { type Role, reportFailure, sleep } from '../loop.ts';
import { metrics, published } from '../metrics.ts';
import { loadOffsets, saveOffsets } from '../offsets.ts';
import { publishStatuses } from './balances.ts';
import { applyEvents, parseLedgerEvent } from './ledger.ts';

export const MAX_RETRIES = 3;

export async function sendToRetry(d: Deps, m: Incoming, attempt: number, error: string): Promise<void> {
  const topic = d.config.topics.usageRetry;
  await d.producer.send(topic, m.key, m.value, {
    attempt: String(attempt),
    not_before: String(Date.now() + d.config.retryDelayMs),
    error,
  });
  published(topic);
  log('warn', 'usage event failed, trying again later', { trace_id: traceIdOf(m.value), attempt, error });
}

/**
 * Tries failed events again, away from the main stream so that they hold nobody up. Every message
 * waits the same time, so waiting for the first one never delays the ones behind it any further.
 */
export function startRetry(d: Deps, states: RoleStates): Role {
  const abort = new AbortController();
  states.started('budget-retry');
  const consumer = new GroupConsumer({
    group: d.config.groups.usageRetry,
    topics: [d.config.topics.usageRetry],
    maxBatch: 1,
    loadOffsets: (parts) => loadOffsets(d.db, d.config.groups.usageRetry, parts),
    onBatch: async (batch) => {
      for (const m of batch) {
        await sleep(Number(m.headers.not_before ?? 0) - Date.now(), abort.signal);
        // The offset is not saved, so the next owner of the partition gets the message again.
        if (abort.signal.aborted) throw new Error('shutting down');
        await retryOne(d, m);
      }
      states.ok('budget-retry');
    },
    onError: (e) => {
      if (!abort.signal.aborted) reportFailure(states, 'budget-retry', e);
    },
  });
  return {
    stop: async () => {
      abort.abort();
      await consumer.close();
      states.stopped('budget-retry');
    },
  };
}

async function retryOne(d: Deps, m: Incoming): Promise<void> {
  const group = d.config.groups.usageRetry;
  const attempt = Number(m.headers.attempt ?? 1);
  const parsed = parseLedgerEvent(m.value);
  if ('error' in parsed) {
    await sendToDlq(d, d.config.topics.usageDlq, m, parsed.error);
    return saveOffsets(d.db, group, [m]);
  }
  try {
    const cards = await loadPricing(d.db);
    const statuses = await d.db.transaction(async (tx) => {
      const changed = await applyEvents(tx, [parsed.event], cards, d.config.now());
      await saveOffsets(tx, group, [m]);
      return changed;
    });
    await publishStatuses(d, statuses);
    log('info', 'usage event charged on a retry', { trace_id: traceIdOf(m.value), attempt });
    metrics.events.inc({ role: 'budget-retry', result: 'ok' });
  } catch (e) {
    if (!isPoison(e)) throw e;
    if (attempt < MAX_RETRIES) {
      await sendToRetry(d, m, attempt + 1, describeError(e));
    } else {
      metrics.events.inc({ role: 'budget-retry', result: 'dlq' });
      await sendToDlq(d, d.config.topics.usageDlq, m, `failed ${attempt} retries: ${describeError(e)}`);
    }
    await saveOffsets(d.db, group, [m]);
  }
}
