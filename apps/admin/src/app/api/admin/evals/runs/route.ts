import { readBody, requireRole, route } from '@/lib/api.ts';
import { listRuns, startRun } from '@/lib/data.ts';
import { refreshKnown } from '@/lib/providers.ts';
import { startRunBody } from '@/lib/schemas.ts';

export const GET = route(async () => ({ runs: await listRuns() }));

export const POST = route(async ({ req, actor }) => {
  requireRole(actor, ['editor', 'admin'], 'run evals');
  await refreshKnown();
  return { run_id: await startRun(await readBody(req, startRunBody), actor) };
}, 201);
