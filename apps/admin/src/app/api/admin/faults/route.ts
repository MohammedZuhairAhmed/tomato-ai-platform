import { readBody, route } from '@/lib/api.ts';
import { clearFault, health, setFault } from '@/lib/ops.ts';
import { refreshKnown } from '@/lib/providers.ts';
import { clearFaultBody, faultBody } from '@/lib/schemas.ts';

export const GET = route(async () => ({
  faults: (await health()).providers.flatMap((p) => (p.fault ? [{ provider: p.provider, ...p.fault }] : [])),
}));

export const POST = route(async ({ req, actor }) => {
  await refreshKnown();
  const { provider, seconds } = await readBody(req, faultBody);
  return { provider, ...(await setFault(provider, seconds, actor)) };
});

export const DELETE = route(async ({ req, actor }) => {
  await refreshKnown();
  await clearFault((await readBody(req, clearFaultBody)).provider, actor);
});
