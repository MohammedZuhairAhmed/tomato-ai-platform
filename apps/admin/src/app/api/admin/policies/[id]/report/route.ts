import { ApiError } from '@tomato/shared';
import { route } from '@/lib/api.ts';
import { getPolicy } from '@/lib/policies.ts';
import { parseRange } from '@/lib/ranges.ts';
import { abReport } from '@/lib/ab-report.ts';

/** `?version=2&range=24h`. Without a version: the newest that had a test. */
export const GET = route<{ id: string }>(async ({ req, params }) => {
  const policy = await getPolicy(params.id);
  if (!policy) throw new ApiError('not_found', `No policy with id ${params.id}`);
  const q = new URL(req.url).searchParams;
  return { report: await abReport(policy, Number(q.get('version')) || null, parseRange(q.get('range'), Date.now(), '24h')) };
});
