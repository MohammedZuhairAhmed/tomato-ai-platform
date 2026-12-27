import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Standin, startStandin } from './helpers.ts';

let standin: Standin;
beforeAll(async () => void (standin = await startStandin()));
afterAll(() => standin.stop());
beforeEach(() => standin.reset());
const MODEL = { groq: 'openai/gpt-oss-20b', mistral: 'mistral-small-2603', deepseek: 'deepseek-flash' } as const;
const post = (provider: keyof typeof MODEL, body: object) =>
  fetch(`${standin.url}/compat/${provider}/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer any-key', 'content-type': 'application/json' }, body: JSON.stringify({ model: MODEL[provider], messages: [{ role: 'user', content: 'hello' }], ...body }) });
const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }];
const response_format = { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object', properties: {} } } };

describe('the companies of the list, played by their own rules', () => {
  it.each([
    ['groq', { messages: [{ role: 'user', content: 'x', name: 'ann' }] }], ['groq', { reasoning_effort: 'none' }], ['groq', { response_format, stream: true }], ['groq', { response_format, tools }], ['groq', { tools, parallel_tool_calls: true }],
    ['mistral', { max_completion_tokens: 5 }], ['mistral', { seed: 1 }],
    ['deepseek', { tools, tool_choice: 'required' }], ['deepseek', { response_format }], ['deepseek', { response_format, thinking: { type: 'disabled' } }],
  ] as const)('%s refuses %j', async (provider, body) => expect((await post(provider, body)).status).toBe(400));
  it('groq always thinks, so a small limit leaves no answer', async () => {
    const r = (await (await post('groq', { max_completion_tokens: 10, reasoning_effort: 'low' })).json()) as any;
    expect(r.choices[0]).toMatchObject({ message: { content: '' }, finish_reason: 'length' });
  });
  it('mistral answers with a list of parts when it reasons, and with a text when not', async () => {
    const content = async (reasoning_effort: string) => ((await (await post('mistral', { reasoning_effort })).json()) as any).choices[0].message.content;
    expect(await content('high')).toBeInstanceOf(Array);
    expect(await content('none')).toEqual(expect.any(String));
  });
  it('mistral has its own form for a wrong key', async () => {
    await standin.control({ provider: 'mistral', mode: 'bad_key' });
    const r = await post('mistral', {});
    expect([r.status, await r.json()]).toEqual([401, { detail: 'Unauthorized' }]);
  });
  it('deepseek takes a forced tool call when thinking is off, in both ways to say so', async () => {
    for (const off of [{ thinking: { type: 'disabled' } }, { reasoning_effort: 'none' }]) expect((await post('deepseek', { tools, tool_choice: 'required', ...off })).status).toBe(200);
  });
  it('an unknown model is a 404', async () => expect((await post('groq', { model: 'gpt-oss-20b' })).status).toBe(404));
});
