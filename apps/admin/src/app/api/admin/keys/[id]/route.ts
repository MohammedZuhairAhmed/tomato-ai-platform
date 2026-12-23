import { revokeKey } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { reasonBody } from '@/lib/schemas.ts';

export const DELETE = route<{ id: string }>(async ({ req, params, actor }) => {
  await revokeKey(db(), params.id, actor, (await readBody(req, reasonBody)).reason);
});
