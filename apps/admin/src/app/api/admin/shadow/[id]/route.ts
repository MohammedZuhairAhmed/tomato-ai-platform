import { endShadowTest } from '@tomato/db';
import { ApiError } from '@tomato/shared';
import { route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { getShadowTest, shadowReportOf } from '@/lib/shadow.ts';

type P = { id: string };

export const GET = route<P>(async ({ params }) => {
  const test = await getShadowTest(params.id);
  if (!test) throw new ApiError('not_found', `No shadow test with id ${params.id}`);
  return { test, report: await shadowReportOf(test) };
});

/** Ends it. The report stays. */
export const DELETE = route<P>(async ({ params, actor }) => {
  await endShadowTest(db(), params.id, actor);
});
