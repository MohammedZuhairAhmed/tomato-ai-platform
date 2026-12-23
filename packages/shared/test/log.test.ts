import { afterEach, expect, it, vi } from 'vitest';
import { incomingTrace, newTraceId } from '../src/ids.ts';
import { createLog, safeFields } from '../src/log.ts';

const written: string[] = [];
const capture = () => vi.spyOn(process.stdout, 'write').mockImplementation((l) => written.push(String(l)) > 0);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  written.length = 0;
});

it('writes one JSON object per line, with the same names in every service', () => {
  capture();
  vi.stubEnv('INSTANCE_ID', 'worker-7');
  createLog('worker')('warn', 'call 9876543210', { trace_id: newTraceId(), note: 'a@b.com', err: new Error('user 98765 43210 failed') });
  expect(written).toHaveLength(1);
  expect(written[0]?.endsWith('}\n')).toBe(true);
  expect(JSON.parse(written[0] as string)).toMatchObject({
    level: 'warn', service: 'worker', instance: 'worker-7', msg: 'call [PHONE]', note: '[EMAIL]', ts: expect.stringMatching(/^\d{4}-.*Z$/), trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
    err: { name: 'Error', message: 'user [PHONE] failed' },
  });
});

it('LOG_LEVEL decides what is written', () => {
  capture();
  createLog('x')('debug', 'hidden');
  vi.stubEnv('LOG_LEVEL', 'debug');
  createLog('x')('debug', 'shown');
  expect(written.map((l) => JSON.parse(l).msg)).toEqual(['shown']);
});

it('never changes an id, even one with ten digits in a row, and still cleans other text under the same name', () => {
  // This id contains what looks like an Indian mobile number.
  const id = 'ab9876543210cdef0123456789abcdef';
  expect(safeFields({ trace_id: id, note: id }).trace_id).toBe(id);
  expect(safeFields({ trace_id: 'mail a@b.com' }).trace_id).toBe('mail [EMAIL]');
});

it('takes the trace id from traceparent, then from x-request-id, and otherwise makes one', () => {
  const trace = 'a'.repeat(32);
  const uuid = '3F2504E0-4F89-41D3-9A0C-0305E82C3301';
  expect(incomingTrace({ traceparent: `00-${trace}-${'b'.repeat(16)}-01`, requestId: uuid })).toEqual({ traceId: trace, parentSpanId: 'b'.repeat(16) });
  expect(incomingTrace({ requestId: uuid })).toEqual({ traceId: '3f2504e04f8941d39a0c0305e82c3301', parentSpanId: null });
  for (const requestId of [undefined, '', 'order-17', '9876543210', '0'.repeat(32)]) expect(incomingTrace({ requestId }).traceId).toMatch(/^0[0-9a-f]{31}$/);
});
