import { scrub } from '@tomato/shared';

/** One JSON object per line. */
export function log(level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, service: 'worker', msg, ...fields }));
}

/**
 * The innermost cause of an error, safe to log or store. The database layer wraps errors in one whose
 * text contains the whole query with its parameters, which could be customer data; the cause does not.
 */
export function describeError(e: unknown): string {
  let inner = e;
  while (inner instanceof Error && inner.cause instanceof Error) inner = inner.cause;
  const code = codeOf(inner);
  const text = inner instanceof Error ? inner.message : String(inner);
  return scrub(`${code ? `${code} ` : ''}${text}`.replace(/\s+/g, ' ')).slice(0, 300);
}

export function codeOf(e: unknown): string | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}
