import { getTrace } from '@tomato/analytics';
import { ApiError } from '@tomato/shared';
import { fromClickHouse, route } from '@/lib/api.ts';
import { ch } from '@/lib/clients.ts';

export const GET = route<{ id: string }>(async ({ params }) => {
  const trace = await fromClickHouse(getTrace(ch(), params.id));
  if (trace.requests.length + trace.spans.length === 0) throw new ApiError('not_found', 'No trace with that id');
  return trace;
});
