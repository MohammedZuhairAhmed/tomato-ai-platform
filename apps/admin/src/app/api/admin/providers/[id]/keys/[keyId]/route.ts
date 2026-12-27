import { readBody, route } from '@/lib/api.ts';
import { removeKey, switchKey } from '@/lib/providers.ts';
import { switchKeyBody } from '@/lib/schemas.ts';

type P = { id: string; keyId: string };

export const PATCH = route<P>(async ({ req, params, actor }) => {
  await switchKey(params.id, params.keyId, (await readBody(req, switchKeyBody)).enabled, actor);
});

export const DELETE = route<P>(async ({ params, actor }) => {
  await removeKey(params.id, params.keyId, actor);
});
