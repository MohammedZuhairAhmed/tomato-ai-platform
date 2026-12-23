import type { IncomingHttpHeaders } from 'node:http';
import { type Provider, shortKey } from './faults.ts';

export interface Captured {
  id: number;
  at: string;
  provider: Provider;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  /** Filled in when the answer starts. null = no answer yet (or never, for `timeout`). */
  status: number | null;
  fault: string | null;
}

const KEEP = 500;

/** What really left the gateway, for tests to look at. In memory only. */
export class RequestLog {
  private items: Captured[] = [];
  private nextId = 1;

  add(provider: Provider, path: string, headers: IncomingHttpHeaders, body: unknown): Captured {
    const item: Captured = { id: this.nextId++, at: new Date().toISOString(), provider, path, headers: safeHeaders(headers), body, status: null, fault: null };
    this.items.push(item);
    if (this.items.length > KEEP) this.items.shift();
    return item;
  }

  /** Oldest first, so the newest request is always the last one. */
  list(provider: string | null, limit: number): Captured[] {
    return this.items.filter((i) => !provider || i.provider === provider).slice(-limit);
  }

  clear(): void {
    this.items = [];
  }
}

function safeHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const text = Array.isArray(value) ? value.join(', ') : (value ?? '');
    if (name === 'authorization') out[name] = `${text.split(' ').length > 1 ? `${text.split(' ')[0]} ` : ''}${shortKey(text)}`;
    else out[name] = name === 'x-api-key' ? shortKey(text) : text;
  }
  return out;
}
