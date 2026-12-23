import { createHash, randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 128 bits: 48-bit millisecond clock + 80 random bits, i.e. the ULID layout. */
function ulidBytes(now: number): Buffer {
  const buf = randomBytes(16);
  buf.writeUIntBE(now, 0, 6);
  return buf;
}

/** Time-ordered unique id, 26 Crockford base32 characters. */
export function newUlid(now = Date.now()): string {
  let n = BigInt(`0x${ulidBytes(now).toString('hex')}`);
  let out = '';
  for (let i = 0; i < 26; i++) {
    out = CROCKFORD[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
}

/** The same ULID layout written as 32 hex characters, so it is also a valid W3C trace id. */
export function newTraceId(now = Date.now()): string {
  return ulidBytes(now).toString('hex');
}

export function newSpanId(): string {
  return randomBytes(8).toString('hex');
}

const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** Returns the caller's trace id and parent span id, or null when the header is absent or malformed. */
export function parseTraceparent(
  header: string | undefined,
): { traceId: string; parentSpanId: string } | null {
  const m = header ? TRACEPARENT.exec(header.trim().toLowerCase()) : null;
  if (!m?.[1] || !m[2] || /^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null;
  return { traceId: m[1], parentSpanId: m[2] };
}

/**
 * The trace id of a request that arrives from outside, best source first: a W3C `traceparent`, then an
 * `x-request-id` that is a UUID or 32 hex characters (most proxies and Kubernetes ingresses add one),
 * otherwise a new id.
 */
export function incomingTrace(h: { traceparent?: string | undefined; requestId?: string | undefined }): { traceId: string; parentSpanId: string | null } {
  const parent = parseTraceparent(h.traceparent);
  if (parent) return parent;
  const id = h.requestId?.trim().toLowerCase().replaceAll('-', '') ?? '';
  return { traceId: /^[0-9a-f]{32}$/.test(id) && !/^0+$/.test(id) ? id : newTraceId(), parentSpanId: null };
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** `tmt_` + 40 random characters. The raw key is returned to the caller once and never stored. */
export function newApiKey(): { key: string; hash: string; prefix: string } {
  const key = `tmt_${randomBytes(30).toString('base64url')}`;
  return { key, hash: sha256(key), prefix: key.slice(0, 10) };
}
