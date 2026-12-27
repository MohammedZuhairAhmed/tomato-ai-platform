import { deletePack, updatePackSettings } from '@tomato/db';
import { readBody, route } from '@/lib/api.ts';
import { db } from '@/lib/clients.ts';
import { reasonBody } from '@/lib/schemas.ts';
import { exportPack, getPack, packOptions, packSettingsBody } from '@/lib/packs.ts';

type Params = { id: string };

/** `pack` is the file a team can import again. `cases` has the ids that the other endpoints need. */
export const GET = route<Params>(async ({ params }) => {
  const pack = await exportPack(params.id);
  const view = await getPack(params.id);
  return { pack, revision: view?.revision, cases: view?.cases.map((c) => ({ id: c.id, name: c.name })) };
});

export const PATCH = route<Params>(async ({ req, params, actor }) => {
  const b = await readBody(req, packSettingsBody);
  const { reason: _r, made_up_data: _m, preview: _p, expected_revision: _e, ...rest } = b;
  const patch = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  return { result: await updatePackSettings(db(), params.id, patch, packOptions(b), actor) };
});

export const DELETE = route<Params>(async ({ req, params, actor }) => {
  await deletePack(db(), params.id, actor, (await readBody(req, reasonBody)).reason);
});
