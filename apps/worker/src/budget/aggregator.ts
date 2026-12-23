import { loadPricing } from '@tomato/db';
import type { Incoming } from '@tomato/kafka';
import type { BudgetStatus, LedgerEvent, RateCard } from '@tomato/shared';
import type { Deps } from '../deps.ts';
import { sendToDlq } from '../dlq.ts';
import { isPoison } from '../errors.ts';
import { GroupConsumer } from '@tomato/kafka';
import type { RoleStates } from '../health.ts';
import { describeError, log } from '../log.ts';
import { type Role, reportFailure } from '../loop.ts';
import { metrics } from '../metrics.ts';
import { loadOffsets, saveOffsets } from '../offsets.ts';
import { publishStatuses } from './balances.ts';
import { applyEvents, parseLedgerEvent } from './ledger.ts';
import { sendToRetry } from './retry.ts';

export function startAggregator(d: Deps, states: RoleStates): Role {
  states.started('budget');
  const consumer = new GroupConsumer({
    group: d.config.groups.usage,
    topics: [d.config.topics.usage],
    maxBatch: 200,
    maxWaitMs: 300,
    loadOffsets: (parts) => loadOffsets(d.db, d.config.groups.usage, parts),
    onBatch: async (batch) => {
      await processBatch(d, batch);
      states.ok('budget');
    },
    onError: (e) => reportFailure(states, 'budget', e),
  });
  return {
    stop: async () => {
      await consumer.close();
      states.stopped('budget');
    },
  };
}

/** Resolves only when every message of the batch is in the ledger, on the retry topic or in the DLQ. */
export async function processBatch(d: Deps, batch: Incoming[]): Promise<void> {
  // Read once per batch, so a new price applies at once. First, because it also fails first when
  // Postgres is down, before anything is sent to the DLQ.
  const cards = await loadPricing(d.db);
  if (cards.length === 0) throw new Error('no rate card in the database yet');

  const good: { m: Incoming; event: LedgerEvent }[] = [];
  for (const m of batch) {
    const r = parseLedgerEvent(m.value);
    if ('event' in r) good.push({ m, event: r.event });
    else {
      await sendToDlq(d, d.config.topics.usageDlq, m, r.error);
      metrics.events.inc({ role: 'budget', result: 'dlq' });
    }
  }

  try {
    await publishStatuses(d, await commit(d, batch, good.map((g) => g.event), cards));
    metrics.events.inc({ role: 'budget', result: 'ok' }, good.length);
  } catch (e) {
    if (!isPoison(e)) throw e;
    log('warn', 'batch failed, applying its events one by one', { error: describeError(e), size: good.length });
    await processOneByOne(d, good, cards);
    await saveOffsets(d.db, d.config.groups.usage, batch);
  }
  metrics.batches.inc({ role: 'budget' });
  const last = good.at(-1);
  if (last) metrics.lag.set({ role: 'budget' }, (Date.now() - Date.parse(last.event.ts)) / 1000);
}

/** Finds the event that breaks the batch and moves it out of the way, so the others are charged. */
async function processOneByOne(d: Deps, good: { m: Incoming; event: LedgerEvent }[], cards: RateCard[]): Promise<void> {
  for (const { m, event } of good) {
    try {
      await publishStatuses(d, await commit(d, [m], [event], cards));
      metrics.events.inc({ role: 'budget', result: 'ok' });
    } catch (e) {
      if (!isPoison(e)) throw e;
      await sendToRetry(d, m, 1, describeError(e));
      metrics.events.inc({ role: 'budget', result: 'retry' });
    }
  }
}

/** Ledger rows, balances and Kafka offsets in one transaction: all of them happen, or none. */
export async function commit(d: Deps, batch: Incoming[], events: LedgerEvent[], cards: RateCard[]): Promise<BudgetStatus[]> {
  const statuses = await d.db.transaction(async (tx) => {
    const changed = await applyEvents(tx, events, cards, d.config.now());
    await saveOffsets(tx, d.config.groups.usage, batch);
    return changed;
  });
  // One line per request would double the log, so this is for LOG_LEVEL=debug. The ledger row says the same.
  for (const e of events) if (e.kind === 'usage') log('debug', 'usage charged', { trace_id: e.trace_id, event_id: e.event_id, team_id: e.team_id });
  return statuses;
}
