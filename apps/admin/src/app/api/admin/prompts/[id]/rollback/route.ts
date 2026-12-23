import { rollbackPrompt } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { rollbackBody } from '@/lib/schemas.ts';

export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  const b = await readBody(req, rollbackBody);
  return { prompt: await rollbackPrompt(db(), params.id, { expectedRevision: b.expected_revision, reason: b.reason }, actor) };
});
