import { contentText, normaliseText, sha256 } from '@tomato/shared';
import type { RequestContext } from '../context.ts';
import { settings } from '../settings.ts';

const MAX_TEMPERATURE = 0.3;
/** Below this length one word changes the meaning, so only the same text may match. */
const SHORT_QUESTION = 40;

/** Everything that has to be identical for a stored answer to be reused, besides the question. */
export interface CacheScope {
  epoch: string;
  promptRef: string;
  systemHash: string;
  route: string;
  /** Earlier turns of the conversation. */
  contextHash: string;
  /** max_tokens, response_format, stop and every other setting that shapes an answer. */
  paramsHash: string;
}
export interface CacheKey {
  scope: CacheScope;
  exact: string;
  question: string;
  guardTokens: string;
}

export type CacheSkip = 'chaos' | 'personal-data' | 'cache-off' | 'tools' | 'temperature' | 'attachments' | 'no-question';

/** Why this request must not use the cache, or null when it may. Callers see it as `x-tomato-cache-reason`. */
export function cacheSkip(ctx: Pick<RequestContext, 'req' | 'team' | 'chaos' | 'redaction'>): CacheSkip | null {
  const { req, team } = ctx;
  if (ctx.chaos) return 'chaos';
  if (!team.cache.enabled || team.cache.ttl_s <= 0) return 'cache-off';
  if (ctx.redaction.size > 0) return 'personal-data';
  if (req.tools?.length) return 'tools';
  if (req.temperature == null ? !settings.cacheMissingTemperature : req.temperature > MAX_TEMPERATURE) return 'temperature';
  // Pictures and files are not part of the key, so requests with them are left out.
  if (!req.messages.every((m) => !Array.isArray(m.content) || m.content.every((p) => p.type === 'text'))) return 'attachments';
  const last = req.messages.at(-1);
  return last?.role === 'user' && contentText(last.content).trim() ? null : 'no-question';
}

/** Null when this request must not use the cache. */
export function cacheKey(ctx: RequestContext, epoch: string): CacheKey | null {
  if (cacheSkip(ctx)) return null;
  const { req, team } = ctx;
  const question = contentText(req.messages.at(-1)?.content).trim();

  const isSystem = (r: string) => r === 'system' || r === 'developer';
  const { messages, model: _m, stream: _s, stream_options: _o, user: _u, prompt_id: _p, variables: _v, temperature, ...params } = req;
  const scope: CacheScope = {
    epoch,
    promptRef: ctx.prompt ? `${ctx.prompt.id}@${ctx.prompt.version}` : '',
    systemHash: sha256(JSON.stringify(messages.filter((m) => isSystem(m.role)).map((m) => contentText(m.content)))),
    route: ctx.policyRef ? `${ctx.route}#${ctx.policyRef}` : ctx.route,
    contextHash: sha256(JSON.stringify(messages.slice(0, -1).filter((m) => !isSystem(m.role)))),
    paramsHash: sha256(JSON.stringify({ ...params, temperature: temperature ?? null }, sortKeys)),
  };
  return { scope, exact: sha256(JSON.stringify([team.id, scope, question])), question, guardTokens: guardTokens(question) };
}

/** JSON.stringify replacer: the order in which a client writes its fields must not matter. */
const sortKeys = (_: string, v: unknown): unknown =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v;

/**
 * Words that flip or change an answer while hardly moving the embedding: numbers, negations and
 * opposites. "Is 7 days OK?" and "Is 10 days OK?" are almost the same vector.
 */
const FLIPS = new Set(
  ('no not never without cannot cant dont doesnt isnt arent wont didnt wasnt shouldnt except unless नहीं मत बिना nahi nahin mat bina ' +
    'before after above below over under more less max min maximum minimum increase decrease enable disable on off buy sell open close first last ' +
    'cheapest expensive earliest latest include exclude allow deny accept reject start stop').split(' '),
);

/** Numbers (also ² and ½), signs that carry meaning ("C++" and "C#", "12 + 5" and "12 - 5"), and the words above. */
const TOKENS = /\p{N}+(?:[.,]\p{N}+)*|[\p{L}\p{M}]+|[+*/^=<>%#&|~×÷±√₹$€£¥]|(?<![\p{L}\p{M}])[-−]|[-−](?![\p{L}\p{M}\s])/gu;

export function guardTokens(question: string): string {
  const digits = question.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966));
  const words = digits.toLowerCase().replace(/['’]/g, '').match(TOKENS) ?? [];
  return words.filter((w) => !/^\p{L}/u.test(w) || FLIPS.has(w)).map((w) => w.replaceAll(',', '')).join(' ');
}

/** In code and in indented text one space can matter, so only the exact layer serves those. */
const LAYOUT_MATTERS = /```|\n[ \t]+\S/;

/** The question part of a semantic match, checked again in code after the vector search. */
export function sameMeaningAllowed(key: CacheKey, stored: { question: string; guardTokens: string }): boolean {
  if (stored.guardTokens !== key.guardTokens) return false;
  if (LAYOUT_MATTERS.test(key.question) || LAYOUT_MATTERS.test(stored.question)) return key.question === stored.question;
  const a = normaliseText(key.question);
  const b = normaliseText(stored.question);
  return a === b || (a.length >= SHORT_QUESTION && b.length >= SHORT_QUESTION && !looksAlikeOnly(a, b) && !tradedRoles(a.split(' '), b.split(' ')));
}

/**
 * A general rule and not a longer list of words: a list only knows the pairs that somebody thought of.
 * Two ways to ask for something else that an embedding hardly notices, measured with text-embedding-3-small:
 * words that trade places ("from Mumbai to Nagpur" and "from Nagpur to Mumbai", 0.98), and one word
 * exchanged in the same sentence ("the train to Goa" and "the bus to Goa", 0.94). A real paraphrase differs
 * more, or only moves a part to the front ("for a biryani, which spices do I need"). When this is wrong, the question goes to a model and nothing is lost.
 */
function looksAlikeOnly(a: string, b: string): boolean {
  // Both texts went through normaliseText, so words are separated by one space.
  const [x, y] = [a.split(' '), b.split(' ')];
  if (x.length !== y.length) return false;
  const different = x.flatMap((w, i) => (w === y[i] ? [] : [[w, y[i] as string] as const]));
  if (different.length === 0) return false;
  if (different.length === 1) return !sameWord(...(different[0] as readonly [string, string]));
  const moved = `${a} ${a}`.includes(` ${b} `) || `${a} ${a}`.endsWith(` ${b}`);
  return !moved && x.toSorted().join(' ') === y.toSorted().join(' ');
}
/**
 * "Indians travelling to Japan" and "Japanese travelling to India" (0.94), "send from India to a friend" and
 * "receive in India from a friend" (0.93): both name the same things, but another one of them comes after "from" or "to".
 */
function tradedRoles(x: string[], y: string[]): boolean {
  return ['from', 'to'].some((word) => {
    const [p, q] = [after(word, x), after(word, y)];
    const inBoth = (list: string[], other: string[]): boolean => list.some((v) => other.some((w) => sameStem(v, w)));
    return !inBoth(p, q) && inBoth(p, y) && inBoth(q, x);
  });
}
const ARTICLES = new Set('a an the my your our his her their'.split(' '));
const after = (word: string, words: string[]): string[] =>
  words.flatMap((w, i) => (w === word ? words.slice(i + 1).filter((v) => !ARTICLES.has(v)).slice(0, 1) : [])).map((w) => w.replace(/[^\p{L}\p{M}\p{N}]/gu, ''));
const sameStem = (v: string, w: string): boolean => v === w || (Math.min(v.length, w.length) >= 5 && v.slice(0, 5) === w.slice(0, 5));
/** "vegetable" and "vegetables". */
const sameWord = (v: string, w: string): boolean => Math.min(v.length, w.length) >= 4 && Math.abs(v.length - w.length) <= 2 && (v.startsWith(w) || w.startsWith(v));
