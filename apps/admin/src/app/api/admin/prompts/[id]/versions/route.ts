import { addPromptVersion } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { addVersionBody } from '@/lib/schemas.ts';

export const POST = route<{ id: string }>(
  async ({ req, params, actor }) => ({ version: await addPromptVersion(db(), params.id, await readBody(req, addVersionBody), actor) }),
  201,
);
