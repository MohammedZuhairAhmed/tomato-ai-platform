/** Small text helpers shared by the fake models and the embeddings. */

/** Characters are counted as Unicode code points, so an emoji or a Hindi letter is not counted twice. */
export const chars = (text: string): string[] => [...text];

/** The documented token rule: ceil(characters / 4). */
export const tokens = (text: string): number => Math.ceil(chars(text).length / 4);

/** Pieces of 4 characters: one streamed piece is one "token". */
export function pieces(text: string): string[] {
  const all = chars(text);
  const out: string[] = [];
  for (let i = 0; i < all.length; i += 4) out.push(all.slice(i, i + 4).join(''));
  return out;
}

const STOP_WORDS = new Set(
  (
    'a an the is are was were be been am do does did can could will would shall should may might must have has had ' +
    'what whats which who whom whose when where why how i me my mine we us our you your yours it its this that these those ' +
    'of to in on at by for from with about into and or so please tell show give explain describe say let know want need like ' +
    'hi hello hey there just some any if then than as also'
  ).split(' '),
);

/** Crude on purpose: it only has to map "refunds", "refunded" and "refunding" to one word. */
export function stem(word: string): string {
  if (word.length <= 3 || /\d/.test(word)) return word;
  let w = word;
  if (w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.endsWith('sses')) w = w.slice(0, -2);
  else if (w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w.endsWith('ing') && w.length > 5) w = w.slice(0, -3);
  else if (w.endsWith('ed') && w.length > 4) w = w.slice(0, -2);
  // "delivering" lost its e, "deliver" never had one, "cache"/"caching" must meet: drop a final e everywhere.
  if (w.endsWith('e') && w.length > 3) w = w.slice(0, -1);
  return w;
}

export function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, '')
    .match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

/** Content words in order, without stop words, not stemmed, no repeats. */
export function contentWords(text: string): string[] {
  return [...new Set(words(text).filter((w) => !STOP_WORDS.has(w)))];
}

export const contentStems = (text: string): Set<string> => new Set(contentWords(text).map(stem));

/** Share of the words of `wanted` that also occur in `text` (0..1). */
export function overlap(wanted: string, text: string): number {
  const want = contentStems(wanted);
  if (want.size === 0) return 0;
  const have = contentStems(text);
  let hit = 0;
  for (const w of want) if (have.has(w)) hit++;
  return hit / want.size;
}

/** The fake models never repeat contact details or PAN / Aadhaar like numbers. Placeholders like [PHONE_1] are not touched. */
export function withoutContactDetails(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '(contact detail)')
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '(contact detail)')
    .replace(/(?<![\w-])\+?\d[\d\s-]{8,}\d(?!\w)/g, '(contact detail)');
}

/** FNV-1a, 32 bit. Stable across runs and machines. */
export function hash(text: string, seed = 0): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // Final mixing, otherwise words that differ in the last letter land close together.
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  h ^= h >>> 12;
  return h >>> 0;
}
