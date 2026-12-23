import { type Fields, safeFields } from '@tomato/shared/log';
import { scrub } from '@tomato/shared';
import { type DestinationStream, pino } from 'pino';
import { settings } from './settings.ts';

/**
 * The common log format (packages/shared/src/log.ts), written by pino. No line can carry personal data:
 * every text, in the fields and in the message, passes through the PII detectors on its way out, and
 * request bodies are never logged at all.
 *
 * Lines about one request come from `ctx.log`, which puts its trace_id on each of them.
 */
export const createLogger = (destination?: DestinationStream) =>
  pino(
    {
      level: process.env.LOG_LEVEL ?? 'info',
      base: { service: 'gateway', instance: settings.instanceId },
      timestamp: () => `,"ts":"${new Date().toISOString()}"`,
      formatters: { level: (label) => ({ level: label }), log: (fields) => safeFields(fields as Fields) },
      hooks: {
        logMethod(args, method) {
          // Without a text of ours, pino would copy the error's own message, unchecked.
          if (args.length === 1 && typeof args[0] === 'object') args.push('error');
          method.apply(this, args.map((a) => (typeof a === 'string' ? scrub(a) : a)) as Parameters<typeof method>);
        },
      },
      serializers: { err: (e) => e },
    },
    destination,
  );
export type Logger = ReturnType<typeof createLogger>;
export const log = createLogger();
