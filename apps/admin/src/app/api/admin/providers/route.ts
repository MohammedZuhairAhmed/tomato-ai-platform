import { route } from '@/lib/api.ts';
import { keyStorageReady, listProviders } from '@/lib/providers.ts';

export const GET = route(async () => ({ providers: await listProviders(), key_storage: keyStorageReady() }));
