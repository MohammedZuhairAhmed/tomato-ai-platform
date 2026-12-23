import { createKey } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { createKeyBody } from '@/lib/schemas.ts';

/** The only response that ever contains this raw key. */
export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  const { key, apiKey } = await createKey(db(), params.id, await readBody(req, createKeyBody), actor);
  return { key_id: key.key_id, prefix: key.key_prefix, api_key: apiKey };
}, 201);
