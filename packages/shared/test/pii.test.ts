import { describe, expect, it } from 'vitest';
import { PiiDetector, RedactionSession, StreamRehydrator, scrub, scrubDeep, verhoeffValid } from '../src/index.ts';

const redact = (s: string) => new RedactionSession().redact(s);

describe('Aadhaar', () => {
  it('knows a valid Verhoeff number', () => {
    expect(verhoeffValid('234123412346')).toBe(true);
    expect(verhoeffValid('234123412347')).toBe(false);
  });
  it.each(['1234 5678 9012', '2345-6789-0123', '234123412346', '2341 2341 2346', '123456789012'])('redacts %s', (n) => {
    expect(redact(`my id is ${n}, ok`)).toBe('my id is [AADHAAR_1], ok');
  });
  it.each([
    ['2341 2341 2346 9876543210', '[AADHAAR_1] [PHONE_1]'],
    ['234123412346 987654321012', '[AADHAAR_1] [AADHAAR_2]'],
    ['Aadhaar 2341 2341 2346 2 copies', 'Aadhaar [AADHAAR_1] 2 copies'],
    ['order 1111 2341 2341 2346', 'order 1111 [AADHAAR_1]'],
    ['2341.2341.2346', '[AADHAAR_1]'],
  ])('is found next to other numbers: %s', (text, clean) => expect(redact(text)).toBe(clean));
  it('leaves card-length numbers, timestamps and long ids alone', () => {
    for (const s of ['4111 1111 1111 1111', '1766480000000', 'order 98765432109876', '2026-12-23 16:24:24']) expect(redact(s)).toBe(s);
  });
});

describe('phone', () => {
  it.each([
    '9876543210', '98765 43210', '98765-43210', '+91 98765 43210', '+91-98765-43210', '+919876543210', '919876543210',
    '09876543210', '987-654-3210', '9876 543 210', '(+91) 98765 43210', '+91 12345 67890', '00919876543210', '98765.43210', '98765–43210', '+91 98765  43210', '९८७६५४३२१०', '+९१ ९८७६५ ४३२१०',
  ])('redacts %s', (n) => {
    expect(redact(`call ${n}.`)).toBe('call [PHONE_1].');
  });
  it('redacts ten dictated Hindi digit words', () => {
    expect(redact('मेरा फ़ोन नौ आठ सात छह पांच चार तीन दो एक शून्य है')).toBe('मेरा फ़ोन [PHONE_1] है');
    expect(redact('मुझे दो या तीन दिन चाहिए')).toBe('मुझे दो या तीन दिन चाहिए');
  });
  it('leaves ordinary numbers alone', () => {
    for (const s of ['8 9 10 11 12 13', 'ORD-48213', 'Rs 1,250.00', '1234567890', '12.9876543210', '3.14159'])
      expect(redact(s)).toBe(s);
  });
});

describe('email and PAN', () => {
  it('redacts them', () => {
    expect(redact('Mail asha.rao+x@example.co.in. PAN ABCDE1234F')).toBe('Mail [EMAIL_1]. PAN [PAN_1]');
    expect(redact('pan abcde1234f')).toBe('pan [PAN_1]');
    expect(redact('@handle and a @ b and x@y')).toBe('@handle and a @ b and x@y');
  });
  it('stays linear with very many matches', () => {
    const text = '9876543210,'.repeat(100_000);
    const started = performance.now();
    const s = new RedactionSession();
    expect(s.redact(text).startsWith('[PHONE_1],[PHONE_1],')).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });
  it('stays linear on hostile input', () => {
    const t = performance.now();
    redact('a'.repeat(200_000));
    redact('a@'.repeat(50_000));
    redact('9'.repeat(200_000));
    redact('9 '.repeat(100_000));
    expect(performance.now() - t).toBeLessThan(1500);
  });
});

describe('RedactionSession', () => {
  it('numbers across messages and reuses a placeholder for the same value', () => {
    const s = new RedactionSession();
    expect(s.redact('A 9876543210')).toBe('A [PHONE_1]');
    expect(s.redact('B 9123456789 and 9876543210')).toBe('B [PHONE_2] and [PHONE_1]');
    expect(s.rehydrate('call [PHONE_2], not [PHONE_1] or [PHONE_9]')).toBe('call 9123456789, not 9876543210 or [PHONE_9]');
  });
  it('does not collide with a placeholder the caller typed', () => {
    const s = new RedactionSession();
    s.reserveLiterals('what does [PHONE_1] mean?');
    expect(s.redact('9876543210')).toBe('[PHONE_2]');
  });
  it('keeps tool JSON valid, including bare numbers and long ids', () => {
    const s = new RedactionSession();
    const out = s.redactMaybeJson('{"phone": 9876543210, "id": 12345678901234567890, "n": 1.50, "to": "a@b.com"}');
    expect(out).toBe('{"phone": "[PHONE_1]", "id": 12345678901234567890, "n": 1.50, "to": "[EMAIL_1]"}');
    expect(JSON.parse(out).phone).toBe('[PHONE_1]');
  });
  it('custom detectors run on RE2 and the allow-list exempts values', () => {
    const d = new PiiDetector({
      custom: [{ label: 'EMPLOYEE_ID', pattern: 'EMP-\\d{5}' }],
      allow: [{ type: 'exact', value: '98000 00000' }],
      disabled: ['EMAIL'],
    });
    expect(new RedactionSession(d).redact('EMP-12345 9800000000 9876543210 a@b.com')).toBe(
      '[EMPLOYEE_ID_1] 9800000000 [PHONE_1] a@b.com',
    );
    expect(() => new PiiDetector({ custom: [{ label: 'X', pattern: '(a)\\1' }], allow: [], disabled: [] })).toThrow();
  });
});

describe('StreamRehydrator', () => {
  it('restores a placeholder split at every possible point', () => {
    const s = new RedactionSession();
    s.redact('9876543210');
    const full = 'Calling [PHONE_1] now [not a tag] ok [';
    for (let size = 1; size <= full.length; size++) {
      const r = new StreamRehydrator(s);
      let out = '';
      for (let i = 0; i < full.length; i += size) out += r.push(full.slice(i, i + size));
      expect(out + r.flush()).toBe('Calling 9876543210 now [not a tag] ok [');
    }
  });
});

it('scrub leaves no raw value and no number', () => {
  expect(scrub('a@b.com or 9876543210')).toBe('[EMAIL] or [PHONE]');
  expect(scrubDeep({ a: ['9876543210', { b: 'x@y.in' }], n: 3 })).toEqual({ a: ['[PHONE]', { b: '[EMAIL]' }], n: 3 });
});
