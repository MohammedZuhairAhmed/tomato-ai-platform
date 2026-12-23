import { ApiError } from '@tomato/shared';
import { route } from '@/lib/api.ts';
import { getPrompt } from '@/lib/data.ts';

export const GET = route<{ id: string }>(async ({ params }) => {
  const prompt = await getPrompt(params.id);
  if (!prompt) throw new ApiError('prompt_not_found', `No prompt with id ${params.id}`);
  return { prompt };
});
