import { ApiError } from '@tomato/shared';
import { route } from '@/lib/api.ts';
import { getRun } from '@/lib/data.ts';

export const GET = route<{ id: string }>(async ({ params }) => {
  const run = await getRun(params.id);
  if (!run) throw new ApiError('not_found', `No eval run with id ${params.id}`);
  return { run };
});
