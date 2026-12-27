import { describePrompt } from '@tomato/db';
import { ApiError } from '@tomato/shared';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { describePromptBody } from '@/lib/schemas.ts';
import { getPrompt } from '@/lib/data.ts';

export const GET = route<{ id: string }>(async ({ params }) => {
  const prompt = await getPrompt(params.id);
  if (!prompt) throw new ApiError('prompt_not_found', `No prompt with id ${params.id}`);
  return { prompt };
});

export const PATCH = route<{ id: string }>(async ({ req, params, actor }) => {
  await describePrompt(db(), params.id, (await readBody(req, describePromptBody)).description, actor);
});
