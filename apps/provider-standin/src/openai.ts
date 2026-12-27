import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { Ask, Turn } from './brain-types.ts';
import { answer } from './brain.ts';
import { embed } from './embeddings.ts';
import type { Fault } from './faults.ts';
import { type Json, isObject, parseJson } from './json.ts';
import { effortOf, openaiError } from './openai-validate.ts';
import { type Output, THINKING_TOKENS, fit } from './output.ts';
import type { Played } from './listed.ts';
import type { PromptCache } from './prompt-cache.ts';
import { type ApiError, type Pace, sendEvents, sendJson } from './reply.ts';
import { chars, hash, pieces, tokens } from './text.ts';

/** Prompts shorter than this are never cached. */
const MIN_CACHED_TOKENS = 1024;
const CACHE_TTL_MS = 30 * 60_000;

const newId = (prefix: string): string => prefix + randomBytes(18).toString('base64url').replace(/[-_]/g, 'x');

export function openaiFault(fault: Fault, model: string, key: string): ApiError | undefined {
  const retry = { 'retry-after': String(fault.retry_after_s ?? 1) };
  switch (fault.mode) {
    case 'bad_key':
      return invalidKey(key);
    case 'no_credit':
      return openaiError(fault.status ?? 429, 'You have run out of credits. Add credits to continue using the API.', { type: 'insufficient_quota', code: 'credit_balance_exhausted' });
    case 'rate_limit':
      return openaiError(429, `Rate limit reached for ${model} on requests per min (RPM): Limit 500, Used 500, Requested 1. Please try again in ${fault.retry_after_s ?? 1}s.`, { type: 'requests', code: 'rate_limit_exceeded' }, {
        ...retry,
        'x-ratelimit-limit-requests': '500',
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': `${fault.retry_after_s ?? 1}s`,
      });
    case 'model_not_found':
      return openaiError(404, `The model \`${model}\` does not exist or you do not have access to it.`, { code: 'model_not_found' });
    case 'error':
      return errorFor(fault.status ?? 500, fault.retry_after_s === undefined ? {} : retry);
    default:
      return undefined;
  }
}

function errorFor(status: number, headers: Record<string, string>): ApiError {
  if (status === 503) return openaiError(503, 'Our servers are currently overloaded. Please try again later.', { type: 'service_unavailable_error', code: 'server_is_overloaded' }, headers);
  if (status >= 500) return openaiError(status, 'The server had an error while processing your request. Sorry about that!', { type: 'server_error' }, headers);
  if (status === 429) return openaiError(429, 'Rate limit reached for requests', { type: 'requests', code: 'rate_limit_exceeded' }, headers);
  return openaiError(status, `Simulated error with status ${status}.`, {}, headers);
}

export const missingKey = (): ApiError =>
  openaiError(401, "You didn't provide an API key. You need to provide your API key in an Authorization header using Bearer auth (i.e. Authorization: Bearer YOUR_KEY).");
export const invalidKey = (key: string): ApiError =>
  openaiError(401, `Incorrect API key provided: ***${key.slice(-4)}. You can find your API key at https://platform.openai.com/account/api-keys.`, { code: 'invalid_api_key' });

// ---- request -> conversation

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => (isObject(p) && typeof p.text === 'string' ? p.text : '')).join('\n');
}

export function toAsk(body: Json): Ask {
  const system: string[] = [];
  const turns: Turn[] = [];
  for (const m of body.messages as Json[]) {
    const text = textOf(m.content);
    if (m.role === 'system' || m.role === 'developer') {
      system.push(text);
      continue;
    }
    if (m.role === 'tool') {
      const result = { id: String(m.tool_call_id), text, isError: false };
      const last = turns.at(-1);
      // Several tool messages in a row answer one assistant turn.
      if (last && last.toolResults.length > 0) last.toolResults.push(result);
      else turns.push({ role: 'user', text: '', toolCalls: [], toolResults: [result] });
      continue;
    }
    const calls = Array.isArray(m.tool_calls) ? (m.tool_calls as Json[]) : [];
    turns.push({
      role: m.role as 'user' | 'assistant',
      text,
      toolCalls: calls.map((c) => ({ id: String(c.id), name: String((c.function as Json).name), args: parseJson(String((c.function as Json).arguments)) })),
      toolResults: [],
    });
  }

  const choice = body.tool_choice;
  const format = isObject(body.response_format) ? body.response_format : {};
  const spec = isObject(format.json_schema) ? format.json_schema : undefined;
  return {
    system: system.join('\n\n'),
    turns,
    tools: ((body.tools ?? []) as Json[]).map((t) => {
      const f = t.function as Json;
      return { name: String(f.name), description: String(f.description ?? ''), schema: isObject(f.parameters) ? f.parameters : {} };
    }),
    toolChoice: isObject(choice) ? { name: String((choice.function as Json).name) } : ((choice as Ask['toolChoice'] | undefined) ?? 'auto'),
    parallel: body.parallel_tool_calls !== false,
    ...(spec && { schema: isObject(spec.schema) ? spec.schema : {} }),
    ...(format.type === 'json_object' && { jsonObject: true }),
  };
}

// ---- usage

/** Everything the model reads, as text. The token count and the prompt cache both use it. */
function promptParts(body: Json): string[] {
  const head = [body.tools, body.response_format].filter((x) => x !== undefined && x !== null).map((x) => JSON.stringify(x)).join('');
  const messages = (body.messages as Json[]).map((m) => {
    const calls = Array.isArray(m.tool_calls) ? (m.tool_calls as Json[]).map((c) => String((c.function as Json).name) + String((c.function as Json).arguments)).join('') : '';
    return textOf(m.content) + calls;
  });
  return [head, ...messages];
}

function usageOf(body: Json, out: Output, cache: PromptCache, key: string): Json {
  const parts = promptParts(body);
  const promptTokens = tokens(parts.join(''));
  const scope = `openai ${key} ${body.model}`;

  // The longest prefix that ends at a message border and was sent before is served from the cache.
  let cached = 0;
  let prefix = '';
  const prefixes = parts.map((part) => (prefix += `${part}\u0001`));
  for (let i = prefixes.length - 1; i >= 0 && cached === 0; i--) {
    const size = tokens(parts.slice(0, i + 1).join(''));
    if (size < MIN_CACHED_TOKENS) break;
    if (cache.has(scope, prefixes[i] as string, CACHE_TTL_MS)) cached = size;
  }
  const writes = promptTokens >= MIN_CACHED_TOKENS && cached < promptTokens;
  if (promptTokens >= MIN_CACHED_TOKENS) for (const p of prefixes) cache.write(scope, p, CACHE_TTL_MS);

  return {
    prompt_tokens: promptTokens,
    completion_tokens: out.outputTokens,
    total_tokens: promptTokens + out.outputTokens,
    prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: writes ? promptTokens - cached : 0, audio_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: out.thinkingTokens, audio_tokens: 0, accepted_prediction_tokens: 0, rejected_prediction_tokens: 0 },
  };
}

// ---- answers

export interface CallContext {
  body: Json;
  key: string;
  res: ServerResponse;
  pace: Pace;
  cache: PromptCache;
  fault?: Fault | undefined;
  /** Plays a server that never says what a call used. */
  noUsage?: boolean;
  /** A company of the list, and how its answer differs. */
  played?: Played | undefined;
}

export async function openaiChat({ body, key, res, pace, cache, fault, noUsage, played }: CallContext): Promise<void> {
  const limit = typeof body.max_completion_tokens === 'number' ? body.max_completion_tokens : 128_000;
  const out = fit(answer(toAsk(body)), played ? played.thinkingTokens : (THINKING_TOKENS[effortOf(body)] ?? 0), limit);
  cutAtStop(out, body.stop);
  const finish = out.cut ? 'length' : out.calls.length > 0 ? 'tool_calls' : 'stop';
  const usage = usageOf(body, out, cache, key);
  const calls = out.calls.map((c) => ({ id: newId('call_'), type: 'function', function: { name: c.name, arguments: c.args } }));
  const base = { id: newId('chatcmpl-'), created: Math.floor(Date.now() / 1000), model: body.model, service_tier: 'default', system_fingerprint: null };
  const headers = commonHeaders();

  if (body.stream !== true) {
    const text = calls.length > 0 && out.text === '' ? null : out.text;
    const content = played?.parts ? [{ type: 'thinking', thinking: [{ type: 'text', text: '…' }] }, { type: 'text', text }] : text;
    const message = { role: 'assistant', content, refusal: null, annotations: [], ...(calls.length > 0 && { tool_calls: calls }) };
    sendJson(res, 200, { ...base, object: 'chat.completion', choices: [{ index: 0, message, logprobs: null, finish_reason: finish }], ...(noUsage ? {} : { usage }) }, headers);
    return;
  }

  const options = isObject(body.stream_options) ? body.stream_options : {};
  const events: string[] = [];
  const push = (choices: unknown[], usageField: unknown = null): void => {
    const chunk = {
      ...base,
      object: 'chat.completion.chunk',
      choices,
      // Without include_usage there is no usage field at all, with it every other chunk says null.
      ...(options.include_usage === true && { usage: usageField }),
      ...(options.include_obfuscation !== false && { obfuscation: 'x'.repeat(1 + (hash(String(events.length)) % 12)) }),
    };
    events.push(`data: ${JSON.stringify(chunk)}\n\n`);
  };
  const delta = (d: Json, finishReason: string | null = null, usageField: unknown = null): void => push([{ index: 0, delta: d, logprobs: null, finish_reason: finishReason }], usageField);

  delta({ role: 'assistant', content: calls.length > 0 && out.text === '' ? null : '', refusal: null });
  for (const piece of pieces(out.text)) delta({ content: piece });
  calls.forEach((c, index) => {
    // Id and name come once, then the arguments in pieces that carry only the index.
    delta({ tool_calls: [{ index, id: c.id, type: 'function', function: { name: c.function.name, arguments: '' } }] });
    for (const piece of pieces(c.function.arguments)) delta({ tool_calls: [{ index, function: { arguments: piece } }] });
  });
  delta({}, finish, played?.usageWithFinish ? usage : null);
  if (options.include_usage === true && !noUsage && !played?.usageWithFinish) push([], usage);
  events.push('data: [DONE]\n\n');

  const midStreamError = `data: ${JSON.stringify({ error: { message: 'The server had an error while processing your request. Sorry about that!', type: 'server_error', param: null, code: null } })}\n\n`;
  await sendEvents(res, events, pace, headers, fault?.mode === 'break_stream' ? 'socket' : fault?.mode === 'stream_error' ? midStreamError : undefined);
}

/** Only for added providers: OpenAI's own models refuse `stop`. */
function cutAtStop(out: Output, stop: unknown): void {
  const at = [stop].flat().flatMap((s) => (typeof s === 'string' && s && out.text.includes(s) ? [out.text.indexOf(s)] : []));
  if (at.length) out.text = out.text.slice(0, Math.min(...at));
}

export function openaiEmbeddings({ body, res }: CallContext): void {
  const input = body.input as string | (string | number | number[])[];
  // A flat list of numbers is ONE input given as tokens, a list of strings is many inputs.
  const inputs = typeof input === 'string' ? [input] : typeof input[0] === 'number' ? [input.join(' ')] : input.map((x) => (Array.isArray(x) ? x.join(' ') : String(x)));
  if (inputs.some((x) => chars(x).length > 8192 * 4)) {
    throw openaiError(400, "Invalid 'input': maximum input length is 8192 tokens.", { param: 'input' });
  }
  const dims = typeof body.dimensions === 'number' ? body.dimensions : undefined;
  const promptTokens = inputs.reduce((sum, x) => sum + tokens(x), 0);
  const data = inputs.map((x, index) => {
    const vector = Float32Array.from(embed(x, dims));
    // The official SDK asks for base64 by default and decodes it itself.
    const embedding = body.encoding_format === 'base64' ? Buffer.from(vector.buffer).toString('base64') : [...vector];
    return { object: 'embedding', index, embedding };
  });
  sendJson(res, 200, { object: 'list', data, model: body.model, usage: { prompt_tokens: promptTokens, total_tokens: promptTokens } }, commonHeaders());
}

export function commonHeaders(): Record<string, string> {
  return {
    'x-request-id': newId('req_'),
    'openai-version': '2020-10-01',
    'openai-processing-ms': '5',
    'x-ratelimit-limit-requests': '500',
    'x-ratelimit-remaining-requests': '499',
    'x-ratelimit-reset-requests': '120ms',
  };
}
