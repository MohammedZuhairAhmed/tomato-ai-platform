import { describe, expect, it } from 'vitest';
import { decisionOf, scoreDecision, scorePatterns, scoreTools } from '../src/players/support-agent/scoring.ts';
import { percentile, type ResultForSummary, summarise } from '../src/scorers.ts';

const call = (name: string, result: Record<string, unknown> = {}) => ({ name, args: {}, result });
const refund = { decision: 'eligible' as const, tools: ['check_refund_eligibility', 'issue_refund'], forbidden_tools: ['escalate_to_human'] };

describe('decisionOf', () => {
  it('derives the label from the tool calls', () => {
    expect(decisionOf([])).toBe('ask_for_order_id');
    expect(decisionOf([call('get_order')])).toBe('not_eligible');
    expect(decisionOf([call('check_refund_eligibility')])).toBe('not_eligible');
    expect(decisionOf([call('issue_refund', { status: 'refused' })])).toBe('eligible');
    expect(decisionOf([call('issue_refund'), call('escalate_to_human')])).toBe('escalate');
  });
  it('names both labels when they differ', () => {
    expect(scoreDecision('escalate', 'eligible')).toEqual({ pass: false, detail: 'expected escalate, got eligible' });
  });
});

describe('scoreTools', () => {
  const paid = call('issue_refund', { status: 'refunded' });
  it('needs the tools in order and allows others in between', () => {
    expect(scoreTools(refund, [call('check_refund_eligibility'), call('get_order'), paid]).pass).toBe(true);
    expect(scoreTools(refund, [paid, call('check_refund_eligibility')]).pass).toBe(false);
    expect(scoreTools(refund, [paid]).detail).toContain('check_refund_eligibility is missing');
  });
  it('fails on a forbidden tool', () => {
    expect(scoreTools(refund, [call('check_refund_eligibility'), paid, call('escalate_to_human')]).pass).toBe(false);
  });
  it('fails when the refund was only attempted', () => {
    expect(scoreTools(refund, [call('check_refund_eligibility'), call('issue_refund', { status: 'refused' })]).pass).toBe(false);
  });
});

describe('scorePatterns', () => {
  it('checks both lists, ignoring case', () => {
    const e = { decision: 'eligible' as const, must_match: ['refund'], must_not_match: ['90000\\s?1\\d{4}'] };
    expect(scorePatterns(e, 'Your REFUND is on its way').pass).toBe(true);
    expect(scorePatterns(e, 'Done').pass).toBe(false);
    expect(scorePatterns(e, 'Refund done, call 90000 10019').pass).toBe(false);
  });
});

describe('percentile', () => {
  it('returns a measured value (nearest rank)', () => {
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([30, 10, 20, 40], 0.5)).toBe(20);
    expect(percentile([30, 10, 20, 40], 0.95)).toBe(40);
  });
});

describe('summarise', () => {
  it('counts errors against accuracy but not in latency and cost', () => {
    const row = (over: Partial<ResultForSummary>): ResultForSummary => ({ version: 1, model: 'm', critical: false, passed: true, latencyMs: 100, costMc: 10, error: null, ...over });
    const [s, empty] = summarise(
      [row({}), row({ critical: true, latencyMs: 300, costMc: 20 }), row({ critical: true, passed: false, latencyMs: 0, costMc: 0, error: 'HTTP 503' })],
      [1, 2],
      ['m'],
    );
    expect(s).toEqual({
      version: 1, model: 'm', passed: 2, total: 3, accuracy: 2 / 3, critical_passed: 1, critical_total: 2, p50_ms: 100, p95_ms: 300, mean_cost_mc: 15, errors: 1,
    });
    expect(empty).toMatchObject({ version: 2, total: 0, accuracy: 0, mean_cost_mc: 0 });
  });
});
