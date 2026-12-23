/** Per-visitor limit for the public page: `max` messages in a window. In memory, one process. */
export class IpLimit {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private readonly max: number;
  private readonly windowMs: number;
  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }

  /** Returns 0 when allowed, otherwise the seconds to wait. */
  take(ip: string, now = Date.now()): number {
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
    const h = this.hits.get(ip);
    if (!h || h.resetAt <= now) {
      this.hits.set(ip, { count: 1, resetAt: now + this.windowMs });
      return 0;
    }
    if (h.count >= this.max) return Math.ceil((h.resetAt - now) / 1000);
    h.count++;
    return 0;
  }
}
