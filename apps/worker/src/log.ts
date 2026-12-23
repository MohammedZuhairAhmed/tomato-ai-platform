import { createLog } from '@tomato/shared/log';

export { codeOf, describeError } from '@tomato/shared/log';
export const log = createLog('worker');

/** For log lines about a message that may not even be valid JSON. */
export function traceIdOf(value: string): string | undefined {
  return /"trace_id":"([0-9a-f]{32})"/.exec(value)?.[1];
}
