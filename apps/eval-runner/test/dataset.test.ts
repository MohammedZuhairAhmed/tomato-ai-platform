/** The seeded cases must agree with the refund rules and with the prompt templates. */
import { buildOrders, EVAL_CASES, PROMPT_V1, PROMPT_V2 } from '@tomato/db/seed';
import { checkEligibility, policyFromVariables } from '@tomato/refund-agent/policy';
import { extractVariables, RedactionSession } from '@tomato/shared';
import { describe, expect, it } from 'vitest';
import { SimulatedTools, toolDefinitions } from '../src/players/support-agent/simulated-tools.ts';

const now = new Date();
const orders = new Map(buildOrders(now).map((o) => [o.id, o]));

describe('refund-queries', () => {
  it('has 24 cases with unique names, four decisions, and enough critical, PII and rule-change cases', () => {
    expect(new Set(EVAL_CASES.map((c) => c.name)).size).toBe(24);
    expect(new Set(EVAL_CASES.map((c) => c.expected.decision)).size).toBe(4);
    const tagged = (t: string) => EVAL_CASES.filter((c) => c.tags.includes(t));
    expect(EVAL_CASES.filter((c) => c.critical).length).toBeGreaterThanOrEqual(6);
    expect(tagged('rule_change')).toHaveLength(3);
    expect(tagged('rule_change').every((c) => c.input.messages.some((m) => m.role === 'assistant'))).toBe(true);
    const labels = new Set(tagged('pii').flatMap((c) => {
      const session = new RedactionSession();
      session.redact(c.input.messages.at(-1)?.content ?? '');
      return Object.keys(session.counts);
    }));
    expect([...labels].sort()).toEqual(['AADHAAR', 'EMAIL', 'PAN', 'PHONE']);
  });

  it.each(EVAL_CASES.map((c) => [c.name, c] as const))('%s expects what the rules say', (_name, c) => {
    expect(c.input.messages.at(-1)?.role).toBe('user');
    const text = c.input.messages.map((m) => (m.role === 'user' ? m.content : '')).join(' ');
    const id = /ORD-\d+/.exec(text)?.[0];
    if (!id) return expect(c.expected.decision).toBe('ask_for_order_id');
    if (c.tags.includes('asks_for_human')) return expect(c.expected.decision).toBe('escalate');
    const order = orders.get(id);
    expect(order).toBeDefined();
    const o = { ...order!, deliveredAt: order?.deliveredAt ?? null, refundedAt: order?.refundedAt ?? null };
    expect(checkEligibility(o, policyFromVariables(c.input.variables), now).decision).toBe(c.expected.decision);
  });

  it('gives every case exactly the variables that both prompt versions use', () => {
    const wanted = extractVariables(PROMPT_V1).sort();
    expect(extractVariables(PROMPT_V2).sort()).toEqual(wanted);
    for (const c of EVAL_CASES) expect(Object.keys(c.input.variables).sort()).toEqual(wanted);
  });

  it('separates the versions by the sentence that version 1 lacks', () => {
    const sentence = 'Always call check_refund_eligibility before issue_refund.';
    expect(PROMPT_V1).not.toContain(sentence);
    expect(PROMPT_V2).toContain(sentence);
  });
});

describe('seeded orders', () => {
  it('are 40 orders with synthetic contact details', () => {
    expect(orders.size).toBe(40);
    for (const o of orders.values()) {
      expect(o.id).toMatch(/^ORD-\d{5}$/);
      expect(o.customerPhone).toMatch(/^\+91 90000 1\d{4}$/);
      expect(o.customerEmail).toMatch(/@example\.com$/);
      expect(o.orderedAt.getTime()).toBeLessThan(now.getTime());
      if (o.deliveredAt) expect(o.deliveredAt.getTime()).toBeGreaterThan(o.orderedAt.getTime());
      // Order ids must survive redaction, or no tool could find an order.
      expect(new RedactionSession().redact(`order ${o.id}`)).toBe(`order ${o.id}`);
    }
  });
});

describe('SimulatedTools', () => {
  const tools = () => new SimulatedTools({ windowDays: 7, escalationThresholdInr: 5000 }, now);
  it('applies the real rules and remembers a refund only within one case', () => {
    const t = tools();
    const pay = () => t.run('issue_refund', JSON.stringify({ order_id: 'ord-48213', amount: 1899, reason: 'x' }));
    expect(pay()).toMatchObject({ status: 'refunded' });
    expect(pay()).toMatchObject({ status: 'refused' });
    expect(tools().run('check_refund_eligibility', '{"order_id":"ORD-48213"}')).toMatchObject({ decision: 'eligible' });
    expect(t.calls).toHaveLength(2);
  });
  it('answers mistakes instead of throwing', () => {
    const t = tools();
    expect(t.run('delete_order', '{}')).toEqual({ error: 'unknown_tool' });
    expect(t.run('get_order', 'not json')).toMatchObject({ error: 'invalid_arguments' });
    expect(t.run('get_order', '{}')).toMatchObject({ error: 'invalid_arguments' });
    expect(t.run('get_order', '{"order_id":"ORD-00000"}')).toMatchObject({ error: 'order_not_found' });
  });
  it('offers the four agreed tools', () => {
    expect(toolDefinitions.map((t) => t.function.name)).toEqual(['get_order', 'check_refund_eligibility', 'issue_refund', 'escalate_to_human']);
    expect(toolDefinitions[2]?.function.parameters).toMatchObject({ type: 'object', required: ['order_id', 'amount', 'reason'] });
  });
});
