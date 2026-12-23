import { topUp } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { topUpBody } from '@/lib/schemas.ts';

export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  const b = await readBody(req, topUpBody);
  await topUp(db(), params.id, b.period, b.amount_inr, actor, b.reason);
});
