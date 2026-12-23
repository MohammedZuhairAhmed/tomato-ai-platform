import { promotePrompt } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { promoteBody } from '@/lib/schemas.ts';

export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  const b = await readBody(req, promoteBody);
  const prompt = await promotePrompt(
    db(),
    params.id,
    {
      version: b.version,
      expectedRevision: b.expected_revision,
      reason: b.reason,
      overrideGate: b.override_gate,
      ...(b.revoke_previous && { revokePrevious: { mode: b.revoke_previous.mode, migrationNote: b.revoke_previous.migration_note ?? null } }),
    },
    actor,
  );
  return { prompt };
});
