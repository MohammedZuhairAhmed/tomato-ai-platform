import { createProvider } from '@tomato/db';
import { readBody, requireRole, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { checkName, keyStorageReady, listProviders } from '@/lib/providers.ts';
import { createProviderBody } from '@/lib/schemas.ts';

export const GET = route(async () => ({ providers: await listProviders(), key_storage: keyStorageReady() }));

export const POST = route(async ({ req, actor }) => {
  requireRole(actor, ['admin'], 'add providers');
  const { base_url: baseUrl, ...b } = await readBody(req, createProviderBody);
  await checkName(baseUrl);
  return { provider: await createProvider(db(), { ...b, baseUrl }, actor) };
}, 201);
