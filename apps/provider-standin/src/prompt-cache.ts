import { createHash } from 'node:crypto';

/** Remembers prompt prefixes that were "written to the provider's cache", with their expiry. */
export class PromptCache {
  private entries = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** `scope` holds key and model: real caches are not shared across them. A hit renews the entry. */
  has(scope: string, prefix: string, ttlMs: number): boolean {
    const id = idOf(scope, prefix);
    const until = this.entries.get(id);
    if (until === undefined || until < this.now()) return false;
    this.entries.set(id, Math.max(until, this.now() + ttlMs));
    return true;
  }

  write(scope: string, prefix: string, ttlMs: number): void {
    // Simple cap, the stand-in may run for days.
    if (this.entries.size >= 5000) this.entries.clear();
    this.entries.set(idOf(scope, prefix), this.now() + ttlMs);
  }

  clear(): void {
    this.entries.clear();
  }
}

const idOf = (scope: string, prefix: string): string => createHash('sha256').update(scope).update('\0').update(prefix).digest('base64');
