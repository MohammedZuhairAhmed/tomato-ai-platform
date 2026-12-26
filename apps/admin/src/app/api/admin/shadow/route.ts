import { startShadowTest } from '@tomato/db';
import { readBody, requireRole, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { startShadowBody } from '@/lib/schemas.ts';
import { listShadowTests } from '@/lib/shadow.ts';

export const GET = route(async () => ({ tests: await listShadowTests() }));

export const POST = route(async ({ req, actor }) => {
  requireRole(actor, ['admin'], 'start shadow tests');
  const b = await readBody(req, startShadowBody);
  const { id } = await startShadowTest(db(), { teamId: b.team_id, modelId: b.model, percent: b.percent, dailyLimitInr: b.daily_limit_inr, endsAt: new Date(Date.now() + b.hours * 3600_000) }, actor);
  return { id };
}, 201);
