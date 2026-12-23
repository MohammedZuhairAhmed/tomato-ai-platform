import { RE2JS } from 're2js';
import { verhoeffValid } from './verhoeff.ts';

export interface PiiMatch {
  start: number;
  end: number;
  label: string;
  /** Position in the fixed detector order; breaks ties between equally long matches. */
  order: number;
  verified?: boolean;
}

export interface PiiConfig {
  custom: { label: string; pattern: string }[];
  /** Exact strings, or RE2 patterns that must match the whole value. */
  allow: { type: 'exact' | 'pattern'; value: string }[];
  /** Built-in detectors switched off by an admin. */
  disabled: string[];
}
export const DEFAULT_PII: PiiConfig = { custom: [], allow: [], disabled: [] };
export const BUILTIN_LABELS = ['AADHAAR', 'PAN', 'PHONE', 'EMAIL'] as const;
export const MAX_CUSTOM_DETECTORS = 10;
export const MAX_PATTERN_LENGTH = 200;

/**
 * Devanagari, Arabic-Indic and full-width digits become ASCII digits. Each replacement is one
 * UTF-16 unit for one, so match positions stay valid in the original text.
 */
const ZEROS = [0x0966, 0x0660, 0x06f0, 0xff10];
export function foldDigits(s: string): string {
  return s.replace(/[\u0966-\u096f\u0660-\u0669\u06f0-\u06f9\uff10-\uff19]/g, (ch) => {
    const code = ch.charCodeAt(0);
    const zero = ZEROS.find((z) => code >= z && code <= z + 9) as number;
    return String(code - zero);
  });
}

type Finder = (text: string) => Omit<PiiMatch, 'order'>[];

const SEP = '[ \\-\\u00a0\\u2010-\\u2013]?';
/** Between the large groups of a mobile number people also write a dot or two spaces. */
const GAP = '(?:[ \\-\\u00a0\\u2010-\\u2013]{0,2}|\\.)';
// 12 digits, plain or grouped 4-4-4 with one separator style. The lookahead finds overlapping candidates,
// so that a number right before an Aadhaar number cannot hide it.
const AADHAAR = /(?<![\d+])(?=(\d{4}([ \-\u00a0\u2010-\u2013.]{0,2})\d{4}\2\d{4})(?!\d))/g;
const PAN = /(?<![A-Za-z0-9])[A-Z]{5}\d{4}[A-Z](?![A-Za-z0-9])/gi;
// Ways people group a ten-digit mobile number.
const TEN = `[6-9]\\d{4}${GAP}\\d{5}|[6-9]\\d{2}${GAP}\\d{3}${GAP}\\d{4}|[6-9]\\d{3}${SEP}\\d{3}${SEP}\\d{3}|[6-9]\\d{3}${SEP}\\d{2}${SEP}\\d{4}|[6-9]\\d${SEP}\\d{4}${SEP}\\d{4}`;
const PHONE = new RegExp(
  // +91 or 0091 makes the intent explicit, so any ten digits count; otherwise the first must be 6-9.
  `(?<!\\d)(?<!\\d\\.)(?:\\(?(?:\\+|00)91\\)?[ \\-\\u00a0]{0,2}\\d(?:${SEP}\\d){9}|(?:\\(?(?:\\+|00)?91\\)?[ \\-]{0,2}|0)?(?:${TEN}))(?!\\d)`,
  'g',
);

function scan(re: RegExp, text: string, label: string): Omit<PiiMatch, 'order'>[] {
  re.lastIndex = 0;
  return [...text.matchAll(re)].map((m) => ({ start: m.index, end: m.index + m[0].length, label }));
}

const findAadhaar: Finder = (text) =>
  [...text.matchAll(AADHAAR)].flatMap((m): Omit<PiiMatch, 'order'>[] => {
    const value = m[1] as string;
    const start = m.index;
    const end = start + value.length;
    const digits = value.replace(/\D/g, '');
    const found = { start, end, label: 'AADHAAR' };
    if (/^[2-9]/.test(digits) && verhoeffValid(digits)) return [{ ...found, verified: true }];
    // 91 + a mobile number is also twelve digits: leave it to the phone detector.
    if (/^91[6-9]\d{9}$/.test(digits)) return [];
    // Without a valid check digit, three groups must stand alone: a card number has four of them.
    const alone = !/\d[ -]$/.test(text.slice(Math.max(0, start - 2), start)) && !/^[ -]\d/.test(text.slice(end, end + 2));
    return digits.length === value.length || (alone && /^[ \-\u00a0]?$/.test(m[2] as string)) ? [{ ...found, verified: false }] : [];
  });

const LOCAL = /[\p{L}\p{N}._%+'-]/u;
const DOMAIN = /[\p{L}\p{N}.-]/u;
/** Grows outwards from each "@" instead of using one regex, which would be quadratic on long text. */
const findEmail: Finder = (text) => {
  const out: Omit<PiiMatch, 'order'>[] = [];
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    let start = at;
    while (start > 0 && at - start < 64 && LOCAL.test(text[start - 1] as string)) start--;
    let end = at + 1;
    while (end < text.length && end - at < 254 && DOMAIN.test(text[end] as string)) end++;
    while (end > at + 1 && /[.-]/.test(text[end - 1] as string)) end--;
    const domain = text.slice(at + 1, end);
    if (start < at && /^[^.]+(\.[^.]+)*\.\p{L}{2,}$/u.test(domain)) out.push({ start, end, label: 'EMAIL' });
  }
  return out;
};

const HINDI_DIGIT_WORDS = 'शून्य|ज़ीरो|जीरो|एक|दो|तीन|चार|पांच|पाँच|छह|छः|छे|सात|आठ|नौ';
const HINDI_SPOKEN = new RegExp(
  `(?<![\\p{L}\\p{M}])(?:(?:${HINDI_DIGIT_WORDS})[\\s,-]+){9,11}(?:${HINDI_DIGIT_WORDS})(?![\\p{L}\\p{M}])`,
  'gu',
);
/** Ten or more Hindi digit words in a row are a dictated phone number. */
const findPhone: Finder = (text) => [...scan(PHONE, text, 'PHONE'), ...scan(HINDI_SPOKEN, text, 'PHONE')];

const BUILTIN: Record<(typeof BUILTIN_LABELS)[number], Finder> = {
  AADHAAR: findAadhaar,
  PAN: (t) => scan(PAN, t, 'PAN'),
  PHONE: findPhone,
  EMAIL: findEmail,
};

/** Compiles one custom detector; throws with a readable message when RE2 rejects it. */
export function compileCustom(pattern: string): RE2JS {
  if (pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`pattern must be 1 to ${MAX_PATTERN_LENGTH} characters`);
  }
  const re = RE2JS.compile(pattern);
  if (re.matcher('').find()) throw new Error('pattern must not match empty text');
  return re;
}

export class PiiDetector {
  private readonly finders: Finder[] = [];
  private readonly allowExact: Set<string>;
  private readonly allowPatterns: RE2JS[];

  constructor(config: PiiConfig = DEFAULT_PII) {
    for (const label of BUILTIN_LABELS) {
      if (!config.disabled.includes(label)) this.finders.push(BUILTIN[label]);
    }
    for (const c of config.custom) {
      const re = compileCustom(c.pattern);
      this.finders.push((text) => {
        const out: Omit<PiiMatch, 'order'>[] = [];
        const m = re.matcher(text);
        while (m.find()) if (m.end() > m.start()) out.push({ start: m.start(), end: m.end(), label: c.label });
        return out;
      });
    }
    this.allowExact = new Set(config.allow.filter((a) => a.type === 'exact').map((a) => canonical(a.value)));
    this.allowPatterns = config.allow.filter((a) => a.type === 'pattern').map((a) => RE2JS.compile(a.value));
  }

  /** Non-overlapping matches in text order. */
  find(original: string): PiiMatch[] {
    const text = foldDigits(original);
    const all: PiiMatch[] = [];
    this.finders.forEach((finder, order) => {
      for (const m of finder(text)) all.push({ ...m, order });
    });
    if (all.length === 0) return all;
    // Longest first, then detector order; keep a match only if it does not overlap a kept one. A kept
    // match is at least as long, so an overlap always covers one of the two ends. That keeps this linear.
    all.sort((a, b) => b.end - b.start - (a.end - a.start) || a.order - b.order || Number(b.verified ?? false) - Number(a.verified ?? false) || a.start - b.start);
    const taken = new Uint8Array(text.length);
    const kept: PiiMatch[] = [];
    for (const m of all) {
      if (taken[m.start] || taken[m.end - 1]) continue;
      taken.fill(1, m.start, m.end);
      kept.push(m);
    }
    return kept
      .filter((m) => !this.isAllowed(text.slice(m.start, m.end)))
      .sort((a, b) => a.start - b.start);
  }

  private isAllowed(value: string): boolean {
    return this.allowExact.has(canonical(value)) || this.allowPatterns.some((p) => p.matches(value));
  }
}

/** Numbers compare by their digits, so "1800-103" and "1800 103" are the same allow-list entry. */
const canonical = (v: string): string => {
  const t = foldDigits(v).trim();
  return /^[\d\s()+-]+$/.test(t) ? t.replace(/\D/g, '') : t.toLowerCase();
};
