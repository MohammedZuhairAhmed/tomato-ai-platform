import { setBudget } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { budgetBody } from '@/lib/schemas.ts';

export const PUT = route<{ id: string }>(async ({ req, params, actor }) => {
  const b = await readBody(req, budgetBody);
  await setBudget(db(), params.id, { period: b.period, limitInr: b.limit_inr, limitTokens: b.limit_tokens, evalInr: b.eval_inr }, actor, b.reason);
});
