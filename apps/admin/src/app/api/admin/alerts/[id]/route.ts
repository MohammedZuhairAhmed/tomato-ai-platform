import { route } from '@/lib/api.ts';
import { dismissAlert } from '@/lib/ops.ts';

export const DELETE = route<{ id: string }>(({ params, actor }) => dismissAlert(params.id, actor));
