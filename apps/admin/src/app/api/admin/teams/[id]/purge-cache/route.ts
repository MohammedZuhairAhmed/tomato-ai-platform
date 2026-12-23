import { purgeTeamCache } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { reasonBody } from '@/lib/schemas.ts';

export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  const { reason } = await readBody(req, reasonBody);
  return { team: await purgeTeamCache(db(), params.id, actor, reason) };
});
