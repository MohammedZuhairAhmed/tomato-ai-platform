import { endSplit } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { endSplitBody } from '@/lib/schemas.ts';

/** Ends an A/B test with one model for everyone. */
export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  const { model, expected_revision } = await readBody(req, endSplitBody);
  return { policy: await endSplit(db(), params.id, model, expected_revision, actor) };
});
