import { switchOnChecked } from '@tomato/db';
import { readBody, requireRole, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { revisionBody } from '@/lib/schemas.ts';

/** Switches on every model that has passed its check. */
export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  requireRole(actor, ['admin'], 'change models');
  const { expected_revision } = await readBody(req, revisionBody);
  return { provider: await switchOnChecked(db(), params.id, expected_revision, actor) };
});
