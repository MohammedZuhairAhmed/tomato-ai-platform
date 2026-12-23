import { log } from '../logger.ts';
import { BREAKER, type BreakerState, keys, type LimiterScripts } from '@tomato/redis';

interface Seen {
  state: BreakerState;
  openedAtS: number;
}

/**
 * Circuit breaker per provider. The state lives in Redis, so all gateways agree. Each gateway looks at
 * a copy that is at most a second old, which keeps the normal case free of network calls.
 *
 *   closed     calls pass. Opens at 5 failures in 30 s if at least half of 8 or more calls failed.
 *   open       calls are refused for 20 s.
 *   half_open  two trial calls pass. One success closes it, one failure opens it again.
 */
export class Breakers {
  private readonly seen = new Map<string, Seen>();
  private readonly local = new Map<string, LocalBreaker>();
  redisUp = true;

  constructor(private readonly scripts: LimiterScripts) {}

  /** Called once a second with the shared state. */
  setSeen(scope: string, state: BreakerState, openedAtS: number): void {
    const before = this.seen.get(scope)?.state ?? 'closed';
    this.seen.set(scope, { state, openedAtS });
    // A chaos test has a breaker of its own, which says nothing about the provider.
    if (state !== before) log[scope.includes(':') ? 'debug' : state === 'open' ? 'error' : 'info']({ provider: scope, from: before, to: state }, 'circuit breaker changed');
  }

  state = (scope: string): BreakerState => (this.redisUp ? (this.seen.get(scope)?.state ?? 'closed') : this.localOf(scope).state);
  openedAtS = (scope: string): number => this.seen.get(scope)?.openedAtS ?? 0;

  /** May this call go out? In half-open this takes one of the trial slots. */
  async acquire(scope: string): Promise<boolean> {
    if (this.redisUp && !scope.includes(':') && this.state(scope) === 'closed') return true;
    try {
      return (await this.scripts.acquire(keys.breaker(scope))) !== 'no';
    } catch {
      return this.localOf(scope).acquire();
    }
  }

  /** Not awaited by requests. */
  report(scope: string, outcome: 'ok' | 'fail'): void {
    this.localOf(scope).report(outcome);
    this.scripts
      .report(keys.breaker(scope), outcome)
      .then((state) => {
        if (state !== this.state(scope)) this.setSeen(scope, state, Math.floor(Date.now() / 1000));
      })
      .catch(() => {});
  }

  private localOf(scope: string): LocalBreaker {
    let b = this.local.get(scope);
    if (!b) {
      if (this.local.size > 5000) this.local.clear();
      b = new LocalBreaker();
      this.local.set(scope, b);
    }
    return b;
  }
}

/** The same rules without Redis, for one gateway. */
export class LocalBreaker {
  state: BreakerState = 'closed';
  private openedAt = 0;
  private probes = 0;
  private calls: { at: number; ok: boolean }[] = [];

  acquire(now = Date.now()): boolean {
    if (this.state === 'closed') return true;
    if (this.state === 'open') {
      if (now - this.openedAt < BREAKER.cooldownS * 1000) return false;
      this.state = 'half_open';
      this.probes = 0;
    }
    if (this.probes >= BREAKER.probes) return false;
    this.probes++;
    return true;
  }

  report(outcome: 'ok' | 'fail', now = Date.now()): void {
    if (this.state === 'half_open') {
      this.state = outcome === 'ok' ? 'closed' : 'open';
      this.openedAt = now;
      this.calls = [];
      return;
    }
    if (this.state === 'open') return;
    this.calls = [...this.calls.filter((c) => now - c.at < BREAKER.windowS * 1000), { at: now, ok: outcome === 'ok' }];
    const failed = this.calls.filter((c) => !c.ok).length;
    if (failed >= BREAKER.minFailures && this.calls.length >= BREAKER.minCalls && failed / this.calls.length >= BREAKER.errorRate) {
      this.state = 'open';
      this.openedAt = now;
      this.calls = [];
    }
  }
}
