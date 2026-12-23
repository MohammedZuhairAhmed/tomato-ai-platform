import { route } from '@/lib/api.ts';
import { health } from '@/lib/ops.ts';

/** Breakers, alerts, dead letters and gateway instances: the part of the dashboard that needs only Redis. */
export const GET = route(health);
