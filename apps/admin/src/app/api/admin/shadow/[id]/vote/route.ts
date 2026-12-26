import { readBody, requireRole, route } from '@/lib/api.ts';
import { voteShadowBody } from '@/lib/schemas.ts';
import { vote } from '@/lib/shadow.ts';

/** Answers with the names of both models. */
export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  requireRole(actor, ['editor', 'admin'], 'compare answers');
  const { trace_id, choice } = await readBody(req, voteShadowBody);
  return { names: await vote(params.id, trace_id, choice, actor) };
});
