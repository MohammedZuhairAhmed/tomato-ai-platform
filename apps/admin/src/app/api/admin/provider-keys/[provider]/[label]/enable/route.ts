import { route } from '@/lib/api.ts';
import { enableProviderKey } from '@/lib/ops.ts';

export const POST = route<{ provider: string; label: string }>(({ params, actor }) =>
  enableProviderKey(params.provider, params.label, actor),
);
