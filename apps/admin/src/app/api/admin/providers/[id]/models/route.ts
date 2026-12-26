import { addModel, type ModelInput } from '@tomato/db';
import { readBody, requireRole, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { toModelInput } from '@/lib/providers.ts';
import { createModelBody } from '@/lib/schemas.ts';

/** Saved as off. It can be switched on after a check has passed. */
export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  requireRole(actor, ['admin'], 'add models');
  const { id, ...b } = await readBody(req, createModelBody);
  return { provider: await addModel(db(), params.id, { id, ...(toModelInput(b) as ModelInput) }, actor) };
}, 201);
