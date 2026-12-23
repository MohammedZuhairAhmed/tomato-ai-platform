import { route } from '@/lib/api.ts';
import { listDatasets } from '@/lib/data.ts';

export const GET = route(async () => ({ datasets: await listDatasets() }));
