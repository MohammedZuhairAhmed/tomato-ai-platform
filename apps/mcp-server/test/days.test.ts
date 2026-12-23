import { expect, it } from 'vitest';
import { dayRange } from '../src/days.ts';

// 23 Dec 2026, 20:00 UTC is already 24 Dec, 01:30 in India.
const now = Date.parse('2026-12-23T20:00:00Z');
it('days are Indian calendar days', () => {
  expect(dayRange('today', now)).toEqual({ day: '2026-12-24', from: new Date('2026-12-23T18:30:00Z'), to: new Date('2026-12-24T18:30:00Z') });
  expect(dayRange('yesterday', now).day).toBe('2026-12-23');
  expect(dayRange('2026-02-28', now).to).toEqual(new Date('2026-02-28T18:30:00Z'));
});
it.each(['2026-02-30', 'last week', ''])('refuses %j', (d) => expect(() => dayRange(d, now)).toThrow(/not a day/));
