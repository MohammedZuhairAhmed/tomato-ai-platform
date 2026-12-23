import { describe, expect, it } from 'vitest';
import { classifyOpenAi, fromOpenAiUsage, toOpenAiBody } from '../src/providers/openai.ts';
import { chat, model } from './helpers.ts';

const luna = model('gpt-6-luna');
const tool = { type: 'function' as const, function: { name: 'f' } };

describe('request to OpenAI', () => {
  it('sends only fields OpenAI accepts, and asks for usage when streaming', () => {
    const body = toOpenAiBody(chat('hi', { max_tokens: 50, n: 1, user: 'u', prompt_id: 'p', variables: { a: 'b' }, stop: ['END'], metadata: { x: '1' } }), luna, true);
    expect(body).toEqual({
      model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 50, reasoning_effort: 'none', stream: true, stream_options: { include_usage: true },
    });
  });
  it('switches reasoning off when tools or temperature are used, because GPT-6 requires it', () => {
    expect(toOpenAiBody(chat('hi', { reasoning_effort: 'high' }), luna, false).reasoning_effort).toBe('high');
    expect(toOpenAiBody(chat('hi', { reasoning_effort: 'high', tools: [tool] }), luna, false).reasoning_effort).toBe('none');
    expect(toOpenAiBody(chat('hi', { reasoning_effort: 'high', temperature: 0.2 }), luna, false)).toMatchObject({ reasoning_effort: 'none', temperature: 0.2 });
  });
});

describe('OpenAI errors are sorted by cause', () => {
  const err = (e: object) => JSON.stringify({ error: { message: 'm', ...e } });
  it.each([
    [400, err({ type: 'invalid_request_error' }), 'caller'],
    [401, err({ code: 'invalid_api_key' }), 'bad_key'],
    [403, err({}), 'bad_key'],
    [404, err({ code: 'model_not_found' }), 'model_missing'],
    [429, err({ type: 'requests', code: 'rate_limit_exceeded' }), 'rate_limited'],
    [429, err({ type: 'insufficient_quota', code: 'credit_balance_exhausted' }), 'no_credit'],
    [429, err({ type: 'x', code: 'project_spend_limit_exceeded' }), 'no_credit'],
    [500, 'not json', 'unavailable'],
    [503, err({}), 'unavailable'],
  ])('%i %s is %s', (status, body, kind) => expect(classifyOpenAi(status, body).kind).toBe(kind));
});

it('keeps prompt_tokens as OpenAI counts them, cached part included', () => {
  expect(fromOpenAiUsage({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 60 } })).toEqual({
    prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 0 },
  });
});
