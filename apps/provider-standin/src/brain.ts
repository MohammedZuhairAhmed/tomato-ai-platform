import type { Answer, Ask, Tool } from './brain-types.ts';
import { lastUserText } from './brain-types.ts';
import { type Pick, generate } from './generate.ts';
import { type Json, isObject, parseJson } from './json.ts';
import { CHECK_FIRST, type Decision, isRefundAgent, mustCheckFirst, refundStep, thresholdOf } from './refund.ts';
import { isTriage, triage } from './triage.ts';
import { contentWords, hash, overlap, stem, withoutContactDetails, words } from './text.ts';

export { CHECK_FIRST };

/** The fake model. Same input, same answer. README.md lists the rules. */
export function answer(ask: Ask): Answer {
  const { text, toolCalls, ...rest } = think(ask);
  return { ...rest, toolCalls, text: withoutContactDetails(text) };
}

function think(ask: Ask): Answer {
  if (ask.system.includes('You are grading')) return grade(ask);
  if (isTriage(ask) && ask.tools.length === 0 && !ask.schema) return { text: triage(ask), toolCalls: [] };

  let decision: Decision | undefined;
  let plain: string | undefined;
  if (isRefundAgent(ask) && !isForced(ask)) {
    const step = refundStep(ask);
    if (step.toolCalls.length > 0) return step;
    decision = step.decision;
    plain = step.text;
  } else {
    const calls = genericToolCalls(ask);
    if (calls.length > 0) return { text: '', toolCalls: calls };
  }
  plain ??= summariseToolResults(ask) ?? chat(lastUserText(ask));

  if (ask.schema) return jsonAnswer(ask, ask.schema, plain, decision);
  // Claude has no JSON mode, so clients ask for it in the system prompt, and models follow that.
  if (ask.jsonObject || /one valid JSON object|one JSON value/i.test(ask.system)) return withMarkers(ask, JSON.stringify({ answer: plain }));
  return { text: plain, toolCalls: [] };
}

// ---- general chat

const TOPICS: [RegExp, string][] = [
  [/refund|money back/, 'Refunds go back to the original payment method, usually within 5 to 7 working days.'],
  [/deliver|late|arriv|track/, 'You can follow the delivery live on the order page, and support can help when it is late.'],
  [/cancel/, 'An order can be cancelled for free until the restaurant accepts it.'],
  [/coupon|offer|discount|promo/, 'Offers are applied at checkout, one per order.'],
  [/restaurant|menu|dish|food|recipe|pizza|biryani/, 'A good choice depends on taste, budget and how far away the kitchen is.'],
  [/pay|upi|card|wallet/, 'UPI, cards and wallets all work at checkout.'],
];
const OPENERS = ['Here is a short answer about', 'In short, on', 'Quick answer on', 'Here is what matters about'];

export function chat(question: string): string {
  const placeholders = question.match(/\[[A-Z]+(?:_[A-Z]+)*_\d+\]/g) ?? [];
  const cleaned = withoutContactDetails(question).replace(/\[[A-Z_]+\d+\]|\(contact detail\)/g, ' ');
  const wanted = Number(cleaned.match(/\b(\d{2,4})\s+words\b/i)?.[1] ?? 0);
  // All content words are kept, so that two different questions cannot get the same answer.
  const keywords = contentWords(cleaned).filter((w) => !/^\d{6,}$/.test(w)).slice(0, 40);
  if (keywords.length === 0) return 'Hello! How can I help you today?';

  const opener = OPENERS[hash(keywords.join(' ')) % OPENERS.length];
  const topic = TOPICS.find(([pattern]) => pattern.test(cleaned.toLowerCase()))?.[1] ?? 'Start with the basics, then check the details that apply to your case.';
  let text = `${opener} ${keywords.join(', ')}: ${topic}`;
  if (placeholders.length > 0) text += ` I have noted ${[...new Set(placeholders)].join(' and ')}.`;
  // "Write 500 words about ..." gives long streams for load tests.
  for (let i = 0; wanted > 0 && words(text).length < Math.min(wanted, 5000); i++) text += ` Point ${i + 1}: think about ${keywords[i % keywords.length]}.`;
  return text;
}

// ---- tools other than the refund set

const FILLER_IN_NAMES = new Set(['get', 'set', 'the', 'for', 'and', 'fetch', 'list', 'find', 'run', 'do', 'tool', 'by', 'of']);
const wordsOfName = (name: string): string[] =>
  words(name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ')).filter((w) => !FILLER_IN_NAMES.has(w));

const isForced = (ask: Ask): boolean => ask.toolChoice === 'required' || typeof ask.toolChoice === 'object';

function genericToolCalls(ask: Ask): Answer['toolCalls'] {
  if (ask.toolChoice === 'none' || ask.tools.length === 0) return [];
  const message = lastUserText(ask);
  const asCall = (tool: Tool): Answer['toolCalls'][number] => ({ name: tool.name, args: argsFor(tool, message) });

  if (typeof ask.toolChoice === 'object') {
    const { name } = ask.toolChoice;
    return ask.tools.filter((t) => t.name === name).slice(0, 1).map(asCall);
  }
  const said = new Set(words(message).map(stem));
  const match = ask.tools.find((t) => wordsOfName(t.name).some((w) => said.has(stem(w))));
  if (ask.toolChoice === 'required') return [match ?? (ask.tools[0] as Tool)].map(asCall);
  // The results of the last call are in: answer, do not ask again.
  const answered = ask.turns.at(-1)?.toolResults.length;
  return match && !answered ? [asCall(match)] : [];
}

function argsFor(tool: Tool, message: string): Json {
  const value = generate(tool.schema, (name, schema) => {
    if (Array.isArray(schema.enum)) return bestOf(schema.enum, message);
    if (schema.type === 'number' || schema.type === 'integer') return Number(message.match(/\d+(\.\d+)?/)?.[0] ?? Number.NaN) || undefined;
    if (/order/.test(name)) return message.match(/\bORD-\d+\b/i)?.[0].toUpperCase() ?? message;
    // "weather in New Delhi today" -> "New Delhi"
    const named = message.match(/\b(?:in|for|of|about|to|from|near)\s+((?:\p{Lu}[\p{L}\p{M}-]*\s?)+)/u)?.[1];
    return named?.trim() ?? message.trim();
  });
  return isObject(value) ? value : {};
}

function summariseToolResults(ask: Ask): string | undefined {
  const results = ask.turns.at(-1)?.toolResults ?? [];
  if (results.length === 0) return undefined;
  const facts = results.map((r) => {
    const data = parseJson(r.text);
    if (r.isError) return `the tool reported a problem: ${r.text}`;
    if (!isObject(data)) return r.text;
    return Object.entries(data).filter(([, v]) => typeof v !== 'object').map(([k, v]) => `${k.replaceAll('_', ' ')}: ${v}`).join(', ');
  });
  return `Here is what I found. ${facts.join('; ')}.`.slice(0, 1200);
}

// ---- JSON output

function bestOf(options: unknown[], text: string): unknown {
  let best = options[0];
  let bestScore = 0;
  for (const option of options) {
    const score = overlap(String(option).replaceAll('_', ' '), text);
    if (score > bestScore) [best, bestScore] = [option, score];
  }
  return best;
}

const DECISIONS = ['eligible', 'not_eligible', 'escalate', 'ask_for_order_id'];

function jsonAnswer(ask: Ask, schema: Json, plain: string, decision: Decision | undefined): Answer {
  const message = lastUserText(ask);
  const pick: Pick = (name, at) => {
    if (Array.isArray(at.enum)) {
      const isRefundLabel = at.enum.some((v) => DECISIONS.includes(String(v)));
      return isRefundLabel ? (decision ?? decideFromText(ask)) : bestOf(at.enum, message);
    }
    if (at.type === 'number' || at.type === 'integer') {
      return /amount|price|total/.test(name) ? Number(message.match(/(?:₹|rs\.?|inr)\s*([\d,]+)/i)?.[1]?.replaceAll(',', '') ?? 0) : undefined;
    }
    if (/order_?id/i.test(name)) return message.match(/\bORD-\d+\b/i)?.[0].toUpperCase();
    if (/answer|reason|message|summary|text|reply|explanation|description|content/i.test(name)) return withoutContactDetails(plain);
    return undefined;
  };
  return withMarkers(ask, JSON.stringify(generate(schema, pick)));
}

/**
 * One-shot evals put the order's facts in the message and ask for a decision label.
 * Without the "always check" sentence in the prompt the refund window is ignored, as in the tool loop.
 */
export function decideFromText(ask: Ask): Decision {
  const message = ask.turns.filter((t) => t.role === 'user').map((t) => t.text).join('\n');
  if (!/\bORD-\d+\b/i.test(message)) return 'ask_for_order_id';
  const amount = Number(message.match(/(?:₹|rs\.?|inr)\s*([\d,]+)/i)?.[1]?.replaceAll(',', '') ?? 0);
  const threshold = thresholdOf(ask.system);
  const days = Number(message.match(/(\d+)\s+days?\s+(?:ago|back|after)/i)?.[1] ?? 0);
  const windowDays = Number(ask.system.match(/(\d+)[\s-]+days?/i)?.[1] ?? Number.POSITIVE_INFINITY);
  const closed = days > windowDays || /already refunded|cancelled|not (yet )?delivered|in transit/i.test(message);
  if (mustCheckFirst(ask.system) && closed) return 'not_eligible';
  return threshold !== undefined && amount > threshold ? 'escalate' : 'eligible';
}

const FEEDBACK = /validation|not valid|invalid|(did|does|do)( not|n't) (match|follow|satisfy|conform)|schema error|must have required|fix (the|your)/i;

/** [[bad-json-once]] and [[bad-json-always]] make the answer unparsable, to test repair. */
function withMarkers(ask: Ask, json: string): Answer {
  const all = [ask.system, ...ask.turns.filter((t) => t.role !== 'assistant').map((t) => t.text)];
  const always = all.some((t) => t.includes('[[bad-json-always]]'));
  const once = all.some((t) => t.includes('[[bad-json-once]]'));
  // The feedback must follow the marker: the first request may itself talk about valid JSON.
  const toldOff = all.some((t) => FEEDBACK.test(t.includes('[[bad-json-once]]') ? (t.split('[[bad-json-once]]').at(-1) ?? '') : t));
  if (!always && !(once && !toldOff)) return { text: json, toolCalls: [] };
  // Cut in the middle: invalid whatever the schema allows.
  return { text: json.slice(0, Math.max(1, Math.floor(json.length * 0.6))), toolCalls: [], brokenJson: true };
}

// ---- judge

/** Text behind "Expected ...:" or inside <expected>...</expected>, up to the next label. */
function section(text: string, label: RegExp): string | undefined {
  const tag = text.match(new RegExp(`<((?:\\w+_)?(?:${label.source})\\w*)>([\\s\\S]*?)</\\1>`, 'i'))?.[2];
  if (tag) return tag;
  const start = text.match(new RegExp(`^[#*\\s]*(?:the )?(?:\\w+[ _])?(?:${label.source})[^:\\n]{0,40}:[*\\s]*`, 'im'));
  if (start?.index === undefined) return undefined;
  const rest = text.slice(start.index + start[0].length);
  const next = rest.search(/^[#*\s]*[A-Za-z][\w ]{2,40}:/m);
  return next > 0 ? rest.slice(0, next) : rest;
}

/** Low, because a rubric describes an answer in other words than the answer itself uses. */
const PASS_SHARE = 0.3;
const GRADER_WORDS = /\b(the )?(answers?|must|because|without|politely|kindly|says?|saying|should)\b/gi;

function grade(ask: Ask): Answer {
  const text = lastUserText(ask);
  const expected = section(text, /expected|reference|rubric|criteria/)?.replace(GRADER_WORDS, ' ');
  const actual = section(text, /answer|output|response|actual|candidate|reply/);
  // Without two labelled parts there is nothing to compare; an empty answer must not pass.
  const score = expected !== undefined && actual !== undefined ? overlap(expected, actual) : text.trim() ? PASS_SHARE : 0;
  const pass = score >= PASS_SHARE;
  const reason = `${Math.round(score * 100)}% of the expected key words are in the answer.`;
  if (!ask.schema) return withMarkers(ask, JSON.stringify({ pass, score: Number(score.toFixed(2)), reason }));

  const pick: Pick = (name, at) => {
    if (Array.isArray(at.enum)) {
      const good = /^(pass(ed)?|yes|correct|good|true)$/i;
      const bad = /^(fail(ed)?|no|incorrect|wrong|bad|false)$/i;
      return at.enum.find((v) => (pass ? good : bad).test(String(v)));
    }
    if (at.type === 'boolean') return pass;
    if (at.type === 'number') return Number(score.toFixed(2));
    if (at.type === 'integer') return Math.round(score * (typeof at.maximum === 'number' ? at.maximum : 5));
    return /reason|explanation|comment|why/i.test(name) ? reason : undefined;
  };
  return withMarkers(ask, JSON.stringify(generate(ask.schema, pick)));
}
