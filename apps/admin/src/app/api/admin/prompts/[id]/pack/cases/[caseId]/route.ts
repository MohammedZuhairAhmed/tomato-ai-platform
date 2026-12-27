import { editCase, retireCase } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { caseBody, packOptions, retireBody } from '@/lib/packs.ts';

type Params = { id: string; caseId: string };

export const PUT = route<Params>(async ({ req, params, actor }) => {
  const b = await readBody(req, caseBody);
  return { result: await editCase(db(), params.id, params.caseId, b.case, packOptions(b), actor) };
});

export const DELETE = route<Params>(async ({ req, params, actor }) => {
  const b = await readBody(req, retireBody);
  return { result: await retireCase(db(), params.id, params.caseId, packOptions(b), actor) };
});
