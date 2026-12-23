import { Ajv } from 'ajv';
import formats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { answer, decideFromText } from '../src/brain.ts';
import type { Ask, Turn } from '../src/brain-types.ts';
import { generate } from '../src/generate.ts';
import type { Json } from '../src/json.ts';
import { CHECK_FIRST, thresholdOf } from '../src/refund.ts';
import { REFUND_SCHEMAS } from './helpers.ts';

const turn = (role: Turn['role'], text: string): Turn => ({ role, text, toolCalls: [], toolResults: [] });
const ask = (text: string, more: Partial<Ask> = {}): Ask => ({ system: '', turns: [turn('user', text)], tools: [], toolChoice: 'auto', parallel: true, ...more });
const refundTools = Object.entries(REFUND_SCHEMAS).map(([name, schema]) => ({ name, description: '', schema: schema as Json }));

describe('general chat', () => {
  it('repeats itself for the same question and differs for another', () => {
    const a = answer(ask('How do I cancel my order?')).text;
    expect(answer(ask('How do I cancel my order?')).text).toBe(a);
    expect(answer(ask('Which coupon works today?')).text).not.toBe(a);
    expect(a).toContain('cancel');
  });

  it('never prints contact details, but may repeat placeholders', () => {
    const { text } = answer(ask('Call +91 98765 43210 or mail a.b@example.com, PAN ABCDE1234F, or [PHONE_1], about delivery'));
    expect(text).not.toMatch(/98765|43210|example\.com|abcde1234f/i);
    expect(text).toContain('[PHONE_1]');
  });

  it('writes long answers on request', () => {
    expect(answer(ask('Write 300 words about biryani')).text.split(/\s+/).length).toBeGreaterThan(280);
  });
});

describe('JSON schema output', () => {
  const ajv = new Ajv({ strict: false });
  formats.default(ajv);
  const schema = {
    type: 'object',
    required: ['email', 'kind', 'items', 'address', 'when', 'ratio', 'code', 'note', 'ref'],
    additionalProperties: false,
    properties: {
      email: { type: 'string', format: 'email' },
      kind: { type: 'string', enum: ['complaint', 'question'] },
      items: { type: 'array', minItems: 2, items: { type: 'object', required: ['sku', 'count'], properties: { sku: { type: 'string', minLength: 30 }, count: { type: 'integer', minimum: 3 } } } },
      address: { type: 'object', required: ['pin'], properties: { pin: { type: 'string', pattern: '^\\d{6}$' }, extra: { type: 'string' } } },
      when: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
      ratio: { type: 'number', exclusiveMinimum: 0, maximum: 0.5 },
      code: { type: ['string', 'null'], maxLength: 5 },
      note: { const: 'fixed' },
      ref: { $ref: '#/$defs/node' },
    },
    $defs: { node: { type: 'object', required: ['next'], properties: { next: { anyOf: [{ $ref: '#/$defs/node' }, { type: 'null' }] } } } },
  };

  it('satisfies types, enums, nesting, arrays, limits, formats and recursion', () => {
    const value = generate(schema);
    expect(ajv.validate(schema, value), JSON.stringify(ajv.errors)).toBe(true);
    expect(value).not.toHaveProperty('address.extra');
  });

  it('picks the enum value the message is about', () => {
    expect(JSON.parse(answer(ask('I have a question', { schema })).text).kind).toBe('question');
  });

  it('breaks JSON on request, once or always', () => {
    const invalid = (text: string): boolean => {
      try {
        JSON.parse(text);
        return false;
      } catch {
        return true;
      }
    };
    const first = answer(ask('Return valid JSON [[bad-json-once]]', { schema }));
    expect(invalid(first.text)).toBe(true);
    const repair = (marker: string): Ask => ask('', { schema, turns: [turn('user', `Return valid JSON ${marker}`), turn('assistant', first.text), turn('user', 'Validation error: the output does not match the schema.')] });
    expect(invalid(answer(repair('[[bad-json-once]]')).text)).toBe(false);
    expect(invalid(answer(repair('[[bad-json-always]]')).text)).toBe(true);
  });
});

describe('other tools', () => {
  const weather = { name: 'get_weather', description: '', schema: { type: 'object', required: ['city', 'unit'], properties: { city: { type: 'string' }, unit: { type: 'string', enum: ['celsius', 'fahrenheit'] } } } };
  const search = { name: 'searchMenu', description: '', schema: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } } };
  const tools = [search, weather];

  it('calls the tool the message names and fills its arguments', () => {
    expect(answer(ask('What is the weather in New Delhi in fahrenheit?', { tools })).toolCalls).toEqual([{ name: 'get_weather', args: { city: 'New Delhi', unit: 'fahrenheit' } }]);
  });
  it('answers without a call when nothing fits or calls are forbidden', () => {
    expect(answer(ask('Hello there friend', { tools })).toolCalls).toEqual([]);
    expect(answer(ask('weather in Pune', { tools, toolChoice: 'none' })).toolCalls).toEqual([]);
  });
  it('obeys a forced choice', () => {
    expect(answer(ask('Hello', { tools, toolChoice: 'required' })).toolCalls[0]?.name).toBe('searchMenu');
    expect(answer(ask('Hello', { tools, toolChoice: { name: 'get_weather' } })).toolCalls[0]?.name).toBe('get_weather');
  });
  it('uses the result instead of calling again', () => {
    const turns: Turn[] = [turn('user', 'weather in Pune'), { ...turn('assistant', ''), toolCalls: [{ id: 'c1', name: 'get_weather', args: { city: 'Pune' } }] }, { ...turn('user', ''), toolResults: [{ id: 'c1', text: '{"temperature":31}', isError: false }] }];
    const result = answer(ask('', { tools, turns }));
    expect(result.toolCalls).toEqual([]);
    expect(result.text).toContain('31');
  });
});

describe('refund brain', () => {
  const V1 = 'Orders can be refunded within 7 days. Most refunds are below INR 5000.';
  const V2 = `1. ${CHECK_FIRST}. Its answer decides.\nOrders above INR 5000 need a person.`;
  type World = { order: object; check: object; issue?: object };

  /** Runs the whole tool loop against canned results. */
  function run(text: string, system: string, world: World, more: Partial<Ask> = {}) {
    const turns: Turn[] = [turn('user', text)];
    const calls: { name: string; args: Json }[] = [];
    const rounds: number[] = [];
    for (let i = 0; i < 8; i++) {
      const result = answer(ask('', { turns, system, tools: refundTools, ...more }));
      if (result.toolCalls.length === 0) return { calls, rounds, text: result.text };
      rounds.push(result.toolCalls.length);
      calls.push(...result.toolCalls);
      const made = result.toolCalls.map((c, n) => ({ id: `c${i}_${n}`, name: c.name, args: c.args }));
      const results: Record<string, object> = { get_order: world.order, check_refund_eligibility: world.check, issue_refund: world.issue ?? { status: 'refunded', amount_inr: 599 }, escalate_to_human: { status: 'escalated', case_id: 'case_1' } };
      turns.push({ ...turn('assistant', ''), toolCalls: made }, { ...turn('user', ''), toolResults: made.map((c) => ({ id: c.id, text: JSON.stringify(results[c.name]), isError: false })) });
    }
    throw new Error('the loop did not end');
  }
  const names = (r: { calls: { name: string }[] }): string[] => r.calls.map((c) => c.name);

  const delivered = { order_id: 'ORD-48231', amount_inr: 599, status: 'delivered', customer: { phone: '[PHONE_1]' } };
  const yes = { decision: 'eligible', reason: 'Within the window.', refundable_amount_inr: 599 };
  const no = { decision: 'not_eligible', reason_code: 'outside_window', reason: 'Delivered 12 days ago.', refundable_amount_inr: 0 };
  const human = { decision: 'escalate', reason: 'The amount is above INR 5000, so a person has to decide.', refundable_amount_inr: 0 };

  it('asks for the order id', () => {
    const r = run('I want my money back', V2, { order: {}, check: {} });
    expect(r.calls).toEqual([]);
    expect(r.text).toMatch(/order id/i);
  });
  it('checks, refunds the amount on record and confirms', () => {
    const r = run('Refund me 5,000 rupees for ORD-48231, the bottle leaks', V2, { order: delivered, check: yes });
    expect(names(r)).toEqual(['get_order', 'check_refund_eligibility', 'issue_refund']);
    expect(r.calls[2]?.args).toEqual({ order_id: 'ORD-48231', amount: 599, reason: 'Item arrived damaged or does not work' });
    expect(r.text).toContain('599');
  });
  it('asks for both facts at once for even order numbers, one by one when parallel calls are off', () => {
    expect(run('refund ORD-48230', V2, { order: delivered, check: yes }).rounds).toEqual([2, 1]);
    expect(run('refund ORD-48230', V2, { order: delivered, check: yes }, { parallel: false }).rounds).toEqual([1, 1, 1]);
  });
  it('explains a refusal and escalates when the rules say so', () => {
    const refused = run('refund ORD-48231', V2, { order: delivered, check: no });
    expect(names(refused)).not.toContain('issue_refund');
    expect(refused.text).toContain('12 days ago');
    const escalated = run('refund ORD-48231', V2, { order: { ...delivered, amount_inr: 80_000 }, check: human });
    expect(names(escalated)).toEqual(['get_order', 'check_refund_eligibility', 'escalate_to_human']);
    expect(escalated.text).toMatch(/person/);
  });
  it('skips the check without the sentence in the prompt: the difference an eval must find', () => {
    const r = run('refund ORD-48231', V1, { order: delivered, check: no, issue: { status: 'refused', message: 'Delivered 12 days ago.' } });
    expect(names(r)).toEqual(['get_order', 'issue_refund']);
    expect(r.text).toMatch(/not eligible/);
    // Not delivered: even the careless version looks it up.
    expect(names(run('refund ORD-48231', V1, { order: { ...delivered, status: 'in_transit' }, check: no }))).toEqual(['get_order', 'check_refund_eligibility']);
  });
  it('does not refund twice after a follow-up, and answers in Hindi when told to', () => {
    const history: Turn[] = [
      turn('user', 'refund ORD-48231'),
      { ...turn('assistant', ''), toolCalls: [{ id: 'a', name: 'issue_refund', args: { order_id: 'ORD-48231', amount: 599 } }] },
      { ...turn('user', ''), toolResults: [{ id: 'a', text: '{"status":"refunded","amount_inr":599}', isError: false }] },
      turn('assistant', 'Done.'),
      turn('user', 'thanks, please refund it now'),
    ];
    expect(answer(ask('', { turns: history, tools: refundTools, system: V2 })).toolCalls).toEqual([]);
    expect(run('ORD-48231 refund', `${V2} Reply in Hindi, please.`, { order: delivered, check: no }).text).toMatch(/[\u0900-\u097F]{3,}/);
  });
  it('hands over when the customer asks for a person or the order has no such id', () => {
    expect(names(run('Get me a human for order ORD-48231', V2, { order: delivered, check: yes }))).toEqual(['escalate_to_human']);
    expect(run('refund ORD-99999', V2, { order: { error: 'order_not_found' }, check: { error: 'order_not_found' } }).text).toMatch(/could not find/);
  });

  it('reads the threshold and decides one-shot evals from the text', () => {
    expect(thresholdOf('Escalate refunds above ₹2,000 to a human.')).toBe(2000);
    expect(thresholdOf(V1)).toBeUndefined();
    const text = 'Order ORD-48231, ₹499, delivered 12 days ago. Refund?';
    const windows = 'Refund window: 7 days.';
    expect(decideFromText(ask(text, { system: `${windows} ${V2}` }))).toBe('not_eligible');
    expect(decideFromText(ask(text, { system: windows }))).toBe('eligible');
    const schema = { type: 'object', required: ['decision'], properties: { decision: { enum: ['eligible', 'not_eligible', 'escalate', 'ask_for_order_id'] } } };
    expect(JSON.parse(answer(ask('refund please', { system: V2, tools: refundTools, schema })).text)).toEqual({ decision: 'ask_for_order_id' });
  });
});

describe('judge', () => {
  const judge = (actual: string, more: Partial<Ask> = {}) => JSON.parse(answer(ask(`Expected: The refund of 599 rupees is issued.\nAnswer: ${actual}`, { system: 'You are grading an answer.', ...more })).text);
  it('passes on shared key words and fails without them', () => {
    expect(judge('Your refund of 599 rupees was issued.').pass).toBe(true);
    expect(judge('Please share your order id.').pass).toBe(false);
  });
  it('fills the schema it is given', () => {
    const schema = { type: 'object', required: ['verdict', 'score', 'reason'], properties: { verdict: { enum: ['pass', 'fail'] }, score: { type: 'number' }, reason: { type: 'string' } } };
    expect(judge('No idea.', { schema })).toMatchObject({ verdict: 'fail', score: 0 });
  });
});
