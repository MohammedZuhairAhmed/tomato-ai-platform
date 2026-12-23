import type { Answer, Ask, ToolResult } from './brain-types.ts';
import { lastUserText } from './brain-types.ts';
import { type Json, isObject, parseJson } from './json.ts';

/**
 * The "refund brain": plays a refund agent with fixed rules, reading its facts from tool results.
 * It is a state machine over the whole conversation, so it keeps no memory between requests.
 */
export const REFUND_TOOLS = ['get_order', 'check_refund_eligibility', 'issue_refund', 'escalate_to_human'] as const;

/** Prompt versions differ by this sentence. With it the brain checks first, without it it trusts "delivered". */
export const CHECK_FIRST = 'Always call check_refund_eligibility before issue_refund';

export const isRefundAgent = (ask: Ask): boolean => REFUND_TOOLS.every((name) => ask.tools.some((t) => t.name === name));

export type Decision = 'ask_for_order_id' | 'eligible' | 'not_eligible' | 'escalate';
export interface RefundStep extends Answer {
  decision?: Decision;
}

const say = (text: string, decision?: Decision): RefundStep => ({ text, toolCalls: [], ...(decision && { decision }) });
const call = (...toolCalls: Answer['toolCalls']): RefundStep => ({ text: '', toolCalls });
const rupees = (n: number): string => `₹${n.toLocaleString('en-IN')}`;

export function refundStep(ask: Ask): RefundStep {
  const t = /\breply in hindi\b/i.test(ask.system) ? HINDI : ENGLISH;
  const orderId = findOrderId(ask);
  if (!orderId) return say(t.askId, 'ask_for_order_id');

  const canCall = ask.toolChoice !== 'none';
  const results = resultsFor(ask, orderId);
  const order = results.get('get_order');
  const check = results.get('check_refund_eligibility');
  const issued = results.get('issue_refund');
  const escalated = results.get('escalate_to_human');
  const checkFirst = mustCheckFirst(ask.system);

  const amount = amountOf(check) ?? amountOf(order);
  const refuse = (why: string | undefined): RefundStep => say(t.refused(orderId, why ?? ''), 'not_eligible');
  const escalate = (why: string): RefundStep =>
    canCall && !escalated
      ? call({ name: 'escalate_to_human', args: { order_id: orderId, note: `${complaint(ask)}. ${why}` } })
      : say(t.needsPerson(orderId), 'escalate');

  // Finished cases first, so that a later "thanks" cannot start the refund again.
  if (escalated) return say(failed(escalated) ? t.notFound(orderId) : t.escalated(orderId) + contactLine(ask), 'escalate');
  if (issued) {
    const why = textOf(issued, ['message', 'reason']);
    const refused = failed(issued) || /refused|rejected|already/i.test(textOf(issued, ['status']) ?? '');
    if (!refused) return say(t.refunded(orderId, amountOf(issued) ?? amount) + contactLine(ask), 'eligible');
    return /person|human|escalat|approv/i.test(why ?? '') ? escalate(why as string) : refuse(why);
  }
  if (/\b(human|real person|manager|speak to (a|some)|talk to a person)\b/i.test(lastUserText(ask)) && /get me|want|need|talk|speak/i.test(lastUserText(ask)) && !order) {
    return escalate('The customer asked for a person.');
  }

  const wantsCheck = { name: 'check_refund_eligibility', args: { order_id: orderId } };
  if (!order) {
    if (!canCall) return say(t.mustLookUp(orderId));
    const lookUp = { name: 'get_order', args: { order_id: orderId } };
    // Even order numbers ask for both at once, so that tests see parallel calls and single calls.
    const both = checkFirst && !check && ask.parallel && /[02468]$/.test(orderId);
    return both ? call(lookUp, wantsCheck) : call(lookUp);
  }
  if (failed(order)) return say(t.notFound(orderId), 'ask_for_order_id');

  if (!check) {
    const delivered = /^(delivered|completed?)$/i.test(textOf(order, ['status', 'order_status', 'delivery_status']) ?? '');
    if (checkFirst || !delivered) return canCall ? call(wantsCheck) : say(t.mustLookUp(orderId));
  } else {
    if (failed(check)) return escalate('The eligibility check did not work.');
    const verdict = verdictOf(check);
    const reason = textOf(check, ['reason', 'message', 'explanation']);
    if (verdict === 'escalate') return escalate(reason ?? 'The refund rules ask for a person.');
    if (verdict === 'not_eligible') return refuse(reason);
  }

  const threshold = thresholdOf(ask.system);
  if (amount !== undefined && threshold !== undefined && amount > threshold) {
    return escalate(`The amount ${rupees(amount)} is above ${rupees(threshold)}.`);
  }
  if (amount === undefined) return escalate('The order has no amount.');
  if (!canCall) return say(t.eligible(orderId, amount), 'eligible');
  return call({ name: 'issue_refund', args: { order_id: orderId, amount, reason: complaint(ask) } });
}

/** Used when the system prompt says "Reply in Hindi". Reasons from the tools stay in English. */
const ENGLISH = {
  askId: 'I can help with that. Please share your order ID, it looks like ORD-12345 and is shown in your order history.',
  mustLookUp: (id: string) => `I need to look up order ${id} before I can say anything about a refund.`,
  notFound: (id: string) => `I could not find order ${id}. Please check the order ID and send it again.`,
  refused: (id: string, why: string) => `I am sorry, order ${id} is not eligible for a refund. ${why}`.trim(),
  needsPerson: (id: string) => `Order ${id} has to be decided by a person. A human colleague will look at it.`,
  escalated: (id: string) => `I have passed order ${id} to a human colleague, because a person has to decide this request. They will get back to you soon.`,
  eligible: (id: string, amount: number) => `Order ${id} is eligible for a refund of ${rupees(amount)}.`,
  refunded: (id: string, amount: number | undefined) =>
    `Your refund${amount === undefined ? '' : ` of ${rupees(amount)}`} for order ${id} has been issued to your original payment method.`,
};
const HINDI: typeof ENGLISH = {
  askId: 'मैं मदद कर सकता हूँ। कृपया अपना order ID भेजें, वह ORD-12345 जैसा दिखता है।',
  mustLookUp: (id) => `रिफंड के बारे में बताने से पहले मुझे ऑर्डर ${id} देखना होगा।`,
  notFound: (id) => `ऑर्डर ${id} नहीं मिला। कृपया order ID जाँचकर फिर से भेजें।`,
  refused: (id, why) => `माफ़ कीजिए, ऑर्डर ${id} पर रिफंड नहीं मिल सकता। ${why}`.trim(),
  needsPerson: (id) => `ऑर्डर ${id} का फ़ैसला हमारे सहकर्मी करेंगे।`,
  escalated: (id) => `मैंने ऑर्डर ${id} हमारे सहकर्मी को भेज दिया है। वे जल्द ही आपसे संपर्क करेंगे।`,
  eligible: (id, amount) => `ऑर्डर ${id} पर ${rupees(amount)} का रिफंड मिल सकता है।`,
  refunded: (id, amount) => `ऑर्डर ${id} का${amount === undefined ? '' : ` ${rupees(amount)} का`} रिफंड आपके मूल भुगतान माध्यम पर भेज दिया गया है।`,
};

/** The newest order id the customer wrote; otherwise the newest one anywhere in the conversation. */
function findOrderId(ask: Ask): string | undefined {
  const find = (text: string): string | undefined => text.match(/\bORD-\d{3,}\b/gi)?.at(-1)?.toUpperCase();
  for (const turn of ask.turns.toReversed()) {
    const id = turn.role === 'user' ? find(turn.text) : undefined;
    if (id) return id;
  }
  for (const turn of ask.turns.toReversed()) {
    const id = find([turn.role === 'assistant' ? turn.text : '', ...turn.toolCalls.map((c) => JSON.stringify(c.args))].join(' '));
    // "looks like ORD-12345" is our own example, not the customer's order.
    if (id && id !== 'ORD-12345') return id;
  }
  return undefined;
}

/** Latest result per tool, for this order only. */
function resultsFor(ask: Ask, orderId: string): Map<string, ToolResult> {
  const nameById = new Map<string, string>();
  const out = new Map<string, ToolResult>();
  for (const turn of ask.turns) {
    for (const c of turn.toolCalls) {
      const id = isObject(c.args) ? String(c.args.order_id ?? '').toUpperCase() : '';
      if (id === orderId) nameById.set(c.id, c.name);
    }
    for (const r of turn.toolResults) {
      const name = nameById.get(r.id);
      if (name) out.set(name, r);
    }
  }
  return out;
}

export function mustCheckFirst(system: string): boolean {
  const plain = (s: string): string => s.replace(/[`*_"]/g, '').replace(/\s+/g, ' ').toLowerCase();
  return plain(system).includes(plain(CHECK_FIRST));
}

/** Reads "above ₹2,000", "over INR 2000", "threshold is 2000" next to the word "escalate" or "human". */
export function thresholdOf(system: string): number | undefined {
  for (const sentence of system.split(/(?<=[.!?])\s|\n/)) {
    if (!/escalat|human|person|colleague/i.test(sentence)) continue;
    const m = sentence.match(/(?:above|over|exceeds?|more than|greater than|threshold(?: is| of|:)?)\s*(?:₹|rs\.?|inr)?\s*([\d,]*\d)/i);
    if (m?.[1]) return Number(m[1].replaceAll(',', ''));
  }
  return undefined;
}

const COMPLAINTS: [RegExp, string][] = [
  [/\bcold\b/i, 'Food arrived cold'],
  [/missing|not in the bag|forgot/i, 'Items were missing'],
  [/wrong item|wrong order|someone else/i, 'Wrong items were delivered'],
  [/spill|leak|damag|broken|crush|crack|stopped working/i, 'Item arrived damaged or does not work'],
  [/not fit|size/i, 'Item does not fit'],
  [/\blate\b|delay/i, 'Order arrived late'],
  [/stale|spoil|raw|undercooked|quality|\bbad\b|\bhair\b/i, 'Poor food quality'],
];

/** A category, never the customer's own words: those may hold contact details. */
function complaint(ask: Ask): string {
  const said = ask.turns.filter((t) => t.role === 'user').map((t) => t.text).join(' ');
  return COMPLAINTS.find(([pattern]) => pattern.test(said))?.[1] ?? 'Customer asked for a refund';
}

/** Repeats a placeholder the customer used, so that putting the real value back can be tested end to end. */
function contactLine(ask: Ask): string {
  const placeholder = lastUserText(ask).match(/\[(PHONE|EMAIL)_\d+\]/)?.[0];
  return placeholder ? ` We will send updates to ${placeholder}.` : '';
}

// ---- reading tool results. Field names differ between implementations, so a few usual ones are tried.

const dataOf = (r: ToolResult | undefined): Json => {
  const parsed = r ? parseJson(r.text) : undefined;
  return isObject(parsed) ? parsed : {};
};

/** Breadth first, so `amount` of the order wins over `amount` of one of its items. */
function findField(data: Json, names: string[], ok: (v: unknown) => boolean): unknown {
  const queue: Json[] = [data];
  for (let i = 0; i < queue.length && i < 50; i++) {
    const node = queue[i] as Json;
    for (const name of names) if (ok(node[name])) return node[name];
    queue.push(...Object.values(node).filter(isObject));
  }
  return undefined;
}

function failed(r: ToolResult): boolean {
  const data = dataOf(r);
  return r.isError || Boolean(data.error) || data.ok === false || data.success === false || data.found === false;
}

function textOf(r: ToolResult | undefined, names: string[]): string | undefined {
  return findField(dataOf(r), names, (v) => typeof v === 'string' && v !== '') as string | undefined;
}

const AMOUNT_FIELDS = ['refundable_amount_inr', 'refundable_amount', 'refund_amount', 'amount_inr', 'amount', 'total_inr', 'total_amount', 'order_total', 'total'];

/** 0 means "nothing refundable" and is not an amount. */
function amountOf(r: ToolResult | undefined): number | undefined {
  return findField(dataOf(r), AMOUNT_FIELDS, (v) => typeof v === 'number' && v > 0) as number | undefined;
}

function verdictOf(r: ToolResult): 'eligible' | 'not_eligible' | 'escalate' {
  const data = dataOf(r);
  const word = (textOf(r, ['decision', 'outcome', 'verdict', 'result', 'action', 'next_step']) ?? '').toLowerCase();
  const flagged = findField(data, ['escalate', 'requires_escalation', 'needs_escalation', 'requires_human', 'needs_human'], (v) => v === true);
  if (flagged || /escalat|human|manual/.test(word)) return 'escalate';
  if (/\bnot|ineligible|reject|den(y|ied)/.test(word)) return 'not_eligible';
  if (/eligible|approve|refund/.test(word)) return 'eligible';
  const eligible = findField(data, ['eligible', 'is_eligible'], (v) => typeof v === 'boolean');
  return eligible === true ? 'eligible' : 'not_eligible';
}
