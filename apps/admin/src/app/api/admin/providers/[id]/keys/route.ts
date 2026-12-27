import { orderProviderKeys } from '@tomato/db';
import { readBody, requireRole, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { addKey } from '@/lib/providers.ts';
import { addProviderKeyBody, orderKeysBody } from '@/lib/schemas.ts';

type P = { id: string };

/** Answers with the label. The key itself is never shown again, not even its last characters. */
export const POST = route<P>(async ({ req, params, actor }) => {
  requireRole(actor, ['admin'], 'add provider keys');
  return addKey(params.id, await readBody(req, addProviderKeyBody), actor);
}, 201);

/** The whole new order. */
export const PUT = route<P>(async ({ req, params, actor }) => {
  const { ids, expected_revision } = await readBody(req, orderKeysBody);
  return { revision: (await orderProviderKeys(db(), params.id, ids, expected_revision, actor)).revision };
});
