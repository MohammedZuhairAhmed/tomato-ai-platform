import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Standin, startStandin } from './helpers.ts';

let standin: Standin;
beforeAll(async () => void (standin = await startStandin()));
afterAll(() => standin.stop());
beforeEach(() => standin.reset());
const post = (body: object, provider = 'acme', key = 'any-key') =>
  fetch(`${standin.url}/compat/${provider}/v1/chat/completions`, { method: 'POST', redirect: 'manual', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'small', messages: [{ role: 'user', content: 'hello' }], ...body }) });

describe('a server that speaks the OpenAI format', () => {
  it('answers under the name it was asked for, and writes down who was called', async () => {
    const r = await post({ max_tokens: 20, temperature: 0.5, stop: ['zzz'] });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ model: 'small', usage: { prompt_tokens: expect.any(Number) } });
    expect((await standin.requests('?provider=acme')).map((x) => x.body.model)).toEqual(['small']);
  });
  it.each([
    [{ reasoning_effort: 'none' }, /reasoning_effort/], [{ max_completion_tokens: 5 }, /max_completion_tokens/], [{ model: 'mct-x', max_tokens: 5 }, /max_tokens/],
    [{ messages: [{ role: 'developer', content: 'x' }, { role: 'user', content: 'y' }] }, /developer/], [{ surprise: 1 }, /surprise/],
  ])('is strict: %j', async (body, text) => {
    const r = await post(body);
    expect(r.status).toBe(400);
    expect(await r.text()).toMatch(text);
  });
  it('plays servers without usage, with a talkative error and with a redirect', async () => {
    expect(await (await post({ model: 'no-usage' })).json()).not.toHaveProperty('usage');
    expect(await (await post({ model: 'no-usage', stream: true, stream_options: { include_usage: true } })).text()).not.toContain('prompt_tokens');
    expect(await (await post({ model: 'leaks-key' }, 'acme', 'the-whole-key-1')).text()).toContain('the-whole-key-1');
    expect((await post({ model: 'redirects' })).status).toBe(302);
  });
  it('faults work for any provider id, and only for that one', async () => {
    await standin.control({ provider: 'acme', mode: 'error', status: 503 });
    expect([(await post({})).status, (await post({}, 'other')).status]).toEqual([503, 200]);
  });
  it('lists models, and needs a key for that', async () => {
    const list = (headers: Record<string, string>) => fetch(`${standin.url}/compat/acme/v1/models`, { headers });
    expect((await list({ authorization: 'Bearer x' })).status).toBe(200);
    expect((await list({})).status).toBe(401);
  });
});
