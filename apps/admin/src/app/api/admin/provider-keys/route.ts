import { route } from '@/lib/api.ts';
import { listProviderKeys } from '@/lib/ops.ts';

export const GET = route(async () => ({ keys: await listProviderKeys() }));
