import { purgeAllCaches } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { reasonBody } from '@/lib/schemas.ts';

/** For incidents. One team alone has its own purge under /teams/<id>. */
export const POST = route(async ({ req, actor }) => {
  const { reason } = await readBody(req, reasonBody);
  const { cache_epoch } = await purgeAllCaches(db(), actor, reason ?? '');
  return { cache_epoch };
});
