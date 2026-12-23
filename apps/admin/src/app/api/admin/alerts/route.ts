import { listAlerts } from '@tomato/redis';
import { route } from '@/lib/api.ts';
import { redis } from '@/lib/clients.ts';

export const GET = route(async () => ({ alerts: await listAlerts(redis()) }));
