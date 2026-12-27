import { ApiError } from '@tomato/shared';
import { route } from '@/lib/api.ts';
import { getPrompt, listPrompts } from '@/lib/data.ts';
import { examplePack } from '@/lib/packs.ts';

/** A small file to start from, with the name and the variables of the prompt already in it. */
export const GET = route(async ({ req }) => {
  const id = new URL(req.url).searchParams.get('prompt') ?? '';
  const prompt = await getPrompt(id);
  if (!prompt) throw new ApiError('prompt_not_found', 'No prompt with that id');
  const team = (await listPrompts()).find((p) => p.id === id)?.team ?? null;
  return examplePack(prompt.name, team, prompt.versions[0]?.variables ?? []);
});
