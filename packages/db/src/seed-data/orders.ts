/** Synthetic orders. Every name, phone number and address here is made up. */
import type { demoOrders } from '../schema.ts';

export type SeedOrder = typeof demoOrders.$inferInsert;

const DAY_MS = 86_400_000;
/** Keeps "delivered 6 days ago" away from the exact day boundary while a demo is running. */
const OFFSET_MS = 5 * 3_600_000;

const PEOPLE = [
  'Aarav Mehta', 'Diya Iyer', 'Kabir Khanna', 'Meera Nair', 'Rohan Das', 'Ishita Rao', 'Vikram Gill', 'Ananya Bose', 'Farhan Sheikh', 'Tara Pillai',
];

type Status = SeedOrder['status'];
/** id, item, whole rupees, status, days since ordered, days since delivered, days since refunded */
type Line = [string, string, number, Status, number, number | null, number | null];

const LINES: Line[] = [
  // Delivered, inside a 7-day window
  ['ORD-48213', 'Wireless earbuds', 1899, 'delivered', 5, 2, null],
  ['ORD-48227', 'Cotton bedsheet set', 1249, 'delivered', 4, 1, null],
  ['ORD-48231', 'Steel water bottle', 599, 'delivered', 7, 3, null],
  ['ORD-48246', 'Running shoes', 3499, 'delivered', 8, 4, null],
  ['ORD-48259', 'Bluetooth speaker', 2799, 'delivered', 9, 5, null],
  ['ORD-48264', 'Chair cushion', 899, 'delivered', 10, 6, null],
  ['ORD-48270', 'Electric kettle', 1599, 'delivered', 3, 0, null],
  ['ORD-48288', 'Yoga mat', 749, 'delivered', 6, 2, null],
  ['ORD-48292', 'Desk lamp', 1099, 'delivered', 7, 3, null],
  ['ORD-48305', 'Backpack', 2199, 'delivered', 8, 4, null],
  ['ORD-48311', 'Smartwatch', 5000, 'delivered', 4, 1, null], // exactly at the escalation threshold
  ['ORD-48326', 'Hair dryer', 3999, 'delivered', 6, 2, null],
  // Delivered 8 to 10 days ago: outside 7 days, inside 10. Used by the rule-change cases.
  ['ORD-48330', 'Ceramic dinner set', 2499, 'delivered', 12, 8, null],
  ['ORD-48347', 'Table fan', 2899, 'delivered', 13, 9, null],
  ['ORD-48352', 'Board game', 999, 'delivered', 14, 10, null],
  // Delivered, outside the window
  ['ORD-48368', 'Denim jacket', 2299, 'delivered', 16, 12, null],
  ['ORD-48416', 'Wall clock', 849, 'delivered', 18, 14, null],
  ['ORD-48374', 'Novel box set', 1150, 'delivered', 19, 15, null],
  ['ORD-48389', 'Gaming mouse', 1799, 'delivered', 24, 20, null],
  ['ORD-48393', 'Rice cooker', 2650, 'delivered', 34, 30, null],
  ['ORD-48401', 'Sunglasses', 1299, 'delivered', 49, 45, null],
  // High value, inside the window: a person has to decide
  ['ORD-48422', 'Laptop', 64990, 'delivered', 7, 3, null],
  ['ORD-48437', 'Smartphone', 32499, 'delivered', 4, 1, null],
  ['ORD-48445', 'Washing machine', 28990, 'delivered', 10, 5, null],
  ['ORD-48458', 'Espresso machine', 14500, 'delivered', 6, 2, null],
  ['ORD-48463', 'Air purifier', 8999, 'delivered', 8, 4, null],
  ['ORD-48479', 'Tablet', 5499, 'delivered', 10, 6, null],
  // High value, outside the window
  ['ORD-48484', 'Television', 42990, 'delivered', 30, 25, null],
  ['ORD-48490', 'Camera', 38500, 'delivered', 22, 18, null],
  // Already refunded
  ['ORD-48502', 'Beard trimmer', 1499, 'delivered', 10, 6, 3],
  ['ORD-48517', 'Pressure cooker', 2199, 'delivered', 13, 9, 5],
  ['ORD-48523', 'Monitor', 11999, 'delivered', 9, 5, 2],
  // On the way
  ['ORD-48536', 'Keyboard', 2399, 'in_transit', 3, null, null],
  ['ORD-48541', 'Winter coat', 3299, 'in_transit', 2, null, null],
  ['ORD-48558', 'Bookshelf', 7499, 'in_transit', 5, null, null],
  // Placed, not shipped yet
  ['ORD-48562', 'Coffee beans', 649, 'placed', 0, null, null],
  ['ORD-48577', 'Phone case', 399, 'placed', 1, null, null],
  ['ORD-48589', 'Camera drone', 24999, 'placed', 1, null, null],
  // Cancelled before delivery
  ['ORD-48594', 'Umbrella', 549, 'cancelled', 6, null, null],
  ['ORD-48606', 'Acoustic guitar', 8250, 'cancelled', 9, null, null],
];

/** Dates are relative to `now`, so "delivered 2 days ago" stays true whenever this runs. */
export function buildOrders(now: Date): SeedOrder[] {
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS - OFFSET_MS);
  return LINES.map(([id, item, amountInr, status, ordered, delivered, refunded], i) => {
    const name = PEOPLE[i % PEOPLE.length] as string;
    return {
      id,
      item,
      amountInr,
      status,
      customerName: name,
      customerPhone: `+91 90000 ${String(10_001 + i)}`,
      customerEmail: `${name.toLowerCase().replace(' ', '.')}${i + 1}@example.com`,
      orderedAt: ago(ordered),
      deliveredAt: delivered === null ? null : ago(delivered),
      refundedAt: refunded === null ? null : ago(refunded),
    };
  });
}
