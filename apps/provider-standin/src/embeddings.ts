import { contentWords, hash, stem, words } from './text.ts';

export const EMBEDDING_DIMS = 1536;
/** Each word switches on this many positions, so two different words almost never look alike. */
const POSITIONS_PER_WORD = 12;

/**
 * Deterministic bag of words: same content words = same vector, whatever the order, the case,
 * the punctuation or the filler words. Meaning is NOT understood (synonyms score low).
 */
export function embed(text: string, dims = EMBEDDING_DIMS): number[] {
  const content = [...new Set(contentWords(text).map(stem))];
  // "What is this?" has only filler words. Fall back to them, a zero vector has no direction.
  const list = content.length > 0 ? content : words(text).length > 0 ? words(text) : [text];
  const v = new Array<number>(EMBEDDING_DIMS).fill(0);
  for (const word of list) {
    for (let i = 0; i < POSITIONS_PER_WORD; i++) {
      const h = hash(word, i + 1);
      const at = h % EMBEDDING_DIMS;
      v[at] = (v[at] ?? 0) + (h & 0x10000 ? 1 : -1);
    }
  }
  return unit(v.slice(0, dims));
}

function unit(v: number[]): number[] {
  const length = Math.hypot(...v);
  if (length === 0) return v.map((_, i) => (i === 0 ? 1 : 0));
  return v.map((x) => x / length);
}

export const cosine = (a: number[], b: number[]): number => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
