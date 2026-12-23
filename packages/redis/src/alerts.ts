import type { Redis } from 'ioredis';
import { keys } from './keys.ts';

export interface Alert {
  id: string;
  severity: 'warning' | 'critical';
  message: string;
  first_at: string;
  last_at: string;
  count: number;
}

/** Raises or refreshes an alert. The same id updates in place, so a broken key is one alert, not 10,000. */
export async function raiseAlert(redis: Redis, a: Pick<Alert, 'id' | 'severity' | 'message'>): Promise<void> {
  const now = new Date().toISOString();
  const old = await redis.hget(keys.alerts, a.id);
  const prev = old ? (JSON.parse(old) as Alert) : null;
  const next: Alert = { ...a, first_at: prev?.first_at ?? now, last_at: now, count: (prev?.count ?? 0) + 1 };
  await redis.hset(keys.alerts, a.id, JSON.stringify(next));
}

export async function listAlerts(redis: Redis): Promise<Alert[]> {
  const all = await redis.hgetall(keys.alerts);
  return Object.values(all)
    .map((v) => JSON.parse(v) as Alert)
    .sort((x, y) => y.last_at.localeCompare(x.last_at));
}

export const clearAlert = (redis: Redis, id: string): Promise<number> => redis.hdel(keys.alerts, id);
