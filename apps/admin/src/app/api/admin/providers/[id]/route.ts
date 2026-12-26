import { ApiError } from '@tomato/shared';
import { route } from '@/lib/api.ts';
import { getProvider } from '@/lib/providers.ts';

type P = { id: string };

export const GET = route<P>(async ({ params }) => {
  const provider = await getProvider(params.id);
  if (!provider) throw new ApiError('not_found', `No provider with id ${params.id}`);
  return { provider };
});
