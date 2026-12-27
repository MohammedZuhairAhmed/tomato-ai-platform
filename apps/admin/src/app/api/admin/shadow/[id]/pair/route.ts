import { requireRole, route } from '@/lib/api.ts';
import { nextPair } from '@/lib/shadow.ts';

/** Two answers without their names. */
export const GET = route<{ id: string }>(async ({ params, actor }) => {
  requireRole(actor, ['editor', 'admin'], 'compare answers');
  return { pair: await nextPair(params.id, actor) };
});
