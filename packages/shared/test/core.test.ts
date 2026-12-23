import { describe, expect, it } from 'vitest';
import {
  type ApiError, blendedUsd, defaultRateCard, extractVariables, formatInr, inrToMc, makeUsage, matchBlockedTopic, newTraceId, newUlid,
  parsePromptRef, parseTraceparent, periodEnd, periodKey, rate, renderTemplate, selectCard,
} from '../src/index.ts';

const card = defaultRateCard(90);

describe('rating', () => {
  it('charges input, cached input and output at their own prices', () => {
    // 1M input at $0.10, x 90 = Rs 9
    expect(rate(makeUsage(100_000, 0), 'gpt-6-luna', card)).toBe(inrToMc(0.9));
    // cached tokens are part of prompt_tokens and must not be charged twice
    expect(rate(makeUsage(100_000, 0, 100_000), 'gpt-6-luna', card)).toBe(inrToMc(0.09));
    expect(rate(makeUsage(0, 1_000), 'claude-sonnet-5-6', card)).toBe(inrToMc(0.9));
    expect(rate(makeUsage(1000, 0, 0, 1000), 'claude-sonnet-5-6', card)).toBe(inrToMc(0.225));
  });
  it('is within 1% of the exact price for many tiny requests', () => {
    const one = rate(makeUsage(20, 20), 'gpt-6-luna', card);
    const exact = ((20 * 0.1 + 20 * 0.5) / 1e6) * 90 * 1e6;
    expect(Math.abs(one - exact) / exact).toBeLessThan(0.01);
  });
  it('uses the long-prompt price for the whole request', () => {
    expect(rate(makeUsage(200_000, 0), 'claude-haiku-5-5', card)).toBe(inrToMc(200_000 / 1e6 * 0.5 * 90));
  });
  it('picks the version in force at the event time', () => {
    const next = { ...card, pricing_version: 'v2', effective_from: '2027-01-01T00:00:00Z' };
    expect(selectCard([next, card], Date.parse('2026-12-31T23:59:59Z')).pricing_version).toBe('2026-12-23');
    expect(selectCard([card, next], Date.parse('2027-01-01T00:00:00Z')).pricing_version).toBe('v2');
    expect(blendedUsd('gpt-6-luna', card)).toBeCloseTo(0.2);
  });
});

describe('periods follow the Indian calendar', () => {
  it('rolls at midnight IST', () => {
    expect(periodKey('daily', Date.parse('2026-12-31T18:29:59Z'))).toBe('2026-12-31');
    expect(periodKey('daily', Date.parse('2026-12-31T18:30:00Z'))).toBe('2027-01-01');
    expect(periodKey('monthly', Date.parse('2026-12-31T18:30:00Z'))).toBe('2027-01');
    expect(periodEnd('monthly', Date.parse('2026-12-10T00:00:00Z')).toISOString()).toBe('2026-12-31T18:30:00.000Z');
  });
});

describe('templates', () => {
  it('renders and reports missing and unknown variables', () => {
    expect(extractVariables('{{a}} {{ b }} {{a}}')).toEqual(['a', 'b']);
    expect(renderTemplate('Hi {{name}}, {{n}}', { name: '$& {{n}}', n: 2 })).toBe('Hi $& {{n}}, 2');
    try {
      renderTemplate('{{a}}', { b: 1 });
      expect.unreachable();
    } catch (e) {
      expect((e as ApiError).code).toBe('missing_prompt_variables');
      expect((e as ApiError).extra).toEqual({ missing: ['a'], unknown: ['b'] });
    }
  });
  it('parses pinned references', () => {
    expect(parsePromptRef('refund-resolution@3')).toEqual({ name: 'refund-resolution', version: 3 });
    expect(parsePromptRef('refund-resolution')).toEqual({ name: 'refund-resolution', version: null });
  });
});

describe('blocked topics', () => {
  it('matches words, plurals and close words, not fragments', () => {
    expect(matchBlockedTopic('Tell me about POLITICS!', ['politics'])).toBe('politics');
    expect(matchBlockedTopic('Who should I vote for in the elections?', ['politics'])).toBe('politics');
    expect(matchBlockedTopic('My weapons order', ['weapon'])).toBe('weapon');
    expect(matchBlockedTopic('Is the politically correct term fine', ['cat'])).toBeNull();
    expect(matchBlockedTopic('concatenate strings', ['cat'])).toBeNull();
    expect(matchBlockedTopic('चुनाव कब है', ['चुनाव'])).toBe('चुनाव');
    expect(matchBlockedTopic('anything', [''])).toBeNull();
  });
});

it('ids are time ordered and trace ids are valid W3C ids', () => {
  expect(newUlid(1000) < newUlid(2000)).toBe(true);
  expect(newUlid()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  const id = newTraceId();
  expect(parseTraceparent(`00-${id}-00f067aa0ba902b7-01`)).toEqual({ traceId: id, parentSpanId: '00f067aa0ba902b7' });
  expect(parseTraceparent('nonsense')).toBeNull();
  expect(formatInr(1300)).toBe('₹0.001300');
});
