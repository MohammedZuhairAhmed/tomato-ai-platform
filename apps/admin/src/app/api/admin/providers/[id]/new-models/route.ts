import { addListedModels } from '@tomato/db';
import { requireRole, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';

/** Adds the models that the list has and this provider does not, switched off. */
export const POST = route<{ id: string }>(async ({ params, actor }) => {
  requireRole(actor, ['admin'], 'add models');
  return { provider: await addListedModels(db(), params.id, actor) };
}, 201);
