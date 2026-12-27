import { addListedProvider, createProvider } from '@tomato/db';
import { ApiError, customProviders } from '@tomato/shared';
import { readBody, requireRole, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { checkName, keyStorageReady, listProviders, providerChoices } from '@/lib/providers.ts';
import { createProviderBody } from '@/lib/schemas.ts';

export const GET = route(async () => ({ providers: await listProviders(), list: await providerChoices(), key_storage: keyStorageReady() }));

export const POST = route(async ({ req, actor }) => {
  requireRole(actor, ['admin'], 'add providers');
  const { id, name, base_url: baseUrl, settings } = await readBody(req, createProviderBody);
  if (name === undefined && baseUrl === undefined && settings === undefined) return { provider: await addListedProvider(db(), id, actor) };
  if (!customProviders()) throw new ApiError('invalid_request', 'An address cannot be typed in. Send only the id of a provider on the list', { param: 'base_url' });
  if (name === undefined || baseUrl === undefined) throw new ApiError('invalid_request', 'A provider of your own needs a name and an address', { param: baseUrl === undefined ? 'base_url' : 'name' });
  await checkName(baseUrl);
  return { provider: await createProvider(db(), { id, name, baseUrl, settings: settings ?? {} }, actor) };
}, 201);
