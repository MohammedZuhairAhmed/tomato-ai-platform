/**
 * The refund tools for evals. They use the agent's own rules and result shapes, over a fresh copy of
 * the seeded orders in memory, so an eval never writes a refund and never depends on what somebody
 * did in the live demo.
 */
import { buildOrders } from '@tomato/db/seed';
import { checkEligibility, type RefundPolicy, refundRefusal } from '@tomato/refund-agent/policy';
import { normaliseOrderId, notFound, type OrderRecord, orderView, TOOL_SPECS, type ToolName } from '@tomato/refund-agent/tool-specs';
import { z } from 'zod';

export interface ToolCallRecord {
  name: string;
  args: unknown;
  result: Record<string, unknown>;
}

/** The tool list of a request, in the OpenAI format. */
export const toolDefinitions = Object.entries(TOOL_SPECS).map(([name, spec]) => {
  const { $schema, ...parameters } = z.toJSONSchema(spec.parameters);
  return { type: 'function', function: { name, description: spec.description, parameters } };
});

/** One per case, because a refund changes the order for the rest of that conversation. */
export class SimulatedTools {
  readonly calls: ToolCallRecord[] = [];
  private readonly orders: Map<string, OrderRecord>;
  private readonly policy: RefundPolicy;
  private readonly now: Date;

  constructor(policy: RefundPolicy, now: Date) {
    this.policy = policy;
    this.now = now;
    this.orders = new Map(buildOrders(now).map((o) => [o.id, { ...o, deliveredAt: o.deliveredAt ?? null, refundedAt: o.refundedAt ?? null }]));
  }

  /** Mistakes of the model (unknown tool, bad arguments) are answered, as a real app would do. */
  run(name: string, rawArgs: string): Record<string, unknown> {
    const { args, result } = this.execute(name, rawArgs);
    this.calls.push({ name, args, result });
    return result;
  }

  private execute(name: string, rawArgs: string): { args: unknown; result: Record<string, unknown> } {
    if (!Object.hasOwn(TOOL_SPECS, name)) return { args: rawArgs, result: { error: 'unknown_tool' } };
    let json: unknown;
    try {
      json = JSON.parse(rawArgs);
    } catch {
      return { args: rawArgs, result: { error: 'invalid_arguments', message: 'The arguments are not valid JSON.' } };
    }
    const parsed = TOOL_SPECS[name as ToolName].parameters.safeParse(json);
    if (!parsed.success) return { args: json, result: { error: 'invalid_arguments', message: z.prettifyError(parsed.error) } };
    const args = parsed.data as { order_id: string; amount?: number };
    const id = normaliseOrderId(args.order_id);
    const order = this.orders.get(id);
    return { args, result: order ? this.apply(name as ToolName, order, args.amount ?? 0) : notFound(id) };
  }

  private apply(name: ToolName, order: OrderRecord, amount: number): Record<string, unknown> {
    switch (name) {
      case 'get_order':
        return orderView(order);
      case 'check_refund_eligibility':
        return { order_id: order.id, ...checkEligibility(order, this.policy, this.now) };
      case 'issue_refund': {
        const refusal = refundRefusal(order, amount, this.policy, this.now);
        if (refusal) return { status: 'refused', order_id: order.id, message: refusal };
        order.refundedAt = this.now;
        return { status: 'refunded', refund_id: 'refund_simulated', order_id: order.id, amount_inr: amount };
      }
      case 'escalate_to_human':
        return { status: 'escalated', case_id: 'case_simulated', order_id: order.id };
    }
  }
}
