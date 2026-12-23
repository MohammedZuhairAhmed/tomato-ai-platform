/**
 * The same rules as the Lua script (token bucket plus a count per minute), in process memory. Used when Redis is down, with the
 * limit divided by the number of gateways, so the total stays bounded.
 */
export class LocalLimiter {
  private readonly state = new Map<string, { tat: number; start: number; count: number }>();

  /** Milliseconds to wait, or 0 when the request may pass. */
  take(id: string, perMinute: number, now = Date.now()): number {
    const burst = Math.max(1, Math.floor(perMinute));
    const interval = 60_000 / burst;
    const s = this.state.get(id);
    const tat = Math.max(s?.tat ?? 0, now);
    const minute = s && now - s.start < 60_000 ? s : { start: now, count: 0 };
    const wait = Math.max(tat - now - (burst - 1) * interval, minute.count >= burst ? minute.start + 60_000 - now : 0);
    if (wait > 0) return wait;
    if (this.state.size > 50_000) for (const [k, v] of this.state) if (now - v.start > 60_000) this.state.delete(k);
    this.state.set(id, { tat: tat + interval, start: minute.start, count: minute.count + 1 });
    return 0;
  }
}

/** Counts what is running right now, by name. */
export class Slots {
  private readonly used = new Map<string, number>();

  tryTake(id: string, max: number): boolean {
    const n = this.used.get(id) ?? 0;
    if (n >= max) return false;
    this.used.set(id, n + 1);
    return true;
  }
  release(id: string): void {
    const n = (this.used.get(id) ?? 1) - 1;
    if (n <= 0) this.used.delete(id);
    else this.used.set(id, n);
  }
  count = (id: string): number => this.used.get(id) ?? 0;
}

/** Retries may add at most a fifth to a provider's traffic, so they cannot turn a slowdown into an outage. */
export class RetryBudget {
  private readonly events = new Map<string, { at: number; retry: boolean }[]>();

  constructor(private readonly opts: { ratio: number; floor: number; windowMs: number }) {}

  private recent(provider: string): { at: number; retry: boolean }[] {
    const from = Date.now() - this.opts.windowMs;
    const list = (this.events.get(provider) ?? []).filter((e) => e.at > from);
    this.events.set(provider, list);
    return list;
  }
  call(provider: string): void {
    this.events.get(provider)?.push({ at: Date.now(), retry: false }) ?? this.events.set(provider, [{ at: Date.now(), retry: false }]);
  }
  /** The floor keeps retries working at low traffic, where a fifth of nothing is nothing. */
  tryRetry(provider: string): boolean {
    const list = this.recent(provider);
    const retries = list.filter((e) => e.retry).length;
    if (retries >= Math.max(this.opts.floor, (list.length - retries) * this.opts.ratio)) return false;
    list.push({ at: Date.now(), retry: true });
    return true;
  }
}
