import type { TraceRow, TraceSpan } from '@tomato/analytics';

export type SpanNode<T extends TraceSpan = TraceSpan> = T & { depth: number };

/** Depth-first order with the depth of each span. A span whose parent is unknown counts as a root. */
export function orderSpans<T extends TraceSpan>(spans: T[]): SpanNode<T>[] {
  const ids = new Set(spans.map((s) => s.span_id));
  const children = Map.groupBy(spans, (s) => (ids.has(s.parent_span_id) && s.parent_span_id !== s.span_id ? s.parent_span_id : ''));
  const out: SpanNode<T>[] = [];
  const seen = new Set<string>();
  const visit = (parent: string, depth: number) => {
    for (const s of children.get(parent) ?? []) {
      if (seen.has(s.span_id)) continue;
      seen.add(s.span_id);
      out.push({ ...s, depth });
      visit(s.span_id, depth + 1);
    }
  };
  visit('', 0);
  // Spans that point at each other in a circle are reachable from no root. Show them anyway.
  for (const s of spans) if (!seen.has(s.span_id)) out.push({ ...s, depth: 0 });
  return out;
}

export const PUBLIC_TEAM = 'team_refund_agent';

/** The one trace view without a login. A single row of another team hides the whole trace. */
export function isPublicTrace(t: { requests: Pick<TraceRow, 'team_id'>[]; spans: Pick<TraceSpan, 'team_id'>[] }): boolean {
  const rows = [...t.requests, ...t.spans];
  return rows.length > 0 && rows.every((r) => r.team_id === PUBLIC_TEAM);
}
