import { route } from '@/lib/api.ts';
import { exportPack } from '@/lib/packs.ts';

/** Only the file, for the "Export" link. */
export const GET = route<{ id: string }>(({ params }) => exportPack(params.id));
