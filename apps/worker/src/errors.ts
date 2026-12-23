import { codeOf } from './log.ts';

/** This one message cannot be processed now, although the services it needs are up. */
export class PoisonError extends Error {}

/** ClickHouse codes that mean "this row is wrong": parse errors, type mismatches, value out of range. */
const CLICKHOUSE_BAD_DATA = new Set(['6', '26', '27', '38', '41', '53', '69', '70', '72', '117', '131', '321']);

/**
 * Decides who is to blame. Only errors that clearly come from the message itself count as poison.
 * Everything else (connection lost, deadlock, disk full, table missing) is treated as an outage: the
 * batch is tried again until it works, because sending good usage events to a dead letter topic
 * would lose money.
 */
export function isPoison(e: unknown): boolean {
  for (let cur: unknown = e; cur instanceof Error; cur = cur.cause) {
    if (cur instanceof PoisonError || cur instanceof RangeError) return true;
    const code = codeOf(cur);
    if (!code) continue;
    // Postgres classes 22 (data exception) and 23 (constraint violation).
    if (/^(22|23)[0-9A-Z]{3}$/.test(code) || CLICKHOUSE_BAD_DATA.has(code)) return true;
  }
  return false;
}
