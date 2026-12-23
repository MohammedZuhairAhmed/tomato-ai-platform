import { fromClickHouse, route } from '@/lib/api.ts';
import { dashboard } from '@/lib/dashboard.ts';
import { parseRange } from '@/lib/ranges.ts';

export const GET = route(async ({ req }) => {
  const q = new URL(req.url).searchParams;
  return fromClickHouse(dashboard(parseRange(q.get('range')), q.get('team') ?? undefined));
});
