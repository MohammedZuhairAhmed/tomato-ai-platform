/** The public contract, tested the way a team would use it: with the official OpenAI SDK. */
import OpenAI from 'openai';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ask, chat, chaos, clearFaults, client, GATEWAY, GATEWAY_2, hookTeam, sseEvents, uid, WEATHER } from '../helpers.ts';

let key: string;
beforeEach(clearFaults);
beforeAll(async () => {
  key = await hookTeam({ budget_inr: 100 });
});
const MODELS = ['gpt-6-luna', 'claude-haiku-5-5'];

describe('chat completions through both providers', () => {
  it.each(MODELS)('%s: plain answer with exact usage', async (model) => {
    const { data, response } = await client(key).chat.completions.create({ model, messages: [{ role: 'user', content: `Say something ${uid()}` }] }).withResponse();
    expect(data.object).toBe('chat.completion');
    expect(data.model).toBe(model);
    expect(data.choices[0]?.message.role).toBe('assistant');
    expect(data.choices[0]?.message.content).toBeTruthy();
    expect(data.choices[0]?.finish_reason).toBe('stop');
    expect(data.usage?.total_tokens).toBe((data.usage?.prompt_tokens ?? 0) + (data.usage?.completion_tokens ?? 0));
    expect(response.headers.get('x-tomato-provider')).toBe(model.startsWith('gpt') ? 'openai' : 'anthropic');
    expect(response.headers.get('x-tomato-cache')).toBe('miss');
    expect(response.headers.get('x-tomato-fallback')).toBe('false');
    expect(response.headers.get('x-tomato-route')).toBe(`${model}/cheapest`);
    expect(response.headers.get('x-tomato-trace-id')).toMatch(/^[0-9a-f]{32}$/);
    expect(Number(response.headers.get('x-tomato-credits'))).toBeGreaterThan(0);
  });

  it.each(MODELS)('%s: streaming gives the same text as not streaming, then usage and [DONE]', async (model) => {
    const messages = [{ role: 'user' as const, content: `Stream ${uid()}` }];
    // temperature 0.9 keeps the cache out of it
    const whole = await client(key).chat.completions.create({ model, messages, temperature: 0.9 });
    const stream = await client(key).chat.completions.create({ model, messages, temperature: 0.9, stream: true, stream_options: { include_usage: true } });
    let text = '';
    const chunks = [];
    for await (const c of stream) {
      chunks.push(c);
      text += c.choices[0]?.delta.content ?? '';
    }
    expect(text).toBe(whole.choices[0]?.message.content);
    expect(chunks[0]?.choices[0]?.delta.role).toBe('assistant');
    expect(chunks.at(-2)?.choices[0]?.finish_reason).toBe('stop');
    expect(chunks.at(-1)?.usage).toEqual(whole.usage);
    const raw = await chat(key, { model, messages, stream: true });
    expect(raw.headers.get('content-type')).toMatch(/text\/event-stream/);
    expect(raw.body.trimEnd().endsWith('data: [DONE]')).toBe(true);
    expect(sseEvents(raw.body).every((c) => !c.usage)).toBe(true);
  });

  it.each(MODELS)('%s: a full tool loop, streamed and not', async (model) => {
    const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: 'user', content: 'What is the weather in Pune?' }];
    const first = await client(key).chat.completions.create({ model, messages, tools: [WEATHER] });
    const call = first.choices[0]?.message.tool_calls?.[0];
    expect(first.choices[0]?.finish_reason).toBe('tool_calls');
    if (call?.type !== 'function') throw new Error('no tool call');
    expect(call.function.name).toBe('get_weather');
    expect(JSON.parse(call.function.arguments)).toEqual({ city: 'Pune' });

    const streamed = client(key).chat.completions.stream({ model, messages, tools: [WEATHER] });
    const done = await streamed.finalChatCompletion();
    const sCall = done.choices[0]?.message.tool_calls?.[0];
    expect(sCall?.type === 'function' && JSON.parse(sCall.function.arguments)).toEqual({ city: 'Pune' });

    const answer = await client(key).chat.completions.create({
      model, tools: [WEATHER], messages: [...messages, first.choices[0]?.message as OpenAI.ChatCompletionMessageParam, { role: 'tool', tool_call_id: call.id, content: '{"temp_c":31}' }],
    });
    expect(answer.choices[0]?.finish_reason).toBe('stop');
    expect(answer.choices[0]?.message.content).toBeTruthy();
  });

  it.each([...MODELS, 'gpt-6-sol', 'claude-sonnet-5-6'])('%s: accepts common OpenAI settings', async (model) => {
    const r = await chat(key, {
      model, messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'List two fruits' }, { role: 'assistant', content: 'Apple' }, { role: 'user', content: 'Another one?' }],
      temperature: 0.7, top_p: 0.9, max_tokens: 200, n: 1, user: 'u-1', stop: ['ZZZ'], presence_penalty: 0, seed: 7, tool_choice: 'required', tools: [WEATHER], metadata: { a: 'b' }, unknown_field: true,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it.each(MODELS)('%s: stop sequences cut the answer', async (model) => {
    const full = (await ask(key, 'Explain refunds', { model, temperature: 0.9 })).body.choices[0].message.content as string;
    const word = full.split(' ')[4] as string;
    for (const stream of [false, true]) {
      const r = await ask(key, 'Explain refunds', { model, temperature: 0.9, stop: word, stream });
      const text = stream ? sseEvents(r.body).map((c) => c.choices[0]?.delta.content ?? '').join('') : r.body.choices[0].message.content;
      expect(text).toBe(full.slice(0, full.indexOf(word)));
    }
  });
});

describe('model names', () => {
  it.each(['auto', 'some-model-nobody-knows', 'gpt-4o'])('%s is routed by the policy of the team', async (model) => {
    const r = await ask(key, `route ${uid()}`, { model });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-tomato-route')).toMatch(/\/cheapest$/);
  });
  it('built-in policy names work as a model', async () => {
    const r = await ask(key, `route ${uid()}`, { model: 'best_quality' });
    expect(r.headers.get('x-tomato-route')).toMatch(/\/best_quality$/);
    expect(r.body.model).toBe('claude-sonnet-5-6');
  });
  it('GET /v1/models lists them', async () => {
    const ids = (await client(key).models.list()).data.map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(['auto', 'gpt-6-luna', 'claude-haiku-5-5', 'gpt-6-sol', 'claude-sonnet-5-6']));
  });
});

describe('errors have the OpenAI shape', () => {
  const shape = { error: { message: expect.any(String), type: expect.any(String), param: null, code: expect.any(String) } };
  it('401 without a key, with a wrong key, and with a key of the wrong form', async () => {
    for (const authorization of ['', 'Bearer tmt_wrong', 'Basic abc']) {
      const res = await fetch(`${GATEWAY}/v1/chat/completions`, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body).toMatchObject(shape);
      expect(body).toMatchObject({ error: { code: 'invalid_api_key' } });
      expect(res.headers.get('x-tomato-trace-id')).toMatch(/^[0-9a-f]{32}$/);
    }
    await expect(client('tmt_wrong').chat.completions.create({ model: 'auto', messages: [{ role: 'user', content: 'x' }] })).rejects.toBeInstanceOf(OpenAI.AuthenticationError);
  });
  it.each([
    ['no messages', {}, 'invalid_request'],
    ['wrong role', { messages: [{ role: 'boss', content: 'x' }] }, 'invalid_request'],
    ['n = 2', { messages: [{ role: 'user', content: 'x' }], n: 2 }, 'unsupported_parameter'],
    ['logprobs', { messages: [{ role: 'user', content: 'x' }], logprobs: true }, 'unsupported_parameter'],
    ['a broken schema', { messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'nope' } } } }, 'invalid_request'],
  ])('400 for %s', async (_, body, code) => {
    const r = await chat(key, body);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ code, type: 'invalid_request_error' });
    expect(r.headers.get('x-tomato-trace-id')).toBeTruthy();
  });
  it('400 for a body that is not JSON, 404 for an unknown path, 413 for a huge body', async () => {
    const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    const post = (body: string, path = '/v1/chat/completions') => fetch(GATEWAY + path, { method: 'POST', headers, body });
    expect((await post('{oops')).status).toBe(400);
    const missing = await post('{}', '/v1/nothing');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject(shape);
    expect((await post(`"${'x'.repeat(5 * 1024 * 1024)}"`)).status).toBe(413);
  });
  it('a request the provider refuses comes back as a 400, not as an outage', async () => {
    const r = await chat(key, { model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'x' }, { role: 'tool', tool_call_id: 'nope', content: 'y' }] });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('invalid_request');
  });
});

describe('test hooks', () => {
  it('POST /api/eval/team works with no body, an empty object and all fields', async () => {
    for (const body of [undefined, {}, { rpm: 5, budget_inr: 1, blocked_topics: ['x'] }]) expect((await ask(await hookTeam(body), 'hello')).status).toBe(200);
  });
  it('refuses nonsense', async () => {
    for (const body of [{ rpm: 'many' }, { budget_inr: -1 }, { blocked_topics: 'politics' }]) {
      const r = await fetch(`${GATEWAY}/api/eval/team`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(r.status).toBe(400);
    }
  });
  it('a new key works at once on both gateways', async () => {
    const fresh = await hookTeam();
    const both = await Promise.all([ask(fresh, 'hi there'), ask(fresh, 'hi there', {}, {}, GATEWAY_2)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
  });
  it('GET /api/eval/providers names exactly what the chaos header accepts', async () => {
    const { providers } = (await (await fetch(`${GATEWAY}/api/eval/providers`)).json()) as { providers: string[] };
    expect(providers).toEqual(['openai', 'anthropic']);
    for (const p of providers) expect((await ask(key, `chaos ${uid()}`, {}, chaos(p))).status).toBe(200);
    const bad = await ask(key, 'x', {}, chaos('gemini'));
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('unknown_chaos_provider');
  });
});

it('accepts a trace id from the caller', async () => {
  const id = 'a'.repeat(16) + Date.now().toString(16).padStart(16, '0');
  const r = await ask(key, 'trace me', {}, { traceparent: `00-${id}-00f067aa0ba902b7-01` });
  expect(r.headers.get('x-tomato-trace-id')).toBe(id);
});
