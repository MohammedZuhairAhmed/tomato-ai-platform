import { recordModelCheck } from '@tomato/db';
import { requireRole, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { checkModel } from '@/lib/providers.ts';

/** A few tiny real calls through a gateway. The result decides whether the model can be switched on. */
export const POST = route<{ id: string; modelId: string }>(async ({ params, actor }) => {
  requireRole(actor, ['admin'], 'check models');
  const check = await checkModel(params.id, params.modelId);
  await recordModelCheck(db(), params.id, params.modelId, check, actor);
  return { check };
});
