import { deletePolicy, updatePolicy } from '@tomato/db';
import { ApiError } from '@tomato/shared';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { getPolicy } from '@/lib/policies.ts';
import { patchPolicyBody } from '@/lib/schemas.ts';

type P = { id: string };

export const GET = route<P>(async ({ params }) => {
  const policy = await getPolicy(params.id);
  if (!policy) throw new ApiError('not_found', `No policy with id ${params.id}`);
  return { policy };
});

export const PATCH = route<P>(async ({ req, params, actor }) => {
  const { expected_revision, ...patch } = await readBody(req, patchPolicyBody);
  // Only the fields that were sent, so the audit row lists what changed and nothing else.
  const sent = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  return { policy: await updatePolicy(db(), params.id, sent, expected_revision, actor) };
});

export const DELETE = route<P>(async ({ params, actor }) => {
  await deletePolicy(db(), params.id, actor);
});
