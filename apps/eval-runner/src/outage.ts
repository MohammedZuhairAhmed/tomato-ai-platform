import { setTimeout as sleep } from 'node:timers/promises';
import { codeOf } from '@tomato/shared/log';

const CODES = /^(ECONN|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|08|57P0)/;
const TEXTS = /connection terminated|did not answer|timeout exceeded when trying to connect|connection timeout/i;

/** The database was away, not the run wrong: what is stored is stored, and the rest can be asked again. */
export function isOutage(e: unknown): boolean {
  for (let at = e; at instanceof Error; at = at.cause) if (CODES.test(codeOf(at) ?? '') || TEXTS.test(at.message)) return true;
  return false;
}

/**
 * Tries `run` again after each of the waits while the database is away. An eval run goes on where it stopped,
 * so a short outage only costs the calls that were open.
 */
export async function throughOutages<T>(run: () => Promise<T>, signal: AbortSignal, waitsMs: readonly number[], onWait: (e: unknown, ms: number) => void): Promise<T> {
  for (const ms of waitsMs) {
    try {
      return await run();
    } catch (e) {
      if (signal.aborted || !isOutage(e)) throw e;
      onWait(e, ms);
      await sleep(ms, undefined, { signal }).catch(() => signal.throwIfAborted());
    }
  }
  return run();
}
