import { readBody, route } from '@/lib/api.ts';
import { estimateShadowBody } from '@/lib/schemas.ts';
import { estimateInr } from '@/lib/shadow.ts';

export const POST = route(async ({ req }) => {
  const { team_id, model, percent } = await readBody(req, estimateShadowBody);
  return { estimate: await estimateInr(team_id, model, percent) };
});
