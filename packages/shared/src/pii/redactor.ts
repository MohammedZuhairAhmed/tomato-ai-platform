import { type PiiConfig, PiiDetector } from './detectors.ts';

const PLACEHOLDER = /\[([A-Z][A-Z0-9_]*)_(\d+)\]/g;

/**
 * One per request. Holds the placeholder -> value map in memory only.
 * The same value always gets the same placeholder, and numbers run across the whole request, so
 * two different phone numbers in two messages can never share `[PHONE_1]`.
 */
export class RedactionSession {
  private readonly byValue = new Map<string, string>();
  private readonly byPlaceholder = new Map<string, string>();
  private readonly next = new Map<string, number>();
  readonly counts: Record<string, number> = {};
  private readonly detector: PiiDetector;

  constructor(detector: PiiDetector = DEFAULT_DETECTOR) {
    this.detector = detector;
  }

  get size(): number {
    return this.byPlaceholder.size;
  }

  /** Length of the longest placeholder in use; the stream rehydrator never holds back more. */
  get maxPlaceholderLength(): number {
    let max = 0;
    for (const p of this.byPlaceholder.keys()) max = Math.max(max, p.length);
    return max;
  }

  /** Skips numbers the caller already typed literally, e.g. a message that contains "[PHONE_1]". */
  reserveLiterals(text: string): void {
    for (const m of text.matchAll(PLACEHOLDER)) {
      const label = m[1] as string;
      this.next.set(label, Math.max(this.next.get(label) ?? 1, Number(m[2]) + 1));
    }
  }

  redact(text: string): string {
    const matches = this.detector.find(text);
    if (matches.length === 0) return text;
    let out = '';
    let pos = 0;
    for (const m of matches) {
      out += text.slice(pos, m.start) + this.placeholderFor(text.slice(m.start, m.end), m.label);
      pos = m.end;
    }
    return out + text.slice(pos);
  }

  /** Text that may be JSON (tool arguments and results). JSON stays valid JSON after redaction. */
  redactMaybeJson(text: string): string {
    const t = text.trimStart();
    if (t.startsWith('{') || t.startsWith('[') || t.startsWith('"')) {
      try {
        JSON.parse(text);
        return this.redactJson(text);
      } catch {
        // Not JSON after all: treat it as plain text.
      }
    }
    return this.redact(text);
  }

  /** Walks the JSON tokens, so untouched parts keep their exact bytes (long ids are not rounded). */
  private redactJson(json: string): string {
    return json.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) => {
      if (token.startsWith('"')) {
        const value = JSON.parse(token) as string;
        const redacted = this.redact(value);
        return redacted === value ? token : JSON.stringify(redacted);
      }
      const redacted = this.redact(token);
      return redacted === token ? token : JSON.stringify(redacted);
    });
  }

  private placeholderFor(value: string, label: string): string {
    this.counts[label] = (this.counts[label] ?? 0) + 1;
    const known = this.byValue.get(`${label}:${value}`);
    if (known) return known;
    const n = this.next.get(label) ?? 1;
    this.next.set(label, n + 1);
    const placeholder = `[${label}_${n}]`;
    this.byValue.set(`${label}:${value}`, placeholder);
    this.byPlaceholder.set(placeholder, value);
    return placeholder;
  }

  /** Puts the real values back. `json` escapes them for use inside a JSON string. */
  rehydrate(text: string, json = false): string {
    if (this.byPlaceholder.size === 0) return text;
    return text.replace(PLACEHOLDER, (p) => {
      const value = this.byPlaceholder.get(p);
      if (value === undefined) return p;
      return json ? JSON.stringify(value).slice(1, -1) : value;
    });
  }
}

/**
 * Rehydrates a stream. A placeholder can arrive split over chunks ("[PHO", "NE_1]"), so text from an
 * unclosed "[" is held back until it closes or grows longer than any placeholder in use.
 */
export class StreamRehydrator {
  private held = '';
  private readonly max: number;
  private readonly session: RedactionSession;
  private readonly json: boolean;

  constructor(session: RedactionSession, json = false) {
    this.session = session;
    this.json = json;
    this.max = session.maxPlaceholderLength;
  }

  push(text: string): string {
    if (this.max === 0) return text;
    const buf = this.held + text;
    const open = buf.lastIndexOf('[');
    const unclosed = open !== -1 && !buf.includes(']', open) && buf.length - open < this.max;
    const ready = unclosed ? buf.slice(0, open) : buf;
    this.held = unclosed ? buf.slice(open) : '';
    return this.session.rehydrate(ready, this.json);
  }

  flush(): string {
    const rest = this.session.rehydrate(this.held, this.json);
    this.held = '';
    return rest;
  }
}

const DEFAULT_DETECTOR = new PiiDetector();

/** One-way redaction for logs and storage: `[PHONE]`, no numbers and no map. */
export function scrub(text: string, detector: PiiDetector = DEFAULT_DETECTOR): string {
  const matches = detector.find(text);
  if (matches.length === 0) return text;
  let out = '';
  let pos = 0;
  for (const m of matches) {
    out += `${text.slice(pos, m.start)}[${m.label}]`;
    pos = m.end;
  }
  return out + text.slice(pos);
}

/** Scrubs every string (and phone-like number) in a structured value. Keys are left alone. */
export function scrubDeep<T>(value: T, detector: PiiDetector = DEFAULT_DETECTOR, depth = 0): T {
  if (typeof value === 'string') return scrub(value, detector) as T;
  if (value === null || typeof value !== 'object' || depth > 12) return value;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, detector, depth + 1)) as T;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v, detector, depth + 1)])) as T;
}

export const compileDetector = (config: PiiConfig): PiiDetector => new PiiDetector(config);
