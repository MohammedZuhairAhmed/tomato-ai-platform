import type { RoleStates } from './health.ts';
import { describeError, log } from './log.ts';
import { metrics } from './metrics.ts';

export interface Role {
  /** Finishes the work in hand, then resolves. */
  stop(): Promise<void>;
}

/** Sleep that ends early when the signal fires, so shutdown never waits for a timer. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
}

export function reportFailure(states: RoleStates, role: string, e: unknown): void {
  const error = describeError(e);
  states.failed(role, error);
  metrics.errors.inc({ role });
  log('warn', 'round failed, trying again', { role, error });
}

/** Runs `round` forever. It returns true when there may be more work, which skips the pause. */
export function startLoop(states: RoleStates, role: string, everyMs: number, round: () => Promise<boolean>): Role {
  const abort = new AbortController();
  states.started(role);
  const done = (async () => {
    let failures = 0;
    while (!abort.signal.aborted) {
      let more = false;
      try {
        more = await round();
        failures = 0;
        states.ok(role);
      } catch (e) {
        failures++;
        reportFailure(states, role, e);
      }
      if (!more) await sleep(failures ? Math.min(5000, 250 * 2 ** failures) : everyMs, abort.signal);
    }
    states.stopped(role);
  })();
  return {
    stop: () => {
      abort.abort();
      return done;
    },
  };
}
