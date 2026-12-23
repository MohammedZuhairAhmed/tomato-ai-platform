import type { ChatMessage, ChatRequest } from '@tomato/shared';
import { describe, expect, it } from 'vitest';
import { classifyClaude, fromClaudeUsage, toClaudeBody, toClaudeMessages, toFinishReason, translateStream } from '../src/providers/anthropic.ts';
import { toClaudeSchema } from '../src/providers/claude-schema.ts';
import { readSse } from '../src/providers/http.ts';
import { ProviderError } from '../src/providers/types.ts';
import { bytes, chat, collect, model } from './helpers.ts';

const haiku = model('claude-haiku-5-5');
const sonnet = model('claude-sonnet-5-6');
const tools = [{ type: 'function' as const, function: { name: 'get_order', description: 'd', parameters: { type: 'object', properties: { id: { type: 'string' } } } } }];
const text = (t: string) => ({ type: 'text', text: t });

describe('request to Claude', () => {
  it('joins system messages, sets a token limit and leaves out sampling settings', () => {
    const body = toClaudeBody(chat('hi', { messages: [{ role: 'system', content: 'A' }, { role: 'user', content: 'hi' }, { role: 'developer', content: 'B' }], temperature: 0.7, stop: 'END' }), haiku, false);
    expect(body).toEqual({
      model: 'claude-haiku-5-5', system: 'A\n\nB', messages: [{ role: 'user', content: [text('hi')] }], max_tokens: 4096, thinking: { type: 'disabled' }, stop_sequences: ['END'],
    });
  });
  it('gives a model that always thinks room for it', () => {
    const body = toClaudeBody(chat('hi', { max_tokens: 100 }), sonnet, false);
    expect(body).toMatchObject({ max_tokens: 2148, output_config: { effort: 'low' } });
    expect(body).not.toHaveProperty('thinking');
  });
  it.each([
    ['auto', { type: 'auto' }],
    ['none', { type: 'none' }],
    ['required', { type: 'any' }],
    [{ type: 'function' as const, function: { name: 'get_order' } }, { type: 'tool', name: 'get_order' }],
  ] as [ChatRequest['tool_choice'], object][])('maps tool_choice %j', (tool_choice, expected) => {
    expect(toClaudeBody(chat('hi', { tools, tool_choice }), haiku, false).tool_choice).toEqual(expected);
  });
  it('asks in words where a model refuses a forced tool call', () => {
    const body = toClaudeBody(chat('hi', { tools, tool_choice: 'required', parallel_tool_calls: false }), sonnet, false);
    expect(body.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(body.system).toMatch(/must answer by calling/);
  });
  it('uses structured outputs, and words when the schema is out of reach', () => {
    const format = (schema: Record<string, unknown>) => ({ response_format: { type: 'json_schema' as const, json_schema: { name: 'x', schema } } });
    expect(toClaudeBody(chat('hi', format({ type: 'object', properties: { a: { type: 'integer', minimum: 1 } } })), haiku, false).output_config).toEqual({
      format: { type: 'json_schema', schema: { type: 'object', properties: { a: { type: 'integer' } }, additionalProperties: false } },
    });
    const fallback = toClaudeBody(chat('hi', format({ type: 'object', not: { required: ['a'] } })), haiku, false);
    expect(fallback).not.toHaveProperty('output_config');
    expect(fallback.system).toMatch(/JSON Schema/);
  });
});

describe('conversation rules of Claude', () => {
  const call = (id: string, args = '{"id":"ORD-1"}') => ({ id, type: 'function' as const, function: { name: 'get_order', arguments: args } });
  it('merges tool results into one user turn, results first', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'a' }, { role: 'user', content: 'b' },
      { role: 'assistant', content: '', tool_calls: [call('call.1'), call('2')] },
      { role: 'tool', tool_call_id: 'call.1', content: 'r1' }, { role: 'tool', tool_call_id: '2', content: '' }, { role: 'user', content: 'thanks' },
    ];
    expect(toClaudeMessages(messages)).toEqual([
      { role: 'user', content: [text('a'), text('b')] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'get_order', input: { id: 'ORD-1' } }, { type: 'tool_use', id: '2', name: 'get_order', input: { id: 'ORD-1' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'r1' }, { type: 'tool_result', tool_use_id: '2', content: '(no output)' }, text('thanks')] },
    ]);
  });
  it('starts and ends with a user turn', () => {
    const roles = toClaudeMessages([{ role: 'assistant', content: 'x' }]).map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'user']);
  });
  it('refuses tool arguments that are not JSON', () => {
    expect(() => toClaudeMessages([{ role: 'assistant', tool_calls: [call('1', '{bad')] }])).toThrow(/not a JSON object/);
  });
  it('converts inline and linked pictures', () => {
    const part = (url: string): ChatMessage => ({ role: 'user', content: [{ type: 'image_url', image_url: { url } }] });
    expect(toClaudeMessages([part('data:image/png;base64,QUJD')])[0]?.content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
    expect(toClaudeMessages([part('https://x/y.png')])[0]?.content[0]).toEqual({ type: 'image', source: { type: 'url', url: 'https://x/y.png' } });
  });
});

describe('schemas for Claude', () => {
  it('drops limits, closes objects and turns nullable types into a choice', () => {
    expect(toClaudeSchema({ type: 'object', properties: { a: { type: ['string', 'null'], maxLength: 5 }, b: { type: 'array', items: { type: 'number', maximum: 3 }, minItems: 2 } }, required: ['a'] })).toEqual({
      type: 'object', additionalProperties: false, required: ['a'],
      properties: { a: { anyOf: [{ type: 'string' }, { type: 'null' }] }, b: { type: 'array', items: { type: 'number' } } },
    });
  });
  it.each([{ type: 'array' }, { type: 'object', properties: { a: { $ref: '#/x' } } }])('returns null for %j', (s) => expect(toClaudeSchema(s)).toBeNull());
});

describe('Claude errors are sorted by cause', () => {
  const err = (type: string, message = 'm', details?: object) => JSON.stringify({ type: 'error', error: { type, message, details } });
  it.each([
    [400, err('invalid_request_error'), 'caller'],
    [400, err('invalid_request_error', 'Your credit balance is too low'), 'no_credit'],
    [401, err('authentication_error'), 'bad_key'],
    [402, err('billing_error'), 'no_credit'],
    [403, err('permission_error'), 'bad_key'],
    [404, err('not_found_error'), 'model_missing'],
    [429, err('rate_limit_error'), 'rate_limited'],
    [429, err('rate_limit_error', 'm', { error_code: 'enforced_spend_limit_reached' }), 'no_credit'],
    [529, err('overloaded_error'), 'unavailable'],
  ])('%i %s is %s', (status, body, kind) => expect(classifyClaude(status, body).kind).toBe(kind));
});

it('adds cached tokens to the input count, as OpenAI does', () => {
  expect(fromClaudeUsage({ input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 7 })).toEqual({
    prompt_tokens: 115, completion_tokens: 7, total_tokens: 122, prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 5 },
  });
});
it.each([['end_turn', 'stop'], ['stop_sequence', 'stop'], ['max_tokens', 'length'], ['tool_use', 'tool_calls'], ['refusal', 'content_filter'], ['model_context_window_exceeded', 'length'], ['new_reason', 'stop']])('finish reason %s is %s', (a, b) => expect(toFinishReason(a)).toBe(b));

describe('stream translation (golden)', () => {
  // A stream in Claude's documented format: thinking, text, and two tool calls.
  const lines = [
    { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 20, cache_read_input_tokens: 5, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'ping' },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Ek मिनट' } },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'a', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"x"' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: ':1}' } },
    { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'toolu_2', name: 'b', input: {} } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 30 } },
    { type: 'message_stop' },
  ];
  const sse = (events: object[]) => events.map((e) => `event: x\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join('');
  const run = (raw: string, size: number) =>
    collect(translateStream((async function* () { for await (const e of readSse(bytes(raw, size))) yield JSON.parse(e.data); })(), 'claude-haiku-5-5'));

  // One byte at a time also splits the Hindi characters and every line ending.
  it.each([1, 7, 100_000])('gives the same OpenAI chunks when the network sends %i bytes at a time', async (size) => {
    const chunks = await run(sse(lines), size);
    expect(chunks.map((c) => c.choices[0]?.delta).filter(Boolean)).toEqual([
      { role: 'assistant', content: '' },
      { content: 'Ek मिनट' },
      { tool_calls: [{ index: 0, id: 'toolu_1', type: 'function', function: { name: 'a', arguments: '' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '{"x"' } }] },
      { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] },
      { tool_calls: [{ index: 1, id: 'toolu_2', type: 'function', function: { name: 'b', arguments: '' } }] },
      {},
    ]);
    expect(chunks.at(-2)?.choices[0]?.finish_reason).toBe('tool_calls');
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 25, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 5 } } });
    expect(new Set(chunks.map((c) => c.id))).toEqual(new Set(['chatcmpl-msg_1']));
  });
  it('fails, and reports the input tokens, when the stream breaks', async () => {
    for (const end of [[], [{ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]]) {
      const e = await run(sse([...lines.slice(0, 7), ...end]), 50).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ProviderError);
      expect((e as ProviderError).detail.usage?.prompt_tokens).toBe(25);
    }
  });
});
