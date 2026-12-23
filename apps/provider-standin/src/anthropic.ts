import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { claudeError } from './anthropic-validate.ts';
import type { Ask, Turn } from './brain-types.ts';
import { answer } from './brain.ts';
import type { Fault } from './faults.ts';
import { type Json, isObject } from './json.ts';
import type { CallContext } from './openai.ts';
import { THINKING_TOKENS, fit } from './output.ts';
import type { PromptCache } from './prompt-cache.ts';
import { type ApiError, sendEvents, sendJson } from './reply.ts';
import { checkSignature, sign } from './signature.ts';
import { chars, pieces, tokens } from './text.ts';

const MIN_CACHED_TOKENS = 512;
const newId = (prefix: string): string => `${prefix}01${randomBytes(18).toString('base64url').replace(/[-_]/g, 'x').slice(0, 22)}`;
export const newRequestId = (): string => newId('req_');

/** SDKs on API version 2026-10-21 send the key as a Bearer token, plain HTTP callers use x-api-key. Both work. */
export function claudeKey(headers: IncomingHttpHeaders): string {
  const header = headers['x-api-key'];
  return (typeof header === 'string' && header) || (headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1] ?? '');
}

export const claudeMissingKey = (): ApiError => claudeError(401, 'authentication_error', 'x-api-key header is required');

const TYPES: Record<number, string> = {
  400: 'invalid_request_error', 401: 'authentication_error', 402: 'billing_error', 403: 'permission_error', 404: 'not_found_error', 409: 'conflict_error',
  413: 'request_too_large', 429: 'rate_limit_error', 500: 'api_error', 504: 'timeout_error', 529: 'overloaded_error',
};
const typeFor = (status: number): string => TYPES[status] ?? (status >= 500 ? 'api_error' : 'invalid_request_error');

export function claudeFault(fault: Fault, model: string): ApiError | undefined {
  const retry = { 'retry-after': String(fault.retry_after_s ?? 1) };
  switch (fault.mode) {
    case 'bad_key':
      return claudeError(401, 'authentication_error', 'invalid x-api-key');
    case 'no_credit': {
      const status = fault.status ?? 402;
      // 429 is the monthly spend cap of the usage tier: looks like a rate limit, but waiting does not help.
      if (status === 429) return claudeError(429, 'rate_limit_error', 'You have reached your API usage limits.', {}, { error_code: 'enforced_spend_limit_reached' });
      return claudeError(status, typeFor(status), 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.');
    }
    case 'rate_limit':
      return claudeError(429, 'rate_limit_error', "This request would exceed your organization's rate limit of 50 requests per minute.", {
        ...retry,
        'anthropic-ratelimit-requests-limit': '50',
        'anthropic-ratelimit-requests-remaining': '0',
        'anthropic-ratelimit-requests-reset': new Date(Date.now() + (fault.retry_after_s ?? 1) * 1000).toISOString(),
      });
    case 'model_not_found':
      return claudeError(404, 'not_found_error', `model: ${model}`);
    case 'error': {
      const status = fault.status ?? 500;
      const message = status === 529 ? 'Overloaded' : status >= 500 ? 'Internal server error' : `Simulated error with status ${status}.`;
      return claudeError(status, typeFor(status), message, fault.retry_after_s === undefined ? {} : retry);
    }
    default:
      return undefined;
  }
}

// ---- request -> conversation

const blocks = (content: unknown): Json[] => (typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? (content as Json[]) : []);
const textIn = (content: unknown): string => blocks(content).map((b) => (b.type === 'text' ? String(b.text) : '')).filter(Boolean).join('\n');

export function toAsk(body: Json): Ask {
  const system = [textIn(body.system)];
  const turns: Turn[] = [];
  for (const m of body.messages as Json[]) {
    if (m.role === 'system') {
      system.push(textIn(m.content));
      continue;
    }
    const list = blocks(m.content);
    const turn: Turn = {
      role: m.role as 'user' | 'assistant',
      text: textIn(m.content),
      toolCalls: list.filter((b) => b.type === 'tool_use').map((b) => ({ id: String(b.id), name: String(b.name), args: b.input })),
      toolResults: list.filter((b) => b.type === 'tool_result').map((b) => ({ id: String(b.tool_use_id), text: textIn(b.content), isError: b.is_error === true })),
    };
    const last = turns.at(-1);
    if (last?.role === turn.role) {
      last.text = [last.text, turn.text].filter(Boolean).join('\n');
      last.toolCalls.push(...turn.toolCalls);
      last.toolResults.push(...turn.toolResults);
    } else turns.push(turn);
  }

  const choice = isObject(body.tool_choice) ? body.tool_choice : { type: 'auto' };
  const config = isObject(body.output_config) ? body.output_config : {};
  return {
    system: system.filter(Boolean).join('\n\n'),
    turns,
    tools: ((body.tools ?? []) as Json[]).map((t) => ({ name: String(t.name), description: String(t.description ?? ''), schema: t.input_schema as Json })),
    toolChoice: choice.type === 'any' ? 'required' : choice.type === 'tool' ? { name: String(choice.name) } : choice.type === 'none' ? 'none' : 'auto',
    parallel: choice.disable_parallel_tool_use !== true,
    ...(isObject(config.format) && { schema: config.format.schema as Json }),
  };
}

// ---- thinking blocks that come back

/** Same text = same prefix, whether it was sent as a string or as blocks, with or without cache marks. */
function normalise(b: Json): string {
  if (b.type === 'text') return `text:${b.text}`;
  if (b.type === 'tool_use') return `use:${b.id}:${b.name}:${JSON.stringify(b.input)}`;
  if (b.type === 'tool_result') return `result:${b.tool_use_id}:${textIn(b.content)}`;
  const { cache_control: _mark, ...rest } = b;
  return JSON.stringify(rest);
}
const headOf = (body: Json): string => {
  const tools = ((body.tools ?? []) as Json[]).map(({ cache_control: _mark, ...t }) => t);
  return `${JSON.stringify(tools)}|${blocks(body.system).map((b) => b.text).join('\n')}`;
};

/** Walks the history and checks every thinking block against what stands before it. Returns the whole prefix. */
export function checkThinking(body: Json, key: string): string {
  let prefix = headOf(body);
  (body.messages as Json[]).forEach((m, i) => {
    blocks(m.content).forEach((b, j) => {
      if (b.type === 'thinking') {
        const check = checkSignature(String(b.signature), String(body.model), key, prefix, String(b.thinking));
        const start = `messages.${i}.content.${j}: Invalid \`signature\` in \`thinking\` block`;
        if (check === 'tampered') throw claudeError(400, 'invalid_request_error', start);
        if (check === 'other_conversation') {
          throw claudeError(400, 'invalid_request_error', `${start}. The block is bound to a different conversation. Remove the block, or set \`thinking.block_binding.prefix_mismatch_behavior\` to "drop_block".`);
        }
      } else if (b.type !== 'redacted_thinking') prefix += `|${m.role}:${normalise(b)}`;
    });
  });
  return prefix;
}

// ---- usage

interface Part {
  text: string;
  /** Cache lifetime when a cache mark sits here. */
  ttlMs?: number;
}

function promptParts(body: Json): Part[] {
  const parts: Part[] = [];
  const add = (text: string, control: unknown): void => {
    parts.push({ text, ...(isObject(control) && { ttlMs: control.ttl === '1h' ? 3_600_000 : 300_000 }) });
  };
  for (const { cache_control: mark, ...tool } of (body.tools ?? []) as Json[]) add(JSON.stringify(tool), mark);
  for (const b of blocks(body.system)) add(String(b.text), b.cache_control);
  const config = isObject(body.output_config) ? body.output_config : {};
  if (config.format) add(JSON.stringify(config.format), undefined);
  for (const m of body.messages as Json[]) {
    for (const b of blocks(m.content)) {
      if (b.type === 'text') add(String(b.text), b.cache_control);
      else if (b.type === 'tool_use') add(String(b.name) + JSON.stringify(b.input), b.cache_control);
      else if (b.type === 'tool_result') add(textIn(b.content), b.cache_control);
    }
  }
  // cache_control on the request itself marks the last block.
  const last = parts.at(-1);
  if (last && isObject(body.cache_control)) last.ttlMs ??= body.cache_control.ttl === '1h' ? 3_600_000 : 300_000;
  return parts;
}

/** input_tokens is only what was neither read from nor written to the cache. The three add up to the prompt. */
function inputUsage(body: Json, cache: PromptCache, key: string): Json {
  const parts = promptParts(body);
  const scope = `anthropic ${key} ${body.model}`;
  const total = tokens(parts.map((p) => p.text).join(''));
  let text = '';
  let prefix = '';
  let read = 0;
  let written = 0;
  let ttl = 0;
  const marks: { prefix: string; size: number; ttlMs: number }[] = [];
  for (const part of parts) {
    text += part.text;
    prefix += `${part.text}\u0001`;
    if (part.ttlMs) marks.push({ prefix, size: tokens(text), ttlMs: part.ttlMs });
  }
  const usable = marks.filter((m) => m.size >= MIN_CACHED_TOKENS);
  for (const m of usable) if (cache.has(scope, m.prefix, m.ttlMs)) read = m.size;
  for (const m of usable) {
    if (m.size > read) {
      cache.write(scope, m.prefix, m.ttlMs);
      written = m.size - read;
      ttl = m.ttlMs;
    }
  }
  return {
    input_tokens: total - read - written,
    cache_creation_input_tokens: written,
    cache_read_input_tokens: read,
    cache_creation: { ephemeral_5m_input_tokens: ttl === 300_000 ? written : 0, ephemeral_1h_input_tokens: ttl === 3_600_000 ? written : 0 },
  };
}

// ---- answer

/** Sonnet 5.6 always thinks. Haiku 5.5 thinks from effort "high" on, or on a long question. */
function thinkingFor(body: Json, ask: Ask): number {
  const effort = String((isObject(body.output_config) ? body.output_config.effort : undefined) ?? 'medium');
  const budget = THINKING_TOKENS[effort] ?? 64;
  if (body.model === 'claude-sonnet-5-6') return budget;
  if (isObject(body.thinking) && body.thinking.type === 'disabled') return 0;
  // A forced call starts with the call.
  if (ask.toolChoice === 'required' || typeof ask.toolChoice === 'object') return 0;
  if (effort === 'low') return 0;
  return effort === 'medium' && chars(ask.turns.at(-1)?.text ?? '').length <= 200 ? 0 : budget;
}

export async function claudeMessages({ body, key, res, pace, cache, fault }: CallContext): Promise<void> {
  const prefix = checkThinking(body, key);
  const ask = toAsk(body);
  const reply = answer(ask);
  const isSonnet = body.model === 'claude-sonnet-5-6';
  // Haiku says a word before it calls a tool. With text in front, code that reads content[0] as the call breaks.
  const wasForced = ask.toolChoice === 'required' || typeof ask.toolChoice === 'object';
  if (reply.toolCalls.length > 0 && !isSonnet && !wasForced) reply.text ||= 'Let me look into that.';

  const maxTokens = body.max_tokens as number;
  const stops = (body.stop_sequences ?? []) as string[];
  const hit = stops.map((s) => ({ s, at: reply.text.indexOf(s) })).filter((x) => x.at >= 0).sort((a, b) => a.at - b.at)[0];
  const answered = hit ? { text: reply.text.slice(0, hit.at), toolCalls: [] } : reply;
  const out = fit(answered, thinkingFor(body, ask), maxTokens);

  const content: Json[] = [];
  if (out.thinkingTokens > 0) {
    const shown = isObject(body.thinking) && body.thinking.display === 'summarized' ? 'I read the request and picked the next step.' : '';
    content.push({ type: 'thinking', thinking: shown, signature: sign(String(body.model), key, prefix, shown) });
  }
  if (out.text) content.push({ type: 'text', text: out.text });
  const argTexts = new Map<Json, string>();
  for (const c of out.calls) {
    const whole = !out.cut || c !== out.calls.at(-1);
    const block = { type: 'tool_use', id: newId('toolu_'), name: c.name, input: whole ? JSON.parse(c.args) : {}, caller: { type: 'direct' } };
    argTexts.set(block, c.args);
    content.push(block);
  }

  // Sonnet 5.6 reports an answer that broke the schema with a stop reason of its own. Haiku 5.5 does not.
  const stopReason = out.cut
    ? 'max_tokens'
    : reply.brokenJson && ask.schema && isSonnet
      ? 'schema_enforcement_failed'
      : hit
        ? 'stop_sequence'
        : out.calls.length > 0
          ? 'tool_use'
          : 'end_turn';
  const input = inputUsage(body, cache, key);
  const outputDetails = { thinking_tokens: out.thinkingTokens };
  const usage = { ...input, output_tokens: out.outputTokens, output_tokens_details: outputDetails, server_tool_use: null, service_tier: 'standard', inference_geo: 'global', speed: 'standard' };
  const message = {
    id: newId('msg_'), type: 'message', role: 'assistant', model: body.model, content, stop_reason: stopReason, stop_sequence: hit && !out.cut ? hit.s : null,
    stop_details: null, container: null, diagnostics: null, usage,
  };
  const headers = commonHeaders();
  if (body.stream !== true) {
    sendJson(res, 200, message, headers);
    return;
  }

  const events: string[] = [];
  const push = (data: Json): void => void events.push(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  push({ type: 'message_start', message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1, output_tokens_details: null } } });
  content.forEach((block, index) => {
    const delta = (d: Json): void => push({ type: 'content_block_delta', index, delta: d });
    const empty = block.type === 'thinking' ? { ...block, thinking: '', signature: '' } : block.type === 'text' ? { ...block, text: '' } : { ...block, input: {} };
    push({ type: 'content_block_start', index, content_block: empty });
    if (index === 0) push({ type: 'ping' });
    if (block.type === 'thinking') {
      // With the default display the text stays empty, but one empty delta is still sent.
      delta({ type: 'thinking_delta', thinking: block.thinking });
      delta({ type: 'signature_delta', signature: block.signature });
    } else if (block.type === 'text') {
      for (const text of pieces(String(block.text))) delta({ type: 'text_delta', text });
    } else {
      delta({ type: 'input_json_delta', partial_json: '' });
      for (const partial_json of pieces(argTexts.get(block) ?? '{}')) delta({ type: 'input_json_delta', partial_json });
    }
    push({ type: 'content_block_stop', index });
  });
  push({
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: message.stop_sequence, stop_details: null, container: null },
    // Cumulative totals, the last word on usage.
    usage: { input_tokens: input.input_tokens, cache_creation_input_tokens: input.cache_creation_input_tokens, cache_read_input_tokens: input.cache_read_input_tokens, output_tokens: out.outputTokens, output_tokens_details: outputDetails, server_tool_use: null },
  });
  push({ type: 'message_stop' });

  const midStreamError = `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' }, request_id: headers['request-id'] })}\n\n`;
  await sendEvents(res, events, pace, headers, fault?.mode === 'break_stream' ? 'socket' : fault?.mode === 'stream_error' ? midStreamError : undefined);
}

function commonHeaders(): Record<string, string> {
  return {
    'request-id': newRequestId(),
    'anthropic-organization-id': '00000000-0000-4000-8000-000000000000',
    'anthropic-ratelimit-requests-limit': '50',
    'anthropic-ratelimit-requests-remaining': '49',
    'anthropic-ratelimit-requests-reset': new Date(Date.now() + 1000).toISOString(),
  };
}
