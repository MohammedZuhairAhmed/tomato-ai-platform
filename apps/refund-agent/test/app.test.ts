import { describe, expect, it } from 'vitest';
import { ConversationStore } from '../src/conversations.ts';
import { customerMessage, GatewayError, GatewaySession } from '../src/gateway.ts';
import { IpLimit } from '../src/ip-limit.ts';
import { renderPage } from '../src/page.ts';
import { toOtlp } from '@tomato/shared/telemetry';
import { FakeGateway, type FakeReply } from './fake-gateway.ts';

describe('ConversationStore', () => {
  it('drops the least recently used conversation above the cap', () => {
    const s = new ConversationStore(2, 1000);
    const a = s.create(0);
    const b = s.create(1);
    s.get(a.id, 2);
    s.create(3);
    expect(s.size).toBe(2);
    expect(s.get(b.id, 4)).toBeUndefined();
    expect(s.get(a.id, 4)).toBeDefined();
  });
  it('forgets conversations after the time limit', () => {
    const s = new ConversationStore(10, 1000);
    const a = s.create(0);
    expect(s.get(a.id, 900)).toBeDefined();
    expect(s.get(a.id, 1901)).toBeUndefined();
    s.create(5000);
    expect(s.size).toBe(1);
  });
});

describe('IpLimit', () => {
  it('allows max messages per window and says how long to wait', () => {
    const l = new IpLimit(2, 60_000);
    expect([l.take('a', 0), l.take('a', 1), l.take('a', 10_000), l.take('b', 10_000)]).toEqual([0, 0, 50, 0]);
    expect(l.take('a', 60_000)).toBe(0);
  });
});

describe('renderPage', () => {
  it('escapes sample prompts', () => {
    const html = renderPage([{ label: '<b>x</b>', text: '"><script>alert(1)</script>', expected: '<b>x</b>' }], 100);
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('data-text="&quot;&gt;&lt;script&gt;');
    expect(renderPage([], 100, 'ab12')).toContain('public/style.css?v=ab12');
  });
});

describe('a busy gateway', () => {
  const ask = async (replies: FakeReply[]) => {
    const gateway = await new FakeGateway().start();
    gateway.model = () => replies.shift() ?? { text: 'Hello' };
    const session = new GatewaySession('p', {}, null);
    const res = await session.fetch(`${gateway.url}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'auto', messages: [] }) });
    await res.text();
    const asked = gateway.requests.length;
    await gateway.stop();
    return { status: res.status, asked, error: session.error };
  };
  const busy = { status: 503, error: { code: 'overloaded', message: 'Try again in a moment.' } };
  it('is asked again, and the customer notices nothing', async () => expect(await ask([busy])).toEqual({ status: 200, asked: 2, error: null }));
  it('any other refusal is final: it was already tried everywhere', async () => expect(await ask([{ status: 503, error: { code: 'all_providers_unavailable', message: 'x' } }])).toMatchObject({ status: 503, asked: 1, error: { code: 'all_providers_unavailable' } }));
});

describe('customerMessage', () => {
  it('explains 429 and 503 without repeating the gateway text', () => {
    const budget = customerMessage(new GatewayError(429, 'budget_exceeded', 'Team refund-agent used ₹50', 7200));
    expect(budget).toContain('budget');
    expect(budget).toContain('2 hours');
    expect(budget).not.toContain('₹50');
    expect(customerMessage(new GatewayError(429, 'rate_limit_exceeded', 'x', 5))).toContain('5 seconds');
    expect(customerMessage(new GatewayError(503, 'all_providers_unavailable', 'x', null))).toContain('not available');
  });
});

describe('toOtlp', () => {
  it('writes OTLP JSON with exact nanoseconds and typed attributes', () => {
    const o = toOtlp('test', 'a'.repeat(32), [
      { spanId: 'b'.repeat(16), parentSpanId: 'c'.repeat(16), name: 'get_order', startMs: 1_766_000_000_123, endMs: 1_766_000_000_130, attributes: { s: 'x', i: 3, d: 0.5, b: true }, error: 'boom' },
    ]) as { resourceSpans: { scopeSpans: { spans: Record<string, unknown>[] }[] }[] };
    const span = o.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(span).toMatchObject({ parentSpanId: 'c'.repeat(16), startTimeUnixNano: '1766000000123000000', status: { code: 2, message: 'boom' } });
    expect(span?.attributes).toEqual([
      { key: 's', value: { stringValue: 'x' } },
      { key: 'i', value: { intValue: 3 } },
      { key: 'd', value: { doubleValue: 0.5 } },
      { key: 'b', value: { boolValue: true } },
    ]);
  });
});
