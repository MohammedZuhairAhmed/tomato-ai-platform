import { revokePromptVersion } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { revokeBody } from '@/lib/schemas.ts';

export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  const b = await readBody(req, revokeBody);
  const input = { version: b.version, mode: b.mode, reason: b.reason, migrationNote: b.migration_note ?? null };
  return { prompt: await revokePromptVersion(db(), params.id, input, actor) };
});
