import { importPack } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { importPackBody, packOptions, readPackFile } from '@/lib/packs.ts';

/** With `preview: true` it only says what would change. */
export const POST = route(async ({ req, actor }) => {
  const b = await readBody(req, importPackBody);
  return { result: await importPack(db(), readPackFile(b.pack), packOptions(b), actor) };
});
