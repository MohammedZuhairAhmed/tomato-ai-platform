/** The dashboard's time ranges. "Yesterday" is a billing day, so it follows Asia/Kolkata like budgets do. */
import { periodEnd } from '@tomato/shared';

export const RANGES = {
  '15m': { label: '15 min', spanS: 900, bucketS: 30 },
  '1h': { label: '1 hour', spanS: 3600, bucketS: 120 },
  '24h': { label: '24 hours', spanS: 86_400, bucketS: 1800 },
  '7d': { label: '7 days', spanS: 7 * 86_400, bucketS: 10_800 },
  yesterday: { label: 'Yesterday (IST)', spanS: 86_400, bucketS: 1800 },
} as const;
export type RangeKey = keyof typeof RANGES;

export interface TimeRange {
  key: RangeKey;
  from: Date;
  to: Date;
  bucketS: number;
}

export function parseRange(value: string | null | undefined, now = Date.now(), fallback: RangeKey = '1h'): TimeRange {
  const key = value && Object.hasOwn(RANGES, value) ? (value as RangeKey) : fallback;
  const { spanS, bucketS } = RANGES[key];
  // The end of yesterday is the start of today: one day before the end of the current period.
  const to = key === 'yesterday' ? periodEnd('daily', now).getTime() - 86_400_000 : now;
  return { key, from: new Date(to - spanS * 1000), to: new Date(to), bucketS };
}

/** ClickHouse returns no row for an empty bucket. A chart needs one, or it draws a line across the gap. */
export function fillBuckets<T extends { t: number }>(points: T[], r: TimeRange, empty: Omit<T, 't'>): T[] {
  const step = r.bucketS * 1000;
  const byTime = new Map(points.map((p) => [p.t, p]));
  const out: T[] = [];
  for (let t = Math.floor(r.from.getTime() / step) * step; t < r.to.getTime(); t += step) {
    out.push(byTime.get(t) ?? ({ ...empty, t } as T));
  }
  return out;
}
