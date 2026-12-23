import { listTraces } from '@tomato/analytics';
import { fromClickHouse, route } from '@/lib/api.ts';
import { ch } from '@/lib/clients.ts';
import { parseTraceFilter } from '@/lib/trace-filter.ts';

export const GET = route(async ({ req }) => ({
  traces: await fromClickHouse(listTraces(ch(), parseTraceFilter(Object.fromEntries(new URL(req.url).searchParams)).query)),
}));
