import { ensureSchema, insertTraceEvents } from '@tomato/analytics';
import type { Incoming } from '@tomato/kafka';
import { scrub, scrubDeep, type Span, type TraceEvent, traceEventSchema } from '@tomato/shared';
import type { Deps } from './deps.ts';
import { sendToDlq } from './dlq.ts';
import { isPoison } from './errors.ts';
import { GroupConsumer } from '@tomato/kafka';
import type { RoleStates } from './health.ts';
import { describeError, log } from './log.ts';
import { type Role, reportFailure, sleep } from './loop.ts';
import { metrics } from './metrics.ts';
import { loadOffsets, saveOffsets } from './offsets.ts';

const DAY = 86_400_000;

export function startTraceSink(d: Deps, states: RoleStates): Role {
  const abort = new AbortController();
  states.started('traces');
  let consumer: GroupConsumer | null = null;
  const starting = (async () => {
    // Traces wait in Kafka until ClickHouse is there and has its tables.
    while (!abort.signal.aborted) {
      try {
        await ensureSchema(d.ch);
        break;
      } catch (e) {
        reportFailure(states, 'traces', e);
        await sleep(2000, abort.signal);
      }
    }
    if (abort.signal.aborted) return;
    consumer = new GroupConsumer({
      group: d.config.groups.traces,
      topics: [d.config.topics.traces],
      maxBatch: 200,
      maxWaitMs: 1000,
      loadOffsets: (parts) => loadOffsets(d.db, d.config.groups.traces, parts),
      // Insert first, then move on. A repeat after a crash is harmless: the tables keep one row per id.
      onBatch: async (batch) => {
        await storeTraces(d, batch);
        await saveOffsets(d.db, d.config.groups.traces, batch);
        states.ok('traces');
      },
      onError: (e) => reportFailure(states, 'traces', e),
    });
  })();
  return {
    stop: async () => {
      abort.abort();
      await starting;
      await consumer?.close();
      states.stopped('traces');
    },
  };
}

export async function storeTraces(d: Deps, batch: Incoming[]): Promise<void> {
  const good: { m: Incoming; event: TraceEvent }[] = [];
  const bad: { m: Incoming; error: string }[] = [];
  for (const m of batch) {
    const r = parseTraceEvent(m.value, d.config.now());
    if ('event' in r) good.push({ m, event: scrubTraceEvent(r.event) });
    else bad.push({ m, error: r.error });
  }
  try {
    await insertTraceEvents(d.ch, good.map((g) => g.event));
  } catch (e) {
    if (!isPoison(e)) throw e;
    log('warn', 'trace batch refused, inserting its events one by one', { error: describeError(e), size: good.length });
    for (const { m, event } of good) {
      try {
        await insertTraceEvents(d.ch, [event]);
      } catch (e2) {
        if (!isPoison(e2)) throw e2;
        bad.push({ m, error: describeError(e2) });
      }
    }
  }
  // Last, so that a ClickHouse outage does not send the same bad message again on every attempt.
  // A message that failed validation was never scrubbed, so its text is scrubbed as a whole.
  for (const { m, error } of bad) await sendToDlq(d, d.config.topics.tracesDlq, m, error, scrub(m.value));

  metrics.batches.inc({ role: 'traces' });
  metrics.events.inc({ role: 'traces', result: 'ok' }, batch.length - bad.length);
  metrics.events.inc({ role: 'traces', result: 'dlq' }, bad.length);
  const newest = good.at(-1)?.event;
  const at = newest?.summary ? Date.parse(newest.summary.ts) : newest?.spans[0]?.start_ms;
  if (at) metrics.lag.set({ role: 'traces' }, (Date.now() - at) / 1000);
}

/** Error texts name the field, never the value. */
export function parseTraceEvent(value: string, now: number): { event: TraceEvent } | { error: string } {
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    return { error: 'not valid JSON' };
  }
  const r = traceEventSchema.safeParse(json);
  if (!r.success) return { error: `does not match the trace schema: ${r.error.issues[0]?.path.join('.') || r.error.issues[0]?.code}` };
  // Agents choose their own timestamps. The tables have one partition per day and ClickHouse refuses
  // an insert that touches more than 100, so one agent with random dates could block every trace.
  const times = [...r.data.spans.map((s) => s.start_ms), ...(r.data.summary ? [Date.parse(r.data.summary.ts)] : []), ...(r.data.shadow ? [Date.parse(r.data.shadow.ts)] : [])];
  if (!times.every((t) => t > now - 30 * DAY && t < now + DAY)) return { error: 'timestamp is not within the last 30 days' };
  return { event: r.data };
}

const HEX_ID = /^(?=.*[a-f])(?:[0-9a-f]{32}|[0-9a-f]{16})$/;

/**
 * Second redaction pass, in case a caller or an agent sent something the gateway did not redact.
 * Only fields a user can influence are touched: a digit run inside an id can look like a phone
 * number, and an id that changes breaks the link between a request and its spans.
 */
export function scrubTraceEvent(e: TraceEvent): TraceEvent {
  return {
    ...e,
    summary: e.summary && { ...e.summary, user: scrub(e.summary.user ?? '') },
    spans: e.spans.map(scrubSpan),
    ...(e.shadow ? { shadow: { ...e.shadow, answer: scrub(e.shadow.answer), reason: scrub(e.shadow.reason) } } : {}),
  };
}

function scrubSpan(s: Span): Span {
  const external = s.service !== 'gateway';
  const attributes = Object.fromEntries(
    Object.entries(s.attributes).map(([k, v]) => {
      if (typeof v === 'string') return [k, HEX_ID.test(v) ? v : scrub(v)];
      // An agent may send a phone number as a number. The gateway's own numbers are counters.
      if (typeof v === 'number' && external && scrub(String(v)) !== String(v)) return [k, scrub(String(v))];
      return [k, v];
    }),
  );
  return {
    ...s,
    name: external ? scrub(s.name) : s.name,
    service: scrub(s.service),
    attributes,
    payload: scrubDeep(s.payload),
  };
}
