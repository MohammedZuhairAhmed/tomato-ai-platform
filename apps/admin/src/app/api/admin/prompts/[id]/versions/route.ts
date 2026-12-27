import { addPromptVersion } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { queueAutoRun } from '@/lib/packs.ts';
import { addVersionBody } from '@/lib/schemas.ts';

export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  const version = await addPromptVersion(db(), params.id, await readBody(req, addVersionBody), actor);
  const runId = await queueAutoRun(params.id, version);
  return { version, ...(runId && { run_id: runId }) };
}, 201);
