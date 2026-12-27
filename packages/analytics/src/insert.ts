import type { ClickHouseClient } from '@clickhouse/client';
import type { Span, TraceEvent } from '@tomato/shared';

const ts = (ms: number | string): string => new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
/** Spans keep microseconds, because several steps of a request fit into one millisecond. */
const tsMicro = (ms: number): string => ts(ms) + String(Math.floor((ms % 1) * 1000)).padStart(3, '0');

export async function insertTraceEvents(ch: ClickHouseClient, events: TraceEvent[]): Promise<void> {
  const requests = events.flatMap((e) => (e.summary ? [{ ...e.summary, ts: ts(e.summary.ts) }] : []));
  const spans: Span[] = events.flatMap((e) => e.spans);
  const insert = async (table: string, values: unknown[]) => {
    if (values.length) await ch.insert({ table, values, format: 'JSONEachRow' });
  };
  await insert('requests', requests);
  await insert('shadow_results', events.flatMap((e) => (e.shadow ? [{ ...e.shadow, ts: ts(e.shadow.ts) }] : [])));
  await insert(
    'spans',
    spans.map((s) => ({
      trace_id: s.trace_id,
      span_id: s.span_id,
      parent_span_id: s.parent_span_id ?? '',
      name: s.name,
      service: s.service,
      team_id: s.team_id,
      start_time: tsMicro(s.start_ms),
      duration_ms: s.duration_ms,
      status: s.status,
      attributes: JSON.stringify(s.attributes),
    })),
  );
  await insert(
    'payloads',
    spans.flatMap((s) =>
      s.payload
        ? [{ trace_id: s.trace_id, span_id: s.span_id, team_id: s.team_id, ts: ts(s.start_ms), input: s.payload.input ?? '', output: s.payload.output ?? '', truncated: s.payload.truncated }]
        : [],
    ),
  );
}
