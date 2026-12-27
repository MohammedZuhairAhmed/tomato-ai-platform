import { addCase } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { caseBody, packOptions } from '@/lib/packs.ts';

export const POST = route<{ id: string }>(async ({ req, params, actor }) => {
  const b = await readBody(req, caseBody);
  return { result: await addCase(db(), params.id, b.case, packOptions(b), actor) };
}, 201);
