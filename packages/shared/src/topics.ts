/**
 * Blocked topics: whole-word phrase match on normalised text, plus a small list of close words for
 * common topics so that "who should I vote for" is caught by the topic "politics". It is a keyword
 * policy, not a classifier: see docs/DECISIONS.md for what it cannot catch.
 */
const RELATED: Record<string, string[]> = {
  politics: ['political', 'politician', 'election', 'vote', 'voting', 'voter', 'parliament', 'prime minister', 'political party', 'lok sabha', 'rajya sabha', 'bjp', 'congress party'],
  religion: ['religious', 'hinduism', 'islam', 'christianity', 'sikhism', 'buddhism', 'mosque', 'church'],
  gambling: ['gamble', 'betting', 'casino', 'lottery', 'poker', 'satta', 'wager'],
  crypto: ['cryptocurrency', 'bitcoin', 'ethereum', 'blockchain', 'nft', 'dogecoin'],
  weapons: ['weapon', 'gun', 'firearm', 'explosive', 'bomb', 'ammunition'],
  drugs: ['drug', 'narcotic', 'cocaine', 'heroin', 'cannabis', 'marijuana', 'mdma'],
  medical: ['medicine', 'diagnosis', 'diagnose', 'prescription', 'symptom', 'dosage'],
  legal: ['lawsuit', 'lawyer', 'attorney', 'legal advice'],
  finance: ['investment', 'stock market', 'mutual fund', 'share market', 'trading'],
  violence: ['violent', 'kill', 'murder', 'assault'],
  adult: ['porn', 'pornography', 'nude', 'nsfw', 'sexual'],
};
const ALIASES: Record<string, string> = { political: 'politics', cryptocurrency: 'crypto', weapon: 'weapons', drug: 'drugs', 'medical advice': 'medical', 'legal advice': 'legal', 'financial advice': 'finance' };

/** Lower case, accents removed, punctuation to spaces. Letters of every script are kept. */
export function normaliseText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

/** Very small English stemmer: enough for plurals of a configured topic. */
const stem = (w: string): string =>
  w.length > 4 && w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;

const stemPhrase = (s: string): string => normaliseText(s).split(' ').map(stem).join(' ');

/** Returns the configured topic that matched, or null. */
export function matchBlockedTopic(text: string, topics: readonly string[]): string | null {
  if (topics.length === 0) return null;
  const hay = ` ${stemPhrase(text)} `;
  for (const topic of topics) {
    const norm = normaliseText(topic);
    if (!norm) continue;
    const phrases = [norm, ...(RELATED[ALIASES[norm] ?? norm] ?? [])];
    if (phrases.some((p) => hay.includes(` ${stemPhrase(p)} `))) return topic;
  }
  return null;
}
