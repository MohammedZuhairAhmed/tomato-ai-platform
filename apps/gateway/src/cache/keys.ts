import { type ChatRequest, contentText, normaliseText, sha256, type TeamConfig } from '@tomato/shared';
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

/** Null when this request must not use the cache. */
export function cacheKey(ctx: RequestContext, epoch: string): CacheKey | null {
  const { req, team } = ctx;
  if (!eligible(req, team) || ctx.chaos || ctx.redaction.size > 0) return null;
  const last = req.messages.at(-1);
  if (last?.role !== 'user') return null;
  const question = contentText(last.content).trim();
  if (!question) return null;

  const isSystem = (r: string) => r === 'system' || r === 'developer';
  const { messages, model: _m, stream: _s, stream_options: _o, user: _u, prompt_id: _p, variables: _v, temperature, ...params } = req;
  const scope: CacheScope = {
    epoch,
    promptRef: ctx.prompt ? `${ctx.prompt.id}@${ctx.prompt.version}` : '',
    systemHash: sha256(JSON.stringify(messages.filter((m) => isSystem(m.role)).map((m) => contentText(m.content)))),
    route: ctx.route,
    contextHash: sha256(JSON.stringify(messages.slice(0, -1).filter((m) => !isSystem(m.role)))),
    paramsHash: sha256(JSON.stringify({ ...params, temperature: temperature ?? null }, sortKeys)),
  };
  return { scope, exact: sha256(JSON.stringify([team.id, scope, question])), question, guardTokens: guardTokens(question) };
}

/** JSON.stringify replacer: the order in which a client writes its fields must not matter. */
const sortKeys = (_: string, v: unknown): unknown =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v;

function eligible(req: ChatRequest, team: TeamConfig): boolean {
  if (!team.cache.enabled || team.cache.ttl_s <= 0 || req.tools?.length) return false;
  if (req.temperature == null ? !settings.cacheMissingTemperature : req.temperature > MAX_TEMPERATURE) return false;
  // Pictures and files are not part of the key, so requests with them are left out.
  return req.messages.every((m) => !Array.isArray(m.content) || m.content.every((p) => p.type === 'text'));
}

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
  return a === b || (a.length >= SHORT_QUESTION && b.length >= SHORT_QUESTION);
}
