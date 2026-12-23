import OpenAI from 'openai';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cosine } from '../src/embeddings.ts';
import { tokens } from '../src/text.ts';
import { REFUND_SCHEMAS, type Standin, openaiTools, startStandin } from './helpers.ts';

let standin: Standin;
beforeAll(async () => void (standin = await startStandin()));
afterAll(() => standin.stop());
beforeEach(() => standin.reset());

const model = 'gpt-6-luna';
const hi = [{ role: 'user' as const, content: 'How do I track my delivery?' }];
const V2 = 'Always call check_refund_eligibility before issue_refund.';

describe('chat completions with the official SDK', () => {
  it('answers, and counts tokens by the documented rule', async () => {
    const r = await standin.openai().chat.completions.create({ model, messages: hi, reasoning_effort: 'none' });
    const text = r.choices[0]?.message.content ?? '';
    expect(r.object).toBe('chat.completion');
    expect(r.choices[0]?.finish_reason).toBe('stop');
    expect(text).toContain('track');
    expect(r.usage).toMatchObject({ prompt_tokens: tokens(hi[0]?.content ?? ''), completion_tokens: tokens(text) });
  });

  it('streams the same answer and usage, in a last chunk without choices', async () => {
    const client = standin.openai();
    const whole = await client.chat.completions.create({ model, messages: hi });
    const chunks: OpenAI.ChatCompletionChunk[] = [];
    for await (const c of await client.chat.completions.create({ model, messages: hi, stream: true, stream_options: { include_usage: true } })) chunks.push(c);
    expect(chunks.map((c) => c.choices[0]?.delta.content ?? '').join('')).toBe(whole.choices[0]?.message.content);
    expect(chunks[0]?.choices[0]?.delta.role).toBe('assistant');
    expect(chunks.at(-1)?.choices).toEqual([]);
    expect(chunks.at(-1)?.usage).toEqual(whole.usage);
    expect(chunks.at(-2)?.choices[0]?.finish_reason).toBe('stop');
    expect(chunks.slice(0, -1).every((c) => c.usage === null)).toBe(true);
    expect(new Set(chunks.map((c) => c.id)).size).toBe(1);
  });

  it('sends no usage in a stream unless asked', async () => {
    for await (const c of await standin.openai().chat.completions.create({ model, messages: hi, stream: true })) expect(c).not.toHaveProperty('usage');
  });

  it('hides reasoning in the token count, and a small limit can leave no text', async () => {
    const r = await standin.openai().chat.completions.create({ model, messages: hi, max_completion_tokens: 20 });
    expect(r.usage?.completion_tokens_details?.reasoning_tokens).toBe(20);
    expect(r.choices[0]).toMatchObject({ finish_reason: 'length', message: { content: '' } });
  });

  it('streams parallel tool calls that the SDK can put together', async () => {
    const stream = standin.openai().chat.completions.stream({
      model,
      reasoning_effort: 'none',
      messages: [{ role: 'system', content: V2 }, { role: 'user', content: 'refund ORD-48230' }],
      tools: openaiTools(REFUND_SCHEMAS),
    });
    const final = await stream.finalChatCompletion();
    expect(final.choices[0]?.finish_reason).toBe('tool_calls');
    expect(final.choices[0]?.message.content).toBeNull();
    const calls = (final.choices[0]?.message.tool_calls ?? []) as OpenAI.ChatCompletionMessageFunctionToolCall[];
    expect(calls.map((c) => [c.function.name, JSON.parse(c.function.arguments)])).toEqual([
      ['get_order', { order_id: 'ORD-48230' }],
      ['check_refund_eligibility', { order_id: 'ORD-48230' }],
    ]);
    expect(new Set(calls.map((c) => c.id)).size).toBe(2);
  });

  it('runs a whole refund with tool messages', async () => {
    const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: 'system', content: V2 }, { role: 'user', content: 'refund ORD-48231' }];
    const results: Record<string, object> = {
      get_order: { amount_inr: 599, status: 'delivered' },
      check_refund_eligibility: { decision: 'eligible', refundable_amount_inr: 599 },
      issue_refund: { status: 'refunded', amount_inr: 599 },
    };
    const used: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await standin.openai().chat.completions.create({ model, reasoning_effort: 'none', messages, tools: openaiTools(REFUND_SCHEMAS) });
      const message = r.choices[0]?.message as OpenAI.ChatCompletionMessage;
      messages.push({ role: 'assistant', content: message.content, ...(message.tool_calls && { tool_calls: message.tool_calls }) });
      if (!message.tool_calls) break;
      for (const c of message.tool_calls as OpenAI.ChatCompletionMessageFunctionToolCall[]) {
        used.push(c.function.name);
        messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(results[c.function.name]) });
      }
    }
    expect(used).toEqual(['get_order', 'check_refund_eligibility', 'issue_refund']);
    expect(messages.at(-1)?.content).toContain('₹599');
  });

  it('reports cached prompt tokens on the second long prompt', async () => {
    const messages = [{ role: 'system' as const, content: 'policy text '.repeat(500) }, ...hi];
    const usage = async () => (await standin.openai().chat.completions.create({ model, messages })).usage;
    const first = await usage();
    const second = await usage();
    expect(first?.prompt_tokens_details?.cached_tokens).toBe(0);
    expect(second?.prompt_tokens_details?.cached_tokens).toBe(second?.prompt_tokens);
    expect(second?.prompt_tokens).toBe(first?.prompt_tokens);
  });
});

describe('strictness', () => {
  const tools = openaiTools({ get_order: REFUND_SCHEMAS.get_order });
  const call = { id: 'call_1', type: 'function', function: { name: 'get_order', arguments: '{}' } };
  const schema = (s: object, strict = true) => ({ response_format: { type: 'json_schema', json_schema: { name: 'x', strict, schema: s } } });
  const ok = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };

  it.each<[string, object, string | null]>([
    ['gateway field prompt_id', { prompt_id: 'p' }, 'unknown_parameter'],
    ['gateway field variables', { variables: {} }, 'unknown_parameter'],
    ['Claude field system', { system: 'x' }, 'unknown_parameter'],
    ['max_tokens', { max_tokens: 5 }, 'unsupported_parameter'],
    ['temperature without effort', { temperature: 0 }, 'unsupported_parameter'],
    ['temperature with effort low', { temperature: 0.2, reasoning_effort: 'low' }, 'unsupported_parameter'],
    ['temperature out of range', { temperature: 3, reasoning_effort: 'none' }, 'decimal_above_max_value'],
    ['stop', { stop: ['x'] }, 'unsupported_parameter'],
    ['n', { n: 1 }, 'unsupported_parameter'],
    ['minimal effort', { reasoning_effort: 'minimal' }, 'unsupported_value'],
    ['tools with default effort', { tools }, null],
    ['tool_choice without tools', { tool_choice: 'auto' }, null],
    ['unknown forced tool', { tools, reasoning_effort: 'none', tool_choice: { type: 'function', function: { name: 'nope' } } }, null],
    ['stream_options without stream', { stream_options: { include_usage: true } }, null],
    ['metadata without store', { metadata: { a: 'b' } }, null],
    ['empty messages', { messages: [] }, 'empty_array'],
    ['unknown role', { messages: [{ role: 'bot', content: 'x' }] }, 'invalid_value'],
    ['null user content', { messages: [{ role: 'user', content: null }] }, null],
    ['tool message without a call', { messages: [...hi, { role: 'tool', tool_call_id: 'x', content: 'y' }] }, null],
    ['unanswered tool call', { messages: [...hi, { role: 'assistant', content: null, tool_calls: [call] }, ...hi] }, null],
    ['arguments as an object', { messages: [...hi, { role: 'assistant', content: null, tool_calls: [{ ...call, function: { name: 'a', arguments: {} } }] }] }, 'invalid_type'],
    ['strict schema with an optional field', schema({ ...ok, required: [] }), null],
    ['strict schema open to more fields', schema({ ...ok, additionalProperties: true }), null],
    ['JSON mode without the word', { response_format: { type: 'json_object' } }, null],
  ])('400: %s', async (_name, extra, code) => {
    const res = await standin.postOpenai({ model, messages: hi, ...extra });
    const body = (await res.json()) as { error: { type: string; code: string | null; param: unknown; message: string } };
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(body.error).toMatchObject({ type: 'invalid_request_error', code });
  });

  it('accepts what the docs allow', async () => {
    for (const extra of [
      { temperature: 0, top_p: 0.5, reasoning_effort: 'none' },
      { tools, reasoning_effort: 'none', tool_choice: 'required', parallel_tool_calls: false },
      schema(ok),
      schema({ type: 'object', properties: { a: { type: 'string', minLength: 2 } } }, false),
      { messages: [{ role: 'developer', content: 'x' }, { role: 'user', content: [{ type: 'text', text: 'hi' }] }], store: false, seed: 1, max_completion_tokens: 500 },
    ]) {
      const res = await standin.postOpenai({ model, messages: hi, ...extra });
      expect(res.status, await res.text()).toBe(200);
    }
  });

  it('404 for an unknown model, 401 without a key', async () => {
    await expect(standin.openai().chat.completions.create({ model: 'claude-haiku-5-5', messages: hi })).rejects.toMatchObject({ status: 404, code: 'model_not_found' });
    const res = await fetch(`${standin.url}/openai/v1/chat/completions`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
  });
});

describe('embeddings', () => {
  it('works through the SDK (base64 by default), for one and many inputs', async () => {
    const r = await standin.openai().embeddings.create({ model: 'text-embedding-3-small', input: ['What is the refund policy?', 'tell me the refund policy'] });
    expect(r.data.map((d) => d.index)).toEqual([0, 1]);
    expect(r.data[0]?.embedding).toHaveLength(1536);
    expect(cosine(r.data[0]?.embedding ?? [], r.data[1]?.embedding ?? [])).toBeGreaterThan(0.95);
    const plain = await standin.openai().embeddings.create({ model: 'text-embedding-3-small', input: 'What is the refund policy?', encoding_format: 'float' });
    expect(plain.data[0]?.embedding).toEqual(r.data[0]?.embedding);
    expect(plain.usage).toEqual({ prompt_tokens: 7, total_tokens: 7 });
  });
  it('rejects empty input', async () => {
    await expect(standin.openai().embeddings.create({ model: 'text-embedding-3-small', input: '' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('faults', () => {
  const create = (key?: string) => standin.openai(key).chat.completions.create({ model, messages: hi });

  it.each<[object, object]>([
    [{ mode: 'error' }, { status: 500, type: 'server_error' }],
    [{ mode: 'error', status: 503 }, { status: 503, code: 'server_is_overloaded' }],
    [{ mode: 'bad_key' }, { status: 401, code: 'invalid_api_key' }],
    [{ mode: 'no_credit' }, { status: 429, type: 'insufficient_quota', code: 'credit_balance_exhausted' }],
    [{ mode: 'rate_limit' }, { status: 429, code: 'rate_limit_exceeded' }],
    [{ mode: 'model_not_found' }, { status: 404, code: 'model_not_found' }],
  ])('%j', async (fault, error) => {
    await standin.control({ provider: 'openai', ...fault });
    await expect(create()).rejects.toMatchObject(error);
  });

  it('honours count, key, model, route and the other provider', async () => {
    await standin.control({ provider: 'openai', mode: 'error', count: 1 });
    await expect(create()).rejects.toThrow();
    await create();
    await standin.control({ provider: 'openai', mode: 'bad_key', key: 'sk-one' });
    await expect(create('sk-one')).rejects.toMatchObject({ status: 401 });
    await create('sk-two');
    await standin.control({ provider: 'openai', mode: 'ok' });
    await create('sk-one');
    await standin.control({ provider: 'openai', mode: 'error', model: 'gpt-6-sol' });
    await standin.control({ provider: 'openai', mode: 'error', route: 'embeddings' });
    await standin.control({ provider: 'anthropic', mode: 'error' });
    await create();
    await expect(standin.control({ provider: 'openai', mode: 'eror' })).rejects.toThrow(/mode must be/);
  });

  it('sends Retry-After', async () => {
    await standin.control({ provider: 'all', mode: 'rate_limit', retry_after_s: 7 });
    expect((await standin.postOpenai({ model, messages: hi })).headers.get('retry-after')).toBe('7');
  });

  it('times out and slows down', async () => {
    await standin.control({ provider: 'openai', mode: 'timeout', count: 1 });
    await expect(standin.openai().chat.completions.create({ model, messages: hi }, { timeout: 100 })).rejects.toBeInstanceOf(OpenAI.APIConnectionTimeoutError);
    await standin.control({ provider: 'openai', mode: 'slow', delay_ms: 150 });
    const start = Date.now();
    await create();
    expect(Date.now() - start).toBeGreaterThanOrEqual(140);
  });

  it.each(['break_stream', 'stream_error'])('%s: some text, then a failure', async (mode) => {
    await standin.control({ provider: 'openai', mode });
    let text = '';
    const read = async (): Promise<void> => {
      for await (const c of await standin.openai().chat.completions.create({ model, messages: hi, stream: true })) text += c.choices[0]?.delta.content ?? '';
    };
    await expect(read()).rejects.toThrow();
    expect(text.length).toBeGreaterThan(0);
    await expect(create()).rejects.toThrow();
  });
});

it('shows captured requests with shortened keys', async () => {
  await standin.openai('sk-secret-abcd').chat.completions.create({ model, messages: hi });
  await standin.claude('sk-ant-secret-wxyz').messages.create({ model: 'claude-haiku-5-5', max_tokens: 100, messages: hi });
  const all = await standin.requests();
  expect(all.map((r) => [r.provider, r.status])).toEqual([['openai', 200], ['anthropic', 200]]);
  expect(all[0]?.headers.authorization).toBe('Bearer ...abcd');
  expect(all[0]?.body.messages).toEqual(hi);
  expect(JSON.stringify(all)).not.toContain('secret');
  expect(await standin.requests('?provider=anthropic&limit=1')).toHaveLength(1);
});
