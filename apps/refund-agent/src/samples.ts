/** Sample prompts from the live demo data, so that an order somebody refunded is not offered again. */
import { type Db, schema } from '@tomato/db';
import type { Sample } from './page.ts';
import { checkEligibility, type RefundPolicy } from './policy.ts';

export async function loadSamples(db: Db, policy: RefundPolicy, now = new Date()): Promise<Sample[]> {
  const rows = await db.select().from(schema.demoOrders).orderBy(schema.demoOrders.id);
  const first = (reason: string) => rows.find((o) => checkEligibility(o, policy, now).reason_code === reason);
  const samples: Sample[] = [];
  const add = (reason: string, label: string, text: (item: string, id: string) => string) => {
    const order = first(reason);
    if (order) samples.push({ label, text: text(order.item.toLowerCase(), order.id) });
  };
  add('within_window', 'Within the window', (item, id) => `I would like to return the ${item} from order ${id} and get my money back.`);
  add('outside_window', 'Too late', (item, id) => `Please refund my ${item}, order ${id}.`);
  add('above_threshold', 'High value', (item, id) => `The ${item} in ${id} arrived damaged. I want my money back.`);
  add('already_refunded', 'Refunded before', (item, id) => `Where is the refund for ${id}, the ${item}?`);
  samples.push({ label: 'No order id, with a phone number', text: 'I want my money back. You can call me on +91 90000 55501.' });
  return samples;
}
