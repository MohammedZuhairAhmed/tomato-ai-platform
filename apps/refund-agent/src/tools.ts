/** The four refund tools over the demo tables in Postgres. */
import { type Db, type Executor, schema } from '@tomato/db';
import { newUlid } from '@tomato/shared';
import { eq } from '@tomato/db';
import { checkEligibility, type RefundPolicy, refundRefusal } from './policy.ts';
import { normaliseOrderId, notFound, type OrderRecord, orderView, type ToolArgs, type ToolName } from './tool-specs.ts';

const { demoEscalations, demoOrders, demoRefunds } = schema;

async function findOrder(db: Executor, id: string): Promise<OrderRecord | undefined> {
  const [row] = await db.select().from(demoOrders).where(eq(demoOrders.id, id));
  return row;
}

/**
 * Checks everything again here, whatever the model believes. The row lock makes two simultaneous
 * calls wait for each other, and the unique index on demo_refunds.order_id is the final guarantee.
 */
async function issueRefund(db: Db, policy: RefundPolicy, args: ToolArgs<'issue_refund'>, now: Date) {
  const id = normaliseOrderId(args.order_id);
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(demoOrders).where(eq(demoOrders.id, id)).for('update');
    if (!order) return notFound(id);
    const [earlier] = await tx.select().from(demoRefunds).where(eq(demoRefunds.orderId, id));
    if (earlier) {
      return { status: 'already_refunded', refund_id: earlier.id, order_id: id, amount_inr: earlier.amountInr, message: 'This order was refunded before. No second refund was made.' };
    }
    const refusal = refundRefusal(order, args.amount, policy, now);
    if (refusal) return { status: 'refused', order_id: id, message: refusal };
    const [refund] = await tx
      .insert(demoRefunds)
      .values({ id: `refund_${newUlid()}`, orderId: id, amountInr: args.amount, reason: args.reason })
      .returning();
    await tx.update(demoOrders).set({ refundedAt: now }).where(eq(demoOrders.id, id));
    return { status: 'refunded', refund_id: refund?.id, order_id: id, amount_inr: args.amount };
  });
}

type ToolImpls = { [N in ToolName]: (args: ToolArgs<N>) => Promise<object> };

export function createToolImpls(db: Db, policy: RefundPolicy, clock: () => Date = () => new Date()): ToolImpls {
  return {
    async get_order(args) {
      const id = normaliseOrderId(args.order_id);
      const order = await findOrder(db, id);
      return order ? orderView(order) : notFound(id);
    },
    async check_refund_eligibility(args) {
      const id = normaliseOrderId(args.order_id);
      const order = await findOrder(db, id);
      return order ? { order_id: id, ...checkEligibility(order, policy, clock()) } : notFound(id);
    },
    issue_refund: (args) => issueRefund(db, policy, args, clock()),
    async escalate_to_human(args) {
      const id = normaliseOrderId(args.order_id);
      if (!(await findOrder(db, id))) return notFound(id);
      const caseId = `case_${newUlid()}`;
      await db.insert(demoEscalations).values({ id: caseId, orderId: id, note: args.note });
      return { status: 'escalated', case_id: caseId, order_id: id };
    },
  };
}
