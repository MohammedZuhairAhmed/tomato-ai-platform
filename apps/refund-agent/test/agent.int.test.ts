/** The real Mastra agent and the real tools on Postgres, against the fake gateway. */
import { randomInt } from 'node:crypto';
import { createDb, schema } from '@tomato/db';
import { eq, inArray } from '@tomato/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChatEvent } from '../src/chat.ts';
import type { Config } from '../src/config.ts';
import { ConversationStore } from '../src/conversations.ts';
import { IpLimit } from '../src/ip-limit.ts';
import { buildServer } from '../src/server.ts';
import { TraceSender } from '@tomato/shared/telemetry';
import { createToolImpls } from '../src/tools.ts';
import { carefulModel, FakeGateway } from './fake-gateway.ts';

const { demoEscalations, demoOrders, demoRefunds } = schema;
const { db, pool } = createDb({ max: 8 });
const DAY = 86_400_000;
const made: string[] = [];

async function newOrder(over: Partial<typeof demoOrders.$inferInsert> = {}): Promise<string> {
  const id = `ORD-9${randomInt(10_000_000, 99_999_999)}`;
  made.push(id);
  await db.insert(demoOrders).values({
    id, customerName: 'Test Person', customerPhone: '+91 90000 77777', customerEmail: 'test@example.com', item: 'Test lamp',
    amountInr: 1200, status: 'delivered', orderedAt: new Date(Date.now() - 5 * DAY), deliveredAt: new Date(Date.now() - 2 * DAY - 3_600_000), ...over,
  });
  return id;
}
const refundsOf = (id: string) => db.select().from(demoRefunds).where(eq(demoRefunds.orderId, id));

let gateway: FakeGateway;
let app: FastifyInstance;
let base: string;
let config: Config;
let traces: TraceSender;

beforeAll(async () => {
  gateway = await new FakeGateway().start();
  config = {
    port: 0, gatewayUrl: gateway.url, apiKey: 'tmt_test', adminUrl: 'http://admin.test', promptName: 'refund-resolution',
    variables: { brand: 'Tomato', refund_window_days: '7', escalation_threshold: '5000', language: 'English' },
    policy: { windowDays: 7, escalationThresholdInr: 5000 },
  };
  traces = new TraceSender(gateway.url, config.apiKey, 'refund-agent');
});
beforeEach(async () => {
  gateway.model = carefulModel;
  gateway.promptVersion = 2;
  gateway.tracesStatus = 200;
  gateway.requests.length = 0;
  gateway.traces.length = 0;
  app = buildServer({ config, db, traces, tools: createToolImpls(db, config.policy), store: new ConversationStore(), limits: [new IpLimit(50, 60_000)] });
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});
afterEach(async () => {
  await app.close();
  await traces.flush(); // so that this test's spans do not arrive during the next one
});
afterAll(async () => {
  await db.delete(demoRefunds).where(inArray(demoRefunds.orderId, made));
  await db.delete(demoEscalations).where(inArray(demoEscalations.orderId, made));
  await db.delete(demoOrders).where(inArray(demoOrders.id, made));
  await gateway.stop();
  await pool.end();
});

async function chat(message: string, conversation_id?: string): Promise<{ events: ChatEvent[]; text: string; id: string; done: Extract<ChatEvent, { type: 'done' }> | undefined }> {
  const res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, conversation_id }) });
  expect(res.status).toBe(200);
  const events = (await res.text()).split('\n\n').filter(Boolean).map((b) => JSON.parse(b.slice(6)) as ChatEvent);
  return {
    events,
    text: events.map((e) => (e.type === 'delta' ? e.text : '')).join('').trim(),
    id: events.flatMap((e) => (e.type === 'start' || e.type === 'restart' ? [e.conversation_id] : [])).at(-1) as string,
    done: events.find((e) => e.type === 'done'),
  };
}

describe('a chat turn', () => {
  it('refunds an eligible order through the gateway and reports who served it', async () => {
    const id = await newOrder();
    const r = await chat(`Please refund ${id}`);
    expect(r.text).toContain('INR 1200');
    expect(r.events.filter((e) => e.type === 'tool')).toEqual([
      { type: 'tool', name: 'check_refund_eligibility', outcome: 'eligible' },
      { type: 'tool', name: 'issue_refund', outcome: 'refunded' },
    ]);
    expect(await refundsOf(id)).toMatchObject([{ amountInr: 1200 }]);
    expect(r.done).toMatchObject({ provider: 'fake', prompt_version: 2, fallback: false });
    expect(r.done?.trace_url).toBe(`http://admin.test/t/${r.done?.trace_id}`);

    const sent = gateway.requests;
    expect(sent).toHaveLength(3);
    for (const q of sent) {
      expect(q.headers.authorization).toBe('Bearer tmt_test');
      expect(q.body.model).toBe('auto');
      expect(q.body.stream).toBe(true);
      expect(q.body.variables).toEqual(config.variables);
      // The registry owns the system prompt: the app must not send one of its own.
      expect(q.body.messages.some((m) => m.role === 'system' || m.role === 'developer')).toBe(false);
      expect(String(q.headers.traceparent).split('-')[1]).toBe(r.done?.trace_id);
    }
    // The first call asks for the live version; the next ones of the same turn are already pinned.
    expect(sent.map((q) => q.body.prompt_id)).toEqual(['refund-resolution', 'refund-resolution@2', 'refund-resolution@2']);
    expect(sent[0]?.body.tools?.map((t) => t.function.name).sort()).toEqual(['check_refund_eligibility', 'escalate_to_human', 'get_order', 'issue_refund']);
  });

  it('stays on the first version when another one is promoted, and new chats get the new one', async () => {
    gateway.promptVersion = 1;
    const first = await chat('I want my money back');
    gateway.promptVersion = 2;
    const second = await chat('hello again', first.id);
    expect(second.done?.prompt_version).toBe(1);
    expect(gateway.requests.at(-1)?.body.prompt_id).toBe('refund-resolution@1');
    expect(gateway.requests.at(-1)?.body.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect((await chat('hello')).done?.prompt_version).toBe(2);
  });

  it('remembers what its tools did, so it does not take back a refund it has paid', async () => {
    const id = await newOrder();
    const first = await chat(`Please refund ${id}`);
    await chat('Did you really refund it?', first.id);
    const sent = gateway.requests.filter((q) => q.body.messages.some((m) => m.content === 'Did you really refund it?'))[0]?.body.messages ?? [];
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'user']);
    expect(sent.flatMap((m) => m.tool_calls?.map((t) => t.function.name) ?? [])).toEqual(['check_refund_eligibility', 'issue_refund']);
    const results = sent.filter((m) => m.role === 'tool');
    expect(results.map((m) => m.tool_call_id)).toEqual(sent.flatMap((m) => m.tool_calls?.map((t) => t.id) ?? []));
    expect(JSON.parse(results[1]?.content ?? '{}')).toMatchObject({ status: 'refunded', order_id: id, amount_inr: 1200 });
  });

  it('a long chat keeps its last ten exchanges, each of them whole', async () => {
    const order = await newOrder({ amountInr: 9000 });
    let id: string | undefined;
    for (let i = 1; i <= 12; i++) id = (await chat(`Question ${i} about ${order}`, id)).id;
    gateway.requests.length = 0;
    await chat(`Last question about ${order}`, id);
    const sent = gateway.requests[0]?.body.messages ?? [];
    expect(sent.filter((m) => m.role === 'user').map((m) => m.content?.split(' about')[0])).toEqual([...Array.from({ length: 10 }, (_, i) => `Question ${i + 3}`), 'Last question']);
    const calls = sent.flatMap((m) => m.tool_calls?.map((t) => t.id) ?? []);
    expect(calls).toHaveLength(20);
    expect(sent.filter((m) => m.role === 'tool').map((m) => m.tool_call_id)).toEqual(calls);
  });

  it('restarts on the live version when the pinned one was revoked', async () => {
    gateway.promptVersion = 1;
    const first = await chat('I want my money back');
    gateway.promptVersion = 2;
    gateway.model = (q) => (q.body.prompt_id?.endsWith('@1') ? { status: 409, error: { code: 'prompt_version_revoked', message: 'revoked' } } : carefulModel(q));
    const second = await chat('Hello?', first.id);
    expect(second.events.map((e) => e.type)).toContain('restart');
    expect(second.id).not.toBe(first.id);
    expect(second.done?.prompt_version).toBe(2);
    expect(gateway.requests.at(-1)?.body.messages).toHaveLength(1);
    expect((await chat('And now?', second.id)).done?.prompt_version).toBe(2);
    expect(gateway.requests.at(-1)?.body.prompt_id).toBe('refund-resolution@2');
  });

  it('sends the turn and its tools as one span tree', async () => {
    const r = await chat(`Refund ${await newOrder({ amountInr: 9000 })}`);
    await traces.flush();
    const spans = gateway.traces.flatMap((t) => t.body.resourceSpans[0]?.scopeSpans[0]?.spans ?? []);
    const root = spans.find((s) => s.name === 'agent.turn');
    expect(spans.map((s) => s.name).sort()).toEqual(['agent.turn', 'check_refund_eligibility', 'escalate_to_human']);
    expect(spans.every((s) => s.traceId === r.done?.trace_id)).toBe(true);
    expect(spans.filter((s) => s !== root).every((s) => s.parentSpanId === root?.spanId)).toBe(true);
    expect(String(gateway.requests[0]?.headers.traceparent).split('-')[2]).toBe(root?.spanId);
    const keys = spans[0]?.attributes.map((a) => a.key);
    expect(keys).toEqual(expect.arrayContaining(['input.value', 'output.value']));
  });

  it('answers even when traces cannot be delivered', async () => {
    gateway.tracesStatus = 500;
    expect((await chat('hi')).done).toBeDefined();
    await traces.flush();
  });

  it.each([
    [429, 'budget_exceeded', 'budget'],
    [429, 'rate_limit_exceeded', 'too many requests'],
    [503, 'all_providers_unavailable', 'not available'],
  ])('explains HTTP %i %s once, without retrying', async (status, code, words) => {
    gateway.model = () => ({ status, headers: { 'retry-after': '30' }, error: { code, message: 'internal detail' } });
    const r = await chat('hi');
    const error = r.events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ code, retry_after_s: 30 });
    expect(error?.type === 'error' && error.message).toContain(words);
    expect(JSON.stringify(r.events)).not.toContain('internal detail');
    expect(gateway.requests).toHaveLength(1);
  });

  it('stops after six model calls when the model never answers', async () => {
    const id = await newOrder();
    gateway.model = () => ({ call: { name: 'get_order', args: { order_id: id } } });
    const r = await chat('hi');
    expect(gateway.requests).toHaveLength(6);
    expect(r.events.at(-1)?.type).toBe('error');
  });
});

describe('issue_refund', () => {
  const tools = createToolImpls(db, { windowDays: 7, escalationThresholdInr: 5000 });
  it('pays once when called ten times at the same moment', async () => {
    const id = await newOrder();
    const results = await Promise.all(Array.from({ length: 10 }, () => tools.issue_refund({ order_id: id, amount: 1200, reason: 'x' })));
    expect(results.filter((r) => (r as { status: string }).status === 'refunded')).toHaveLength(1);
    expect(results.filter((r) => (r as { status: string }).status === 'already_refunded')).toHaveLength(9);
    expect(await refundsOf(id)).toHaveLength(1);
  });
  it('refuses a wrong amount, a late order, a high value and an unknown order', async () => {
    const [ok, late, high] = [await newOrder(), await newOrder({ deliveredAt: new Date(Date.now() - 20 * DAY) }), await newOrder({ amountInr: 9000 })];
    for (const args of [{ order_id: ok, amount: 5000 }, { order_id: late, amount: 1200 }, { order_id: high, amount: 9000 }]) {
      expect(await tools.issue_refund({ ...args, reason: 'x' })).toMatchObject({ status: 'refused' });
    }
    expect(await tools.issue_refund({ order_id: 'ORD-00000', amount: 1, reason: 'x' })).toMatchObject({ error: 'order_not_found' });
    expect(await db.select().from(demoRefunds).where(inArray(demoRefunds.orderId, [ok, late, high]))).toHaveLength(0);
  });
});

describe('the public endpoint', () => {
  const post = (body: unknown) => fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  it('rejects empty and very long messages', async () => {
    expect((await post({ message: '  ' })).status).toBe(400);
    expect((await post({ message: 'x'.repeat(2001) })).status).toBe(400);
    expect(gateway.requests).toHaveLength(0);
  });
  it('limits messages per address', async () => {
    const limited = buildServer({ config, db, traces, tools: createToolImpls(db, config.policy), store: new ConversationStore(), limits: [new IpLimit(1, 60_000)] });
    const send = (ip: string) => limited.inject({ method: 'POST', url: '/api/chat', payload: { message: 'hi' }, headers: { 'x-forwarded-for': ip } });
    expect((await send('203.0.113.1')).statusCode).toBe(200);
    const second = await send('203.0.113.1');
    expect(second.statusCode).toBe(429);
    expect(second.headers['retry-after']).toBeDefined();
    expect((await send('203.0.113.2')).statusCode).toBe(200);
    await limited.close();
  });
  it('serves the page with a strict content policy', async () => {
    const res = await fetch(base);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await res.text()).toContain('Refund assistant');
    expect((await fetch(`${base}/public/app.js`)).status).toBe(200);
  });
});
