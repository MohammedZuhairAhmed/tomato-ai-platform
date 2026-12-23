/** Budget periods follow the Indian calendar day and month (Asia/Kolkata, UTC+05:30, no DST). */
const IST_OFFSET_MS = 5.5 * 3600_000;

export type Period = 'daily' | 'monthly';
export const PERIODS: readonly Period[] = ['daily', 'monthly'];

/** `2026-12-23` for daily, `2026-12` for monthly. */
export function periodKey(period: Period, at: Date | number): string {
  const iso = new Date(Number(at) + IST_OFFSET_MS).toISOString();
  return period === 'daily' ? iso.slice(0, 10) : iso.slice(0, 7);
}

/** The instant the period containing `at` ends. */
export function periodEnd(period: Period, at: Date | number): Date {
  const d = new Date(Number(at) + IST_OFFSET_MS);
  const end =
    period === 'daily'
      ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
      : Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return new Date(end - IST_OFFSET_MS);
}

export const secondsUntil = (when: Date, now = Date.now()): number =>
  Math.max(1, Math.ceil((when.getTime() - now) / 1000));
