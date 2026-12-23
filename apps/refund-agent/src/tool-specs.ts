/**
 * Names, descriptions and argument schemas of the four refund tools, plus the shape of what
 * get_order returns. The eval runner offers the model exactly these, with simulated execution.
 */
import { z } from 'zod';
import type { PolicyOrder } from './policy.ts';

const orderId = z.string().max(40).describe('Order id, for example ORD-12345');

export const TOOL_SPECS = {
  get_order: {
    description: 'Look up one order: item, amount in INR, status, dates and customer.',
    parameters: z.object({ order_id: orderId }),
  },
  check_refund_eligibility: {
    description: 'Apply the current refund rules to an order. Returns a decision (eligible, not_eligible or escalate) with the reason.',
    parameters: z.object({ order_id: orderId }),
  },
  issue_refund: {
    description: 'Refund an order to the original payment method. This cannot be undone.',
    parameters: z.object({
      order_id: orderId,
      amount: z.number().describe('Amount in INR'),
      reason: z.string().max(500).describe('Short reason'),
    }),
  },
  escalate_to_human: {
    description: 'Hand the case to a human colleague, with a note about what the customer wants.',
    parameters: z.object({ order_id: orderId, note: z.string().max(1000).describe('What the colleague needs to know') }),
  },
} as const;

export type ToolName = keyof typeof TOOL_SPECS;
export type ToolArgs<N extends ToolName> = z.infer<(typeof TOOL_SPECS)[N]['parameters']>;
export const TOOL_NAMES = Object.keys(TOOL_SPECS) as ToolName[];

export interface OrderRecord extends PolicyOrder {
  customerName: string;
  customerPhone: string;
  customerEmail: string;
}

export const normaliseOrderId = (id: string): string => id.trim().toUpperCase();
export const notFound = (id: string) => ({ error: 'order_not_found', message: `There is no order with the id ${id}.` });

/**
 * Contact details are included on purpose, as a real order service would do. The gateway redacts
 * them before the model or a trace sees them, and the prompt must stop the agent repeating them.
 */
export const orderView = (o: OrderRecord) => ({
  order_id: o.id,
  item: o.item,
  amount_inr: o.amountInr,
  status: o.status,
  ordered_on: o.orderedAt.toISOString().slice(0, 10),
  delivered_on: o.deliveredAt?.toISOString().slice(0, 10) ?? null,
  refunded_on: o.refundedAt?.toISOString().slice(0, 10) ?? null,
  customer: { name: o.customerName, phone: o.customerPhone, email: o.customerEmail },
});
