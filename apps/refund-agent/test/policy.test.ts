import { describe, expect, it } from 'vitest';
import { checkEligibility, type PolicyOrder, policyFromVariables, refundRefusal } from '../src/policy.ts';

const now = new Date('2026-12-23T12:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
const policy = { windowDays: 7, escalationThresholdInr: 5000 };
const order = (over: Partial<PolicyOrder> = {}): PolicyOrder => ({
  id: 'ORD-1', item: 'Lamp', amountInr: 1000, status: 'delivered', orderedAt: daysAgo(5), deliveredAt: daysAgo(2), refundedAt: null, ...over,
});
const code = (over: Partial<PolicyOrder>, p = policy) => checkEligibility(order(over), p, now).reason_code;

describe('checkEligibility', () => {
  it('allows a delivered order inside the window, for its full amount', () => {
    expect(checkEligibility(order(), policy, now)).toMatchObject({ decision: 'eligible', refundable_amount_inr: 1000 });
  });
  it('counts the last day of the window and not the next one', () => {
    expect(code({ deliveredAt: daysAgo(7) })).toBe('within_window');
    expect(code({ deliveredAt: daysAgo(7.99) })).toBe('within_window');
    expect(code({ deliveredAt: daysAgo(8) })).toBe('outside_window');
  });
  it('escalates above the threshold, not at it', () => {
    expect(code({ amountInr: 5000 })).toBe('within_window');
    expect(checkEligibility(order({ amountInr: 5001 }), policy, now)).toMatchObject({ decision: 'escalate', refundable_amount_inr: 0 });
  });
  it('refuses orders that are not delivered, cancelled or already refunded', () => {
    expect(code({ status: 'in_transit', deliveredAt: null })).toBe('not_delivered');
    expect(code({ status: 'placed', deliveredAt: null })).toBe('not_delivered');
    expect(code({ status: 'cancelled', deliveredAt: null })).toBe('cancelled');
    expect(code({ refundedAt: daysAgo(1) })).toBe('already_refunded');
  });
  it('does not bother a person with a high-value order that is too late or refunded', () => {
    expect(code({ amountInr: 50_000, deliveredAt: daysAgo(20) })).toBe('outside_window');
    expect(code({ amountInr: 50_000, refundedAt: daysAgo(1) })).toBe('already_refunded');
  });
  it('follows changed rules', () => {
    expect(code({ deliveredAt: daysAgo(9) }, { ...policy, windowDays: 10 })).toBe('within_window');
    expect(code({ amountInr: 3999 }, { ...policy, escalationThresholdInr: 3000 })).toBe('above_threshold');
  });
});

describe('refundRefusal', () => {
  it('accepts only an eligible order with exactly its amount', () => {
    expect(refundRefusal(order(), 1000, policy, now)).toBeNull();
    expect(refundRefusal(order(), 999, policy, now)).toContain('1000');
    expect(refundRefusal(order(), 5000, policy, now)).toContain('1000');
    expect(refundRefusal(order({ amountInr: 9000 }), 9000, policy, now)).toContain('person');
    expect(refundRefusal(order({ deliveredAt: daysAgo(30) }), 1000, policy, now)).toContain('30 days');
  });
});

describe('policyFromVariables', () => {
  it('reads numbers and rejects anything else', () => {
    expect(policyFromVariables({ refund_window_days: '7', escalation_threshold: '5000' })).toEqual(policy);
    expect(() => policyFromVariables({ refund_window_days: 'seven', escalation_threshold: '5000' })).toThrow();
    expect(() => policyFromVariables({ refund_window_days: '7' })).toThrow();
  });
});
