import type { listTraces } from '@tomato/analytics';
import { parseRange, type RangeKey } from './ranges.ts';

export const PAGE_SIZE = 50;
type Query = Parameters<typeof listTraces>[1];

/** Reads the trace list filters from the URL, for both the page and the API. */
export function parseTraceFilter(q: Record<string, string | string[] | undefined>): { range: RangeKey; page: number; query: Query } {
  const one = (k: string) => (typeof q[k] === 'string' && q[k] !== '' ? q[k] : undefined);
  const range = parseRange(one('range'), Date.now(), '24h');
  const page = Math.min(Math.max(1, Math.trunc(Number(one('page'))) || 1), 200);
  const provider = one('provider');
  return {
    range: range.key,
    page,
    query: {
      from: range.from,
      to: range.to,
      teamId: one('team'),
      onlyErrors: one('errors') === '1',
      onlyFallback: one('fallback') === '1',
      ...(provider && { provider }),
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE,
    },
  };
}
