import { toStatus } from '@tomato/db';
import { defaultRateCard, rate, type TraceEvent } from '@tomato/shared';
import { describe, expect, it } from 'vitest';
import { shouldPublish } from '../src/budget/balances.ts';
import { parseLedgerEvent, usageLines } from '../src/budget/ledger.ts';
import { isPoison, PoisonError } from '../src/errors.ts';
import { RoleStates } from '../src/health.ts';
import { describeError } from '../src/log.ts';
import { publishInOrder } from '../src/outbox.ts';
import { parseTraceEvent, scrubTraceEvent } from '../src/traces.ts';
import { parseRoles } from '../src/worker.ts';
import { balance, type OutboxRow, span, summary, usageEvent } from './helpers.ts';

const card = defaultRateCard(90);

describe('usage lines', () => {
  it('makes one line per attempt, priced by the rate card and not by the gateway', () => {
    const e = usageEvent('t', [[1000, 500], [200, 100]], { ts: '2026-12-23T10:00:00Z' });
    const lines = usageLines(e, [card], '2026-12-23');
    expect(lines.map((l) => [l.line, l.amountMc, l.tokens])).toEqual([
      [0, -rate(e.attempts[0]!.usage, 'gpt-6-luna', card), 1500],
      [1, -rate(e.attempts[1]!.usage, 'gpt-6-luna', card), 300],
    ]);
  });
  it('uses the card in force when the call was made', () => {
    const newer = { ...defaultRateCard(180), pricing_version: 'new', effective_from: '2026-12-23T12:00:00.000Z' };
    const purpose = (o: object) => usageLines(usageEvent('t', [[1, 1]], o), [card], '2026-12-23')[0]?.purpose;
    expect([purpose({}), purpose({ purpose: 'eval' }), purpose({ own_cost: 'shadow' })]).toEqual([null, 'eval', 'shadow']);
    const at = (ts: string) => usageLines(usageEvent('t', [[1, 1]], { ts }), [card, newer], '2026-12-23')[0]?.pricingVersion;
    expect(at('2026-12-23T11:59:59Z')).toBe(card.pricing_version);
    expect(at('2026-12-23T12:00:00Z')).toBe('new');
  });
  it('marks an event of a closed day as late, by Indian time', () => {
    const line = (ts: string) => usageLines(usageEvent('t', [[1, 1]], { ts }), [card], '2026-12-23')[0]?.detail;
    expect(line('2026-12-22T18:29:59Z')).toMatchObject({ late: true });
    expect(line('2026-12-22T18:30:00Z')).not.toHaveProperty('late');
  });
  it('refuses to charge zero for a model without a price', () => {
    const e = usageEvent('t');
    e.attempts[0]!.model = 'unheard-of';
    expect(() => usageLines(e, [card], '2026-12-23')).toThrow(PoisonError);
  });
});

describe('parsing usage messages', () => {
  it('rejects bad messages without repeating their content', () => {
    for (const bad of ['call me on 9876543210', '{"kind":"usage","team_id":"9876543210"}', '']) {
      const r = parseLedgerEvent(bad);
      expect(r).toHaveProperty('error');
      expect(JSON.stringify(r)).not.toContain('9876543210');
    }
  });
  it('rejects a bad date and negative token counts', () => {
    expect(parseLedgerEvent(JSON.stringify(usageEvent('t', [[1, 1]], { ts: 'yesterday' })))).toHaveProperty('error');
    expect(parseLedgerEvent(JSON.stringify(usageEvent('t', [[-5000, 1]])))).toHaveProperty('error');
    expect(parseLedgerEvent(JSON.stringify(usageEvent('t')))).toHaveProperty('event');
  });
});

describe('when gateways are told', () => {
  const status = (daily: Parameters<typeof balance>[0]) =>
    toStatus([balance({ limitMc: 1000, ...daily }), balance({ period: 'monthly', periodKey: '2026-12', limitMc: null })])!;
  const before = status({ spentMc: 100 });
  it.each([
    ['nothing changed', status({ spentMc: 100 }), false],
    ['a small spend', status({ spentMc: 200, seq: 2 }), false],
    ['close to the limit', status({ spentMc: 801, seq: 2 }), true],
    ['over the limit', status({ spentMc: 1000, seq: 2 }), true],
    ['a new grant', status({ spentMc: 100, limitMc: 2000, seq: 2 }), true],
    ['a new day', status({ spentMc: 0, periodKey: '2026-12-24', seq: 2 }), true],
  ])('%s -> %s', (_name, after, expected) => expect(shouldPublish(before, after)).toBe(expected));
});

describe('poison or outage', () => {
  const pg = (code: string) => new Error('Failed query', { cause: Object.assign(new Error('x'), { code }) });
  it.each([
    [new PoisonError('unknown team'), true],
    [pg('22P02'), true],
    [pg('23502'), true],
    [pg('57P01'), false],
    [pg('40P01'), false],
    [pg('42P01'), false],
    [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), false],
    [new Error('timeout exceeded when trying to connect'), false],
  ])('%s -> %s', (e, expected) => expect(isPoison(e)).toBe(expected));
  it('describes the cause, not the query with its parameters', () => {
    const e = new Error('Failed query: insert ... params: asha@example.com', { cause: new Error('bad value 9876543210') });
    expect(describeError(e)).toBe('bad value [PHONE]');
  });
});

describe('outbox order', () => {
  const row = (id: number, key: string) => ({ id, key, topic: 'x', payload: {} }) as OutboxRow;
  it('stops a key at its first failure and lets other keys through', async () => {
    const tried: number[] = [];
    const { sent, failure } = await publishInOrder([row(1, 'a'), row(2, 'b'), row(3, 'a'), row(4, 'b')], async (r) => {
      tried.push(r.id);
      if (r.id === 1) throw new Error('no ack');
    });
    expect(tried).not.toContain(3);
    expect(sent.sort()).toEqual([2, 4]);
    expect(failure?.message).toBe('no ack');
  });
});

describe('trace scrubbing', () => {
  const traceId = '98765432109876543210abcdefabcdef';
  const event = (spans: TraceEvent['spans']): TraceEvent => ({ schema_version: 1, event_id: 'e', summary: summary('t', { user: 'asha@example.com' }), spans });
  it('scrubs what users control and keeps ids', () => {
    const s = span({
      service: 'refund-agent', trace_id: traceId, name: 'call 9876543210',
      attributes: { note: 'mail asha@example.com', phone: 9876543210, linked_trace: traceId, tokens: 42 },
      payload: { input: 'PAN ABCDE1234F', output: null, truncated: false },
    });
    const out = scrubTraceEvent(event([s]));
    expect(out.summary?.user).toBe('[EMAIL]');
    expect(out.spans[0]).toMatchObject({
      trace_id: traceId, span_id: s.span_id, name: 'call [PHONE]',
      attributes: { note: 'mail [EMAIL]', phone: '[PHONE]', linked_trace: traceId, tokens: 42 },
      payload: { input: 'PAN [PAN]', output: null, truncated: false },
    });
  });
  it("leaves the gateway's own span names and counters alone", () => {
    const s = span({ name: 'step 9876543210', attributes: { cost_mc: 9876543210 } });
    expect(scrubTraceEvent(event([s])).spans[0]).toMatchObject({ name: s.name, attributes: s.attributes });
  });
  it('rejects timestamps that would create old or future partitions', () => {
    const at = (start_ms: number) => parseTraceEvent(JSON.stringify({ ...event([span({ start_ms })]) }), Date.now());
    expect(at(Date.now())).toHaveProperty('event');
    expect(at(0)).toHaveProperty('error');
    expect(at(1e20)).toHaveProperty('error');
  });
});

describe('roles and health', () => {
  it('reads WORKER_ROLES', () => {
    expect(parseRoles('outbox, budget')).toEqual(['outbox', 'budget']);
    expect(() => parseRoles('outbox,bugdet')).toThrow(/bugdet/);
    expect(() => parseRoles(' ')).toThrow();
  });
  it('stays healthy while waiting for another service, unhealthy once a role stops', () => {
    const s = new RoleStates();
    s.started('outbox');
    expect(s.report()).toMatchObject({ healthy: true, status: 'ok' });
    s.failed('outbox', 'Kafka is not connected');
    expect(s.report()).toMatchObject({ healthy: true, status: 'degraded' });
    s.ok('outbox');
    expect(s.report().status).toBe('ok');
    s.stopped('outbox');
    expect(s.report().healthy).toBe(false);
  });
});

describe('shadow results', () => {
  const shadow = (ts: string, answer = 'x') => ({
    ts, test_id: 's', team_id: 't', trace_id: 'a', span_id: 'b', stream: false, real_provider: 'p', real_model: 'm', shadow_provider: 'q', shadow_model: 'n', outcome: 'ok' as const, reason: '', real_ms: 1, shadow_ms: 1,
    real_tokens_in: 1, real_tokens_out: 1, shadow_tokens_in: 1, shadow_tokens_out: 1, real_cost_mc: 1, shadow_cost_mc: 1, real_json_valid: null, shadow_json_valid: null, same_tools: null, answer,
  });
  const event = (ts: string, answer?: string): TraceEvent => ({ schema_version: 1, event_id: 'e', summary: null, spans: [], shadow: shadow(ts, answer) });
  const now = Date.now();
  it('one wrong date is refused, so that it cannot block a whole batch', () => {
    expect(parseTraceEvent(JSON.stringify(event(new Date(now).toISOString())), now)).toHaveProperty('event');
    for (const ts of ['1999-01-01T00:00:00Z', 'yesterday']) expect(parseTraceEvent(JSON.stringify(event(ts)), now), ts).toHaveProperty('error');
  });
  it('the answer is cleaned once more', () => {
    expect(JSON.stringify(scrubTraceEvent(event(new Date(now).toISOString(), 'call 9876543210')))).not.toContain('9876543210');
  });
  it('an event of an older gateway has no such part', () => {
    const { shadow: _s, ...old } = event('');
    expect(parseTraceEvent(JSON.stringify(old), now)).toHaveProperty('event');
  });
});
