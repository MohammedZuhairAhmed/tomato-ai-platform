import { route } from '@/lib/api.ts';
import { listAudit } from '@/lib/data.ts';

/** Newest first. Pass the last id as `before` to get the next page. */
export const GET = route(async ({ req }) => {
  const q = new URL(req.url).searchParams;
  return { entries: await listAudit({ before: Number(q.get('before')) || undefined, target: q.get('target') ?? undefined }) };
});
