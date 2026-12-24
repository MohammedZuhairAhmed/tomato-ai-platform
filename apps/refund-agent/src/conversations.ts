import { randomUUID } from 'node:crypto';
import type { ModelMessage } from './turn.ts';

export interface Conversation {
  id: string;
  /** Set after the first answer: later turns stay on the version the conversation began with. */
  promptVersion: number | null;
  /** The last exchanges, oldest first. Each holds the question, the tool calls with their results, and the answer. */
  exchanges: ModelMessage[][];
  busy: boolean;
  touchedAt: number;
}

/** In memory with a cap and a time limit. A restart loses open chats, which is fine for a demo app. */
export class ConversationStore {
  private readonly map = new Map<string, Conversation>();
  private readonly max: number;
  private readonly ttlMs: number;
  constructor(max = 500, ttlMs = 30 * 60_000) {
    this.max = max;
    this.ttlMs = ttlMs;
  }

  get size(): number {
    return this.map.size;
  }

  create(now = Date.now()): Conversation {
    const c: Conversation = { id: randomUUID(), promptVersion: null, exchanges: [], busy: false, touchedAt: now };
    this.map.set(c.id, c);
    // A Map keeps insertion order and get() re-inserts, so the first entries are the oldest ones.
    for (const [id, old] of this.map) {
      if (this.map.size <= this.max && now - old.touchedAt <= this.ttlMs) break;
      this.map.delete(id);
    }
    return c;
  }

  get(id: string, now = Date.now()): Conversation | undefined {
    const c = this.map.get(id);
    if (!c) return undefined;
    this.map.delete(id);
    if (now - c.touchedAt > this.ttlMs) return undefined;
    c.touchedAt = now;
    this.map.set(id, c);
    return c;
  }

  delete(id: string): void {
    this.map.delete(id);
  }
}
