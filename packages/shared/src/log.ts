import { hostname } from 'node:os';
import { scrub, scrubDeep } from './pii/redactor.ts';

/**
 * The log format of every service: one JSON object per line, with the same names everywhere.
 *
 *   {"ts":"…","level":"warn","service":"gateway","instance":"gateway-1","msg":"provider call failed","trace_id":"…",…}
 *
 * `trace_id` is the one key that follows a request through all of them. See docs/DEBUGGING.md.
 * The gateway writes the same format through pino, which is faster. The others use createLog below.
 */
export type Level = 'debug' | 'info' | 'warn' | 'error';
export type Fields = Record<string, unknown>;
export type Log = (level: Level, msg: string, fields?: Fields) => void;

const RANK: Record<string, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5, silent: 6 };

/** INSTANCE_ID, or the host name, which is the container id in Docker and the pod name in Kubernetes. */
export const instanceName = (): string => process.env.INSTANCE_ID || hostname();

/**
 * Ids that this platform or a provider makes. They skip the PII detectors: ten digits in the middle of a
 * hex id look like a mobile number, and an id that was changed can no longer be searched for.
 */
const ID_FIELDS = new Set(['trace_id', 'request_id', 'event_id', 'run_id', 'conversation_id', 'provider_request_id']);
const ID = /^[\w-]{1,128}$/;

export const safeFields = (fields: Fields): Fields =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, ID_FIELDS.has(k) && typeof v === 'string' && ID.test(v) ? v : k === 'err' ? errorFields(v) : scrubDeep(v)]));

export function createLog(service: string): Log {
  const base = { service, instance: instanceName() };
  const least = RANK[process.env.LOG_LEVEL ?? 'info'] ?? 2;
  return (level, msg, fields = {}) => {
    if ((RANK[level] ?? 2) < least) return;
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), level, ...base, msg: scrub(msg), ...safeFields(fields) })}\n`);
  };
}

/**
 * The innermost cause of an error, safe to log or store. The database layer wraps errors in one whose
 * text contains the whole query with its parameters, which could be customer data; the cause does not.
 */
export function describeError(e: unknown): string {
  const inner = innermost(e);
  const code = codeOf(inner);
  const text = inner instanceof Error ? inner.message : String(inner);
  return scrub(`${code && !text.includes(code) ? `${code} ` : ''}${text}`.replace(/\s+/g, ' ')).slice(0, 500);
}

/** For the `err` field of a log line. `at` holds only places in the code: the first line of a stack repeats the message. */
export function errorFields(e: unknown): { name?: string; message: string; at?: string } {
  if (!(e instanceof Error)) return { message: describeError(e) };
  const at = e.stack?.split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 4).map((l) => l.trim()).join(' < ');
  return { name: (innermost(e) as Error).name, message: describeError(e), ...(at ? { at } : {}) };
}

function innermost(e: unknown): unknown {
  let inner = e;
  while (inner instanceof Error && inner.cause instanceof Error) inner = inner.cause;
  return inner;
}

export function codeOf(e: unknown): string | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}
