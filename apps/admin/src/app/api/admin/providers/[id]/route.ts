import { deleteProvider, updateProvider } from '@tomato/db';
import { ApiError } from '@tomato/shared';
import { readBody, requireRole, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { checkName, getProvider } from '@/lib/providers.ts';
import { patchProviderBody } from '@/lib/schemas.ts';

type P = { id: string };

export const GET = route<P>(async ({ params }) => {
  const provider = await getProvider(params.id);
  if (!provider) throw new ApiError('not_found', `No provider with id ${params.id}`);
  return { provider };
});

export const PATCH = route<P>(async ({ req, params, actor }) => {
  requireRole(actor, ['admin'], 'change providers');
  const { expected_revision, base_url: baseUrl, ...b } = await readBody(req, patchProviderBody);
  if (baseUrl !== undefined) await checkName(baseUrl);
  const sent = Object.fromEntries(Object.entries({ ...b, baseUrl }).filter(([, v]) => v !== undefined));
  if (Object.keys(sent).length === 0) throw new ApiError('invalid_request', 'Nothing to change');
  return { provider: await updateProvider(db(), params.id, sent, expected_revision, actor) };
});

export const DELETE = route<P>(async ({ params, actor }) => {
  await deleteProvider(db(), params.id, actor);
});
