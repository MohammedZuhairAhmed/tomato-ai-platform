import Anthropic from '@anthropic-ai/sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REFUND_SCHEMAS, type Standin, claudeTools, startStandin } from './helpers.ts';

let standin: Standin;
beforeAll(async () => void (standin = await startStandin()));
afterAll(() => standin.stop());
beforeEach(() => standin.reset());

const haiku = 'claude-haiku-5-5';
const sonnet = 'claude-sonnet-5-6';
const hi = [{ role: 'user' as const, content: 'How do I track my delivery?' }];
const V2 = 'Always call check_refund_eligibility before issue_refund.';
const tools = claudeTools(REFUND_SCHEMAS);
const schema = { type: 'object', properties: { kind: { type: 'string', enum: ['question', 'complaint'] } }, required: ['kind'], additionalProperties: false };

describe('messages with the official SDK', () => {
  it('answers with text (Haiku) and with thinking first (Sonnet)', async () => {
    const a = await standin.claude().messages.create({ model: haiku, max_tokens: 500, messages: hi });
    expect(a.content.map((b) => b.type)).toEqual(['text']);
    expect(a.stop_reason).toBe('end_turn');
    const b = await standin.claude().messages.create({ model: sonnet, max_tokens: 500, messages: hi });
    expect(b.content.map((x) => x.type)).toEqual(['thinking', 'text']);
    expect(b.content[0]).toMatchObject({ thinking: '' });
    expect(b.usage.output_tokens - a.usage.output_tokens).toBe(b.usage.output_tokens_details?.thinking_tokens);
  });

  it('streams in the documented event order, with the same content and usage', async () => {
    const body = { model: sonnet, max_tokens: 500, messages: hi };
    const whole = await standin.claude().messages.create(body);
    const res = await standin.postClaude({ ...body, stream: true });
    const order = (await res.text()).match(/^event: .+$/gm)?.map((l) => l.slice(7)) ?? [];
    expect(order.slice(0, 7)).toEqual(['message_start', 'content_block_start', 'ping', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'content_block_start']);
    expect(order.slice(-3)).toEqual(['content_block_stop', 'message_delta', 'message_stop']);
    const final = await standin.claude().messages.stream(body).finalMessage();
    expect(final.content.at(-1)).toMatchObject({ type: 'text', text: (whole.content.at(-1) as Anthropic.TextBlock).text });
    expect(final.usage.output_tokens).toBe(whole.usage.output_tokens);
    expect(final.usage.input_tokens).toBe(whole.usage.input_tokens);
  });

  it.each([haiku, sonnet])('runs a whole refund with streaming: %s', async (model) => {
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: 'refund ORD-48230' }];
    const results: Record<string, object> = {
      get_order: { amount_inr: 599, status: 'delivered' },
      check_refund_eligibility: { decision: 'eligible', refundable_amount_inr: 599 },
      issue_refund: { status: 'refunded', amount_inr: 599 },
    };
    const used: string[][] = [];
    let last: Anthropic.Message | undefined;
    for (let i = 0; i < 6; i++) {
      last = await standin.claude().messages.stream({ model, max_tokens: 2000, system: V2, tools, messages }).finalMessage();
      messages.push({ role: 'assistant', content: last.content });
      if (last.stop_reason !== 'tool_use') break;
      const calls = last.content.filter((b) => b.type === 'tool_use');
      used.push(calls.map((c) => c.name));
      messages.push({ role: 'user', content: calls.map((c) => ({ type: 'tool_result' as const, tool_use_id: c.id, content: JSON.stringify(results[c.name]) })) });
    }
    expect(used).toEqual([['get_order', 'check_refund_eligibility'], ['issue_refund']]);
    expect((last?.content.at(-1) as Anthropic.TextBlock | undefined)?.text).toContain('₹599');
  });

  it('takes a history without its thinking blocks, but not with an edited past', async () => {
    const first = await standin.claude().messages.create({ model: sonnet, max_tokens: 500, messages: hi });
    const next = (content: Anthropic.ContentBlockParam[], question = hi[0]?.content ?? '', key?: string, model = sonnet) =>
      standin.claude(key).messages.create({ model, max_tokens: 500, messages: [{ role: 'user', content: question }, { role: 'assistant', content }, { role: 'user', content: 'and refunds?' }] });
    await next(first.content);
    await next(first.content.slice(1));
    await expect(next(first.content, 'something else')).rejects.toThrow(/bound to a different conversation/);
    await expect(next([{ type: 'thinking', thinking: '', signature: 'made-up' }, ...first.content.slice(1)])).rejects.toThrow(/Invalid `signature`/);
    // Another account or an older model cannot read the block: ignored, no error.
    await next(first.content, 'something else', 'sk-ant-other');
    await next(first.content, 'something else', undefined, haiku);
  });

  it('stops at max_tokens and stop sequences', async () => {
    const short = await standin.claude().messages.create({ model: sonnet, max_tokens: 10, messages: hi });
    expect(short).toMatchObject({ stop_reason: 'max_tokens', usage: { output_tokens: 10 } });
    expect(short.content.map((b) => b.type)).toEqual(['thinking']);
    const stopped = await standin.claude().messages.create({ model: haiku, max_tokens: 500, messages: hi, stop_sequences: [':'] });
    expect(stopped).toMatchObject({ stop_reason: 'stop_sequence', stop_sequence: ':' });
  });

  it('counts cache reads and writes apart from input_tokens', async () => {
    const body = { model: haiku, max_tokens: 100, messages: hi, system: [{ type: 'text' as const, text: 'policy text '.repeat(300), cache_control: { type: 'ephemeral' as const } }] };
    const { usage: first } = await standin.claude().messages.create(body);
    const { usage: second } = await standin.claude().messages.create(body);
    expect(first.cache_creation_input_tokens).toBe(900);
    expect(second).toMatchObject({ cache_read_input_tokens: 900, cache_creation_input_tokens: 0, input_tokens: first.input_tokens });
    expect(first.input_tokens).toBeLessThan(10);
  });

  it('writes JSON for a schema; a broken one has its own stop reason on Sonnet only', async () => {
    const run = (model: string, text: string) =>
      standin.claude().messages.create({ model, max_tokens: 500, messages: [{ role: 'user', content: text }], output_config: { format: { type: 'json_schema', schema } } });
    const text = (m: Anthropic.Message): string => (m.content.at(-1) as Anthropic.TextBlock).text;
    expect(JSON.parse(text(await run(haiku, 'a complaint')))).toEqual({ kind: 'complaint' });
    const [h, s] = [await run(haiku, '[[bad-json-always]]'), await run(sonnet, '[[bad-json-always]]')];
    expect(() => JSON.parse(text(h))).toThrow();
    expect([h.stop_reason, s.stop_reason]).toEqual(['end_turn', 'schema_enforcement_failed']);
  });

  it('forces a tool on Haiku', async () => {
    const r = await standin.claude().messages.create({ model: haiku, max_tokens: 500, messages: hi, tools, tool_choice: { type: 'tool', name: 'get_order' } });
    expect(r.content.map((b) => b.type)).toEqual(['tool_use']);
  });
});

describe('strictness', () => {
  const use = { type: 'tool_use', id: 'toolu_1', name: 'get_order', input: { order_id: 'ORD-1' } };
  const result = { type: 'tool_result', tool_use_id: 'toolu_1', content: '{}' };
  const talk = (assistant: unknown, user: unknown) => ({ messages: [...hi, { role: 'assistant', content: assistant }, { role: 'user', content: user }] });
  const format = (s: object, extra: object = {}) => ({ output_config: { format: { type: 'json_schema', schema: s, ...extra } } });
  const withField = (field: object) => format({ type: 'object', properties: { a: field }, required: ['a'], additionalProperties: false });

  it.each<[string, object, RegExp, Record<string, string>?]>([
    ['gateway field prompt_id', { prompt_id: 'p' }, /prompt_id: Extra inputs/],
    ['OpenAI field response_format', { response_format: {} }, /Extra inputs/],
    ['missing max_tokens', { max_tokens: undefined }, /max_tokens: Field required/],
    ['temperature', { temperature: 0.2 }, /temperature/],
    ['top_p', { top_p: 0.5 }, /top_p/],
    ['default temperature on the new version', { temperature: 1 }, /temperature/, { 'anthropic-version': '2026-10-21' }],
    ['null for an optional field', { stop_sequences: null }, /not be null/],
    ['thinking disabled', { thinking: { type: 'disabled' } }, /thinking\.type\.disabled/],
    ['thinking budget', { thinking: { type: 'enabled', budget_tokens: 1024 } }, /thinking\.type\.enabled/],
    ['forced tool any', { tools, tool_choice: { type: 'any' } }, /not supported for this model/],
    ['forced tool by name', { tools, tool_choice: { type: 'tool', name: 'get_order' } }, /not supported for this model/],
    ['OpenAI shaped tools', { tools: [{ type: 'function', function: { name: 'x' } }] }, /tools\.0/],
    ['prefill', { messages: [...hi, { role: 'assistant', content: 'Sure' }] }, /prefill/],
    ['system role first', { messages: [{ role: 'system', content: 'x' }, ...hi] }, /first message/],
    ['tool role', { messages: [...hi, { role: 'tool', content: 'x' }] }, /role/],
    ['empty text block', { messages: [{ role: 'user', content: [{ type: 'text', text: '' }] }] }, /non-empty/],
    ['empty content', { messages: [{ role: 'user', content: '' }] }, /non-empty/],
    ['tool_use without result', talk([use], 'never mind'), /without `tool_result` blocks/],
    ['text before tool_result', talk([use], [{ type: 'text', text: 'here' }, result]), /without `tool_result` blocks/],
    ['tool_result without tool_use', talk('ok', [result]), /unexpected `tool_use_id`/],
    ['tool input as a string', talk([{ ...use, input: '{}' }], [result]), /valid dictionary/],
    ['schema open to more fields', format({ type: 'object', properties: {} }), /additionalProperties/],
    ['schema with minimum', withField({ type: 'integer', minimum: 1 }), /minimum/],
    ['schema with nullable', withField({ type: 'string', nullable: true }), /nullable/],
    ['schema with oneOf', withField({ oneOf: [{ type: 'string' }] }), /oneOf/],
    ['OpenAI extras in the format', format(schema, { name: 'x', strict: true }), /Extra inputs/],
    ['old output_format', { output_format: {} }, /output_format/],
    ['unknown version', {}, /anthropic-version/, { 'anthropic-version': '2020-01-01' }],
    ['no version', {}, /anthropic-version/, { 'anthropic-version': '' }],
  ])('400: %s', async (_name, extra, message, headers) => {
    const res = await standin.postClaude({ model: sonnet, max_tokens: 100, messages: hi, ...extra }, headers);
    const body = (await res.json()) as { type: string; error: { type: string; message: string }; request_id: string };
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(body).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });
    expect(body.error.message).toMatch(message);
    expect(body.request_id).toBe(res.headers.get('request-id'));
  });

  it('accepts what the docs allow', async () => {
    for (const extra of [
      { model: haiku, thinking: { type: 'disabled' } },
      { model: haiku, ...withField({ type: 'string', nullable: true }) },
      { tools, tool_choice: { type: 'none' } },
      { tools, tool_choice: { type: 'auto', disable_parallel_tool_use: true }, thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'low' } },
      talk([use], [result, { type: 'text', text: 'go on' }]),
      { messages: [...hi, { role: 'system', content: 'Be brief.' }] },
      withField({ type: ['string', 'null'] }),
    ]) {
      const res = await standin.postClaude({ model: sonnet, max_tokens: 1000, messages: hi, ...extra });
      expect(res.status, await res.text()).toBe(200);
    }
  });

  it('404 for an unknown model, 401 without a key, key also as Bearer', async () => {
    await expect(standin.claude().messages.create({ model: 'gpt-6-luna', max_tokens: 5, messages: hi })).rejects.toBeInstanceOf(Anthropic.NotFoundError);
    expect((await standin.postClaude({}, { 'x-api-key': '' })).status).toBe(401);
    expect((await standin.postClaude({ model: haiku, max_tokens: 50, messages: hi }, { 'x-api-key': '', authorization: 'Bearer sk-ant-1' })).status).toBe(200);
  });
});

describe('faults', () => {
  const create = () => standin.claude().messages.create({ model: haiku, max_tokens: 100, messages: hi });

  it.each<[object, object]>([
    [{ mode: 'error' }, { status: 500, type: 'api_error' }],
    [{ mode: 'error', status: 529 }, { status: 529, type: 'overloaded_error' }],
    [{ mode: 'bad_key' }, { status: 401, type: 'authentication_error' }],
    [{ mode: 'no_credit' }, { status: 402, type: 'billing_error' }],
    [{ mode: 'no_credit', status: 400 }, { status: 400, type: 'invalid_request_error' }],
    [{ mode: 'no_credit', status: 429 }, { status: 429, type: 'rate_limit_error' }],
    [{ mode: 'rate_limit' }, { status: 429, type: 'rate_limit_error' }],
    [{ mode: 'model_not_found' }, { status: 404, type: 'not_found_error' }],
  ])('%j', async (fault, error) => {
    await standin.control({ provider: 'anthropic', ...fault });
    await expect(create()).rejects.toMatchObject(error);
  });

  it.each(['break_stream', 'stream_error'])('%s: some text, then a failure', async (mode) => {
    await standin.control({ provider: 'anthropic', mode });
    let text = '';
    const read = async (): Promise<void> => {
      const stream = await standin.claude().messages.create({ model: haiku, max_tokens: 100, messages: hi, stream: true });
      for await (const e of stream) if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') text += e.delta.text;
    };
    await expect(read()).rejects.toThrow(mode === 'stream_error' ? /Overloaded/ : undefined);
    expect(text.length).toBeGreaterThan(0);
  });
});
