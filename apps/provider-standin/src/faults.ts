import { type Json, isObject } from './json.ts';

/** `openai`, `anthropic`, or the id of a provider that an admin added. */
export type Provider = string;
export type Route = 'chat' | 'embeddings' | 'models';

export const MODES = ['error', 'timeout', 'slow', 'break_stream', 'stream_error', 'bad_key', 'no_credit', 'rate_limit', 'model_not_found'] as const;
export type Mode = (typeof MODES)[number];

export interface Fault {
  provider: Provider;
  mode: Mode;
  /** HTTP status for `error` and `no_credit`. */
  status?: number;
  /** Calls still to affect. Missing = until reset. */
  count?: number;
  /** Only calls made with exactly this API key. */
  key?: string;
  model?: string;
  route?: Route;
  delay_ms?: number;
  retry_after_s?: number;
}

const FIELDS = new Set(['provider', 'mode', 'status', 'count', 'key', 'model', 'route', 'delay_ms', 'retry_after_s']);

/** Faults that tests switch on. In memory, newest first. */
export class FaultBoard {
  private faults: Fault[] = [];

  /** Returns an error text, or null when the fault was accepted. */
  set(body: unknown): string | null {
    if (!isObject(body)) return 'send a JSON object';
    // A typo such as "retry_after" must not silently test nothing.
    const unknown = Object.keys(body).find((k) => !FIELDS.has(k));
    if (unknown) return `unknown field "${unknown}", use: ${[...FIELDS].join(', ')}`;
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(String(body.provider))) return 'provider must be openai, anthropic, all or the id of an added provider';
    if (body.mode !== 'ok' && !MODES.includes(body.mode as Mode)) return `mode must be ok, ${MODES.join(', ')}`;
    for (const name of ['status', 'count', 'delay_ms', 'retry_after_s']) {
      if (body[name] !== undefined && typeof body[name] !== 'number') return `${name} must be a number`;
    }
    const next = body as Json & { provider: Fault['provider']; mode: Mode | 'ok' };
    this.faults = this.faults.filter((f) => !sameTarget(f, next));
    if (next.mode !== 'ok') this.faults.unshift(next as unknown as Fault);
    return null;
  }

  reset(): void {
    this.faults = [];
  }

  /** Keys are secrets even here: only the end is shown. */
  list(): Fault[] {
    return this.faults.map((f) => (f.key ? { ...f, key: shortKey(f.key) } : f));
  }

  /** Finds the fault for a call and uses up one of its `count`. */
  take(call: { provider: Provider; route: Route; key: string; model: string }): Fault | undefined {
    const fault = this.faults.find(
      (f) =>
        (f.provider === 'all' || f.provider === call.provider) &&
        (f.key === undefined || f.key === call.key) &&
        (f.model === undefined || f.model === call.model) &&
        (f.route === undefined || f.route === call.route),
    );
    if (fault?.count !== undefined) {
      fault.count -= 1;
      if (fault.count <= 0) this.faults = this.faults.filter((f) => f !== fault);
    }
    return fault;
  }
}

/** "ok" for a provider also clears its faults that are limited to a key, model or route. */
function sameTarget(f: Fault, next: Json): boolean {
  const covers = (name: 'key' | 'model' | 'route'): boolean => (next.mode === 'ok' ? next[name] === undefined || next[name] === f[name] : next[name] === f[name]);
  const provider = next.mode === 'ok' && next.provider === 'all' ? true : f.provider === next.provider;
  return provider && covers('key') && covers('model') && covers('route');
}

export const shortKey = (key: string): string => `...${key.slice(-4)}`;
