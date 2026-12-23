import { scrub, scrubDeep } from '@tomato/shared';
import { type DestinationStream, pino } from 'pino';

/**
 * Structured logs that cannot carry personal data: every string, in the fields and in the message,
 * passes through the PII detectors on its way out. Request bodies are never logged at all.
 */
/** A failed query names its parameters in the outer message. The cause says what went wrong without them. */
function describeError(e: unknown): { name?: string; message: string; at?: string } {
  if (!(e instanceof Error)) return { message: scrub(String(e)).slice(0, 500) };
  const cause = e.cause instanceof Error ? e.cause : e;
  // Only the places in the code: the first line of a stack repeats the message.
  const at = e.stack?.split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 4).map((l) => l.trim()).join(' < ');
  return { name: cause.name, message: scrub(cause.message).slice(0, 500), ...(at ? { at } : {}) };
}

export const createLogger = (destination?: DestinationStream) =>
  pino(
    {
      level: process.env.LOG_LEVEL ?? 'info',
      base: { service: 'gateway' },
      formatters: {
        // An Error has no enumerable fields, so it goes to its own serializer below instead.
        log: ({ err, ...fields }) => ({ ...scrubDeep(fields), ...(err ? { err } : {}) }),
      },
      hooks: {
        logMethod(args, method) {
          // Without a text of ours, pino would copy the error's own message, unchecked.
          if (args.length === 1 && typeof args[0] === 'object') args.push('error');
          method.apply(this, args.map((a) => (typeof a === 'string' ? scrub(a) : a)) as Parameters<typeof method>);
        },
      },
      serializers: { err: describeError },
    },
    destination,
  );
export const log = createLogger();
