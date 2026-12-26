import { deleteModel, updateModel } from '@tomato/db';
import { ApiError } from '@tomato/shared';
import { readBody, requireRole, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { toModelInput } from '@/lib/providers.ts';
import { patchModelBody } from '@/lib/schemas.ts';

type P = { id: string; modelId: string };

export const PATCH = route<P>(async ({ req, params, actor }) => {
  requireRole(actor, ['admin'], 'change models');
  const { expected_revision, enabled, ...b } = await readBody(req, patchModelBody);
  const patch = { ...toModelInput(b), ...(enabled === undefined ? {} : { enabled }) };
  if (Object.keys(patch).length === 0) throw new ApiError('invalid_request', 'Nothing to change');
  return { provider: await updateModel(db(), params.id, params.modelId, patch, expected_revision, actor) };
});

export const DELETE = route<P>(async ({ params, actor }) => {
  await deleteModel(db(), params.id, params.modelId, actor);
});
