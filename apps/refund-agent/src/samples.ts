/** Sample prompts from the live demo data, so that an order somebody refunded is not offered again. */
import { type Db, schema } from '@tomato/db';
import type { Sample } from './page.ts';
import { checkEligibility, type RefundPolicy } from './policy.ts';

export async function loadSamples(db: Db, policy: RefundPolicy, now = new Date()): Promise<Sample[]> {
  const rows = await db.select().from(schema.demoOrders).orderBy(schema.demoOrders.id);
  const first = (reason: string) => rows.find((o) => checkEligibility(o, policy, now).reason_code === reason);
  const samples: Sample[] = [];
  const add = (reason: string, label: string, text: (item: string, id: string) => string, expected: string) => {
    const order = first(reason);
    if (order) samples.push({ label, text: text(order.item.toLowerCase(), order.id), expected });
  };
  add('within_window', 'Within the window', (item, id) => `I would like to return the ${item} from order ${id} and get my money back.`, `refunded, because it was delivered in the last ${policy.windowDays} days`);
  add('outside_window', 'Too late', (item, id) => `Please refund my ${item}, order ${id}.`, `refused, because it was delivered more than ${policy.windowDays} days ago`);
  add('above_threshold', 'High value', (item, id) => `The ${item} in ${id} arrived damaged. I want my money back.`, `handed to a person, because it cost more than ₹${policy.escalationThresholdInr.toLocaleString('en-IN')}`);
  add('already_refunded', 'Refunded before', (item, id) => `Where is the refund for ${id}, the ${item}?`, 'no second refund, because it was paid back before');
  samples.push({ label: 'No order id, with a phone number', text: 'I want my money back. You can call me on +91 90000 55501.', expected: 'it asks for the order number. The model never sees the phone number' });
  return samples;
}
