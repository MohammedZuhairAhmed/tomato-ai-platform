import { ApiError, periodEnd, periodKey } from '@tomato/shared';

const DAY_MS = 86_400_000;

/** `today`, `yesterday` or `2026-12-23`, as an Indian calendar day. Budgets use the same days. */
export function dayRange(day: string, now = Date.now()): { day: string; from: Date; to: Date } {
  const key = day === 'today' ? periodKey('daily', now) : day === 'yesterday' ? periodKey('daily', now - DAY_MS) : day;
  // Midday UTC lies inside the Indian day of the same date.
  const noon = Date.parse(`${key}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || Number.isNaN(noon) || periodKey('daily', noon) !== key) {
    throw new ApiError('invalid_request', `"${day}" is not a day. Use today, yesterday or YYYY-MM-DD.`);
  }
  const to = periodEnd('daily', noon);
  return { day: key, from: new Date(to.getTime() - DAY_MS), to };
}
