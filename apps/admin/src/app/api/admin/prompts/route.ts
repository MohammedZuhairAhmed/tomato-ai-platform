import { createPrompt } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { listPrompts } from '@/lib/data.ts';
import { createPromptBody } from '@/lib/schemas.ts';

export const GET = route(async () => ({ prompts: await listPrompts() }));

export const POST = route(async ({ req, actor }) => {
  const { make_live, team_id, ...b } = await readBody(req, createPromptBody);
  return { prompt: await createPrompt(db(), { ...b, makeLive: make_live, teamId: team_id ?? null }, actor) };
}, 201);
