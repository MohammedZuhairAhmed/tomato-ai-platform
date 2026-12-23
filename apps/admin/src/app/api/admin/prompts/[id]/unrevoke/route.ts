import { unrevokePromptVersion } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { unrevokeBody } from '@/lib/schemas.ts';

export const POST = route<{ id: string }>(async ({ req, params, actor }) => ({
  prompt: await unrevokePromptVersion(db(), params.id, await readBody(req, unrevokeBody), actor),
}));
