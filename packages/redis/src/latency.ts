import type { Redis } from 'ioredis';
import { keys } from './keys.ts';

export type LatencyMode = 'stream' | 'full';
/** Streams and full answers are measured apart: the time to the first byte says nothing about a full answer. */
export const latencyKey = (provider: string, model: string, mode: LatencyMode): string => keys.latency(provider, `${model}:${mode}`);

/** The median, or undefined without samples. Every reader uses this one, so gateways and the admin app agree. */
export function p50(samples: readonly string[]): number | undefined {
  const sorted = samples.map(Number).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Recent medians by model id. Models nobody has measured lately are missing. */
export async function readLatencies(redis: Redis, models: readonly { id: string; provider: string }[], mode: LatencyMode): Promise<Map<string, number>> {
  const rows = await Promise.all(models.map((m) => redis.lrange(latencyKey(m.provider, m.id, mode), 0, -1)));
  return new Map(models.flatMap((m, i) => {
    const ms = p50(rows[i] ?? []);
    return ms === undefined ? [] : [[m.id, ms] as const];
  }));
}
