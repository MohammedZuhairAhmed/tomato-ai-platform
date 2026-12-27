import { requireRole, route } from '@/lib/api.ts';
import { continueRun } from '@/lib/data.ts';

export const POST = route<{ id: string }>(async ({ params, actor }) => {
  requireRole(actor, ['editor', 'admin'], 'run evals');
  await continueRun(params.id, actor);
});
