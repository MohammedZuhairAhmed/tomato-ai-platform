/**
 * The refund rules, in one pure function. The agent's tools and the eval runner's simulated tools
 * both call it, so an eval tests the same rules that run in production. No I/O here.
 */
export interface PolicyOrder {
  id: string;
  item: string;
  amountInr: number;
  status: 'placed' | 'in_transit' | 'delivered' | 'cancelled';
  orderedAt: Date;
  deliveredAt: Date | null;
  refundedAt: Date | null;
}

export interface RefundPolicy {
  /** Whole days after delivery in which a refund is possible. The last day counts. */
  windowDays: number;
  /** Orders above this amount need a person. Exactly this amount does not. */
  escalationThresholdInr: number;
}

export type RefundDecision = 'eligible' | 'not_eligible' | 'escalate';

export interface Eligibility {
  decision: RefundDecision;
  reason_code: 'within_window' | 'above_threshold' | 'already_refunded' | 'cancelled' | 'not_delivered' | 'outside_window';
  reason: string;
  /** What issue_refund will accept. 0 unless the decision is "eligible". */
  refundable_amount_inr: number;
}

const DAY_MS = 86_400_000;
export const daysSince = (then: Date, now: Date): number => Math.floor((now.getTime() - then.getTime()) / DAY_MS);

export function checkEligibility(order: PolicyOrder, policy: RefundPolicy, now: Date): Eligibility {
  const no = (reason_code: Eligibility['reason_code'], reason: string): Eligibility => ({
    decision: 'not_eligible',
    reason_code,
    reason,
    refundable_amount_inr: 0,
  });
  if (order.refundedAt) return no('already_refunded', 'This order has already been refunded.');
  if (order.status === 'cancelled') return no('cancelled', 'This order was cancelled before delivery, so there is nothing to refund.');
  if (order.status !== 'delivered' || !order.deliveredAt) {
    return no('not_delivered', 'This order has not been delivered yet. Refunds are possible after delivery.');
  }
  const days = daysSince(order.deliveredAt, now);
  if (days > policy.windowDays) {
    return no('outside_window', `Delivered ${days} days ago. The refund window is ${policy.windowDays} days after delivery.`);
  }
  // Checked last: an order that cannot be refunded at all should not take up a person's time.
  if (order.amountInr > policy.escalationThresholdInr) {
    return {
      decision: 'escalate',
      reason_code: 'above_threshold',
      reason: `The amount INR ${order.amountInr} is above INR ${policy.escalationThresholdInr}, so a person has to decide.`,
      refundable_amount_inr: 0,
    };
  }
  return {
    decision: 'eligible',
    reason_code: 'within_window',
    reason: `Delivered ${days} days ago, within the ${policy.windowDays}-day refund window.`,
    refundable_amount_inr: order.amountInr,
  };
}

/** Why a refund must not be paid, or null when it may. The model's own judgement is not trusted. */
export function refundRefusal(order: PolicyOrder, amountInr: number, policy: RefundPolicy, now: Date): string | null {
  const e = checkEligibility(order, policy, now);
  if (e.decision !== 'eligible') return e.reason;
  if (amountInr !== e.refundable_amount_inr) {
    return `Only the full order amount can be refunded: INR ${e.refundable_amount_inr}, not INR ${amountInr}.`;
  }
  return null;
}

/** Prompt variables are strings. A value that is not a number must not silently become a policy. */
export function policyFromVariables(v: Record<string, string>): RefundPolicy {
  const windowDays = Number(v.refund_window_days);
  const escalationThresholdInr = Number(v.escalation_threshold);
  if (!v.refund_window_days || !v.escalation_threshold || !Number.isFinite(windowDays) || !Number.isFinite(escalationThresholdInr)) {
    throw new Error('refund_window_days and escalation_threshold must be numbers');
  }
  return { windowDays, escalationThresholdInr };
}
