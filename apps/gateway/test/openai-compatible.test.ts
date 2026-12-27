/** The adapter for added providers, against the strict stand-in over real HTTP. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type ChatRequest, findModel, type ModelInfo, PROVIDER_LIST, type ProviderConfig, toModelInfo } from '@tomato/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startStandin, type Standin } from '../../provider-standin/test/helpers.ts';
import { createPool, keepKeysOut, withoutKey } from '../src/providers/http.ts';
import { fromOpenAiUsage } from '../src/providers/openai.ts';
import { OpenAiCompatibleAdapter, toCompatibleBody } from '../src/providers/openai-compatible.ts';
import { Adapters } from '../src/providers/registry.ts';
import type { CallOptions } from '../src/providers/types.ts';
import { chat, collect } from './helpers.ts';

const caps = { sampling: true, stop: true, forcedToolChoice: true, alwaysThinks: false, tools: true, jsonSchema: true };
const model = (upstreamId: string, over: Partial<ModelInfo['caps']> = {}): ModelInfo => ({ ...(findModel('gpt-6-luna') as ModelInfo), id: 'acme-small', upstreamId, provider: 'acme', caps: { ...caps, ...over } });
const KEY = 'made-up-acme-value-000042';
const opts = (): CallOptions => ({ signal: new AbortController().signal, apiKey: KEY });
const TOOL = { type: 'function' as const, function: { name: 'get_weather', description: 'Weather in a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };

let standin: Standin;
beforeAll(async () => void (standin = await startStandin()));
afterEach(() => standin.reset());
afterAll(() => standin.stop());
const adapter = (settings: ProviderConfig['settings'] = {}) =>
  keepKeysOut(new OpenAiCompatibleAdapter({ id: 'acme', name: 'Acme', settings }, `${standin.url}/compat/acme/v1`, createPool(5)));

describe('what is sent', () => {
  const full = chat('x', { max_completion_tokens: 50, temperature: 0.2, top_p: 0.9, stop: ['END'], reasoning_effort: 'low', seed: 7, tools: [TOOL], tool_choice: 'auto', presence_penalty: 1 } as Partial<ChatRequest>);
  it("the provider's own model name, the limit under its name, and nothing that only OpenAI knows", () => {
    expect(toCompatibleBody(full, model('acme/small-v2'), false, {})).toEqual({
      model: 'acme/small-v2', messages: full.messages, tools: [TOOL], tool_choice: 'auto', seed: 7, temperature: 0.2, top_p: 0.9, stop: ['END'], max_tokens: 50,
    });
    expect(toCompatibleBody(chat('x', { max_tokens: 9 }), model('m'), true, { max_tokens_field: 'max_completion_tokens' })).toMatchObject({ max_completion_tokens: 9, stream_options: { include_usage: true } });
  });
  it('leaves out what the model cannot do, and sends reasoning_effort only where it is known', () => {
    const body = toCompatibleBody(full, model('m', { sampling: false, stop: false, reasoningEffort: true }), false, {});
    expect(Object.keys(body).sort()).toEqual(['max_tokens', 'messages', 'model', 'reasoning_effort', 'seed', 'tool_choice', 'tools']);
  });
  it('switches reasoning off where a model needs that: always with tools or temperature, otherwise unless it is asked for', () => {
    const m = model('gpt-6-luna', { reasoningOff: true, reasoningEffort: true });
    const effort = (o: Partial<ChatRequest>, x = m) => toCompatibleBody(chat('x', o), x, false, {}).reasoning_effort;
    expect([effort({}), effort({ reasoning_effort: 'low' }), effort({ reasoning_effort: 'low', tools: [TOOL] }), effort({ reasoning_effort: 'low', temperature: 0.2 })]).toEqual(['none', 'low', 'none', 'none']);
    expect(effort({ reasoning_effort: 'low' }, model('m', { reasoningOff: true }))).toBe('none');
    expect(effort({ tools: [TOOL] }, model('m'))).toBeUndefined();
  });
  it('asks for a tool in words where a call cannot be forced, and leaves room for thinking', () => {
    const m = model('claude-opus-5-6', { forcedToolChoice: false, alwaysThinks: true });
    const send = (tool_choice: unknown) => toCompatibleBody(chat('x', { tools: [TOOL], tool_choice, max_tokens: 100 } as Partial<ChatRequest>), m, false, {});
    expect(send({ type: 'function', function: { name: 'get_weather' } })).toMatchObject({ tool_choice: 'auto', max_tokens: 2148, messages: [{ role: 'system', content: 'You must answer by calling the tool "get_weather".' }, { role: 'user', content: 'x' }] });
    expect((send('required').messages as unknown[])).toHaveLength(2);
    for (const c of ['auto', 'none']) expect(send(c)).toMatchObject({ tool_choice: c, messages: [{ role: 'user' }] });
  });
  it('calls a developer message a system message', () => {
    expect(toCompatibleBody(chat('', { messages: [{ role: 'developer', content: 'a' }, { role: 'user', content: 'b' }] }), model('m'), false, {}).messages).toEqual([{ role: 'system', content: 'a' }, { role: 'user', content: 'b' }]);
  });
});

describe('answers', () => {
  it('plain and streamed say the same, under our name for the model, with usage', async () => {
    const plain = await adapter().chat(chat('How do I track my delivery?'), model('small-v2'), opts());
    expect(plain).toMatchObject({ model: 'acme-small', usage: { prompt_tokens: expect.any(Number), completion_tokens: expect.any(Number) } });
    const chunks = await collect(adapter().chatStream(chat('How do I track my delivery?'), model('small-v2'), opts()));
    expect(chunks.map((c) => c.choices[0]?.delta.content ?? '').join('')).toBe(plain.choices[0]?.message.content);
    expect(new Set(chunks.map((c) => c.model))).toEqual(new Set(['acme-small']));
    expect(chunks.at(-1)?.usage).toEqual(plain.usage);
    const [seen] = await standin.requests();
    expect(seen).toMatchObject({ provider: 'acme', path: '/compat/acme/v1/chat/completions', body: { model: 'small-v2' } });
  });
  it('tools and JSON schema work', async () => {
    const t = await adapter().chat(chat('What is the weather in Pune?', { tools: [TOOL] }), model('m'), opts());
    expect(t.choices[0]?.message.tool_calls?.[0]?.function.name).toBe('get_weather');
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
    const j = await adapter().chat(chat('Is it ok?', { response_format: { type: 'json_schema', json_schema: { name: 'x', schema, strict: true } } } as Partial<ChatRequest>), model('m'), opts());
    expect(JSON.parse(j.choices[0]?.message.content ?? '')).toEqual({ ok: expect.any(Boolean) });
  });
  it('the right name for the output limit depends on the provider', async () => {
    const limited = chat('hi', { max_tokens: 20 });
    await expect(adapter().chat(limited, model('mct-large'), opts())).rejects.toMatchObject({ kind: 'caller' });
    await adapter({ max_tokens_field: 'max_completion_tokens' }).chat(limited, model('mct-large'), opts());
    await expect(adapter({ max_tokens_field: 'max_completion_tokens' }).chat(limited, model('small'), opts())).rejects.toMatchObject({ kind: 'caller' });
  });
  it('the list of models works as a free test of a key', async () => {
    await adapter().listModels(opts());
    await standin.control({ provider: 'acme', mode: 'bad_key', key: KEY });
    await expect(adapter().listModels(opts())).rejects.toMatchObject({ kind: 'bad_key' });
  });
});

describe('providers that misbehave', () => {
  it('an answer without usage is broken, streamed or not', async () => {
    await expect(adapter().chat(chat('x'), model('no-usage'), opts())).rejects.toThrow(/Acme did not report how many tokens/);
    await expect(collect(adapter().chatStream(chat('x'), model('no-usage'), opts()))).rejects.toThrow(/did not report how many tokens the stream used/);
  });
  it('a key that is repeated in an error does not get any further', async () => {
    const e = (await adapter().chat(chat('x'), model('leaks-key'), opts()).catch((x: unknown) => x)) as Error;
    expect(e.message).toBe('No upstream account for the key [key]. The key [key]... is not mapped.');
    expect(withoutKey(String(e.stack), KEY)).toBe(e.stack);
  });
  it('a redirect is not followed', async () => {
    await expect(adapter().chat(chat('x'), model('redirects'), opts())).rejects.toThrow(/redirect, which is not followed/);
    expect((await standin.requests()).map((r) => r.path)).toEqual(['/compat/acme/v1/chat/completions']);
  });

  const serve = async (answer: (res: import('node:http').ServerResponse) => void, run: (a: OpenAiCompatibleAdapter) => Promise<void>) => {
    const server: Server = createServer((req, res) => {
      req.resume();
      answer(res);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      await run(new OpenAiCompatibleAdapter({ id: 'acme', name: 'Acme', settings: {} }, `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, createPool(2)));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  };
  it.each([[{ prompt_tokens: -5, completion_tokens: 1 }], [{ prompt_tokens: 5 }], [{ prompt_tokens: 1.5, completion_tokens: 1 }], [{ prompt_tokens: 1, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 9 } }], ['many']])(
    'counts that cannot be charged are broken: %j', (usage) =>
      serve((res) => res.end(JSON.stringify({ choices: [{ message: { content: 'x' } }], usage })), async (a) => {
        await expect(a.chat(chat('x'), model('m'), opts())).rejects.toThrow(/did not report/);
      }));
  it('an endless answer, error or line is cut off', async () => {
    const endless = (status: number) => (res: import('node:http').ServerResponse) => {
      res.writeHead(status);
      const block = 'x'.repeat(256 * 1024);
      const more = () => {
        while (!res.destroyed && res.write(block));
        res.once('drain', more);
      };
      more();
    };
    await serve(endless(200), async (a) => {
      await expect(a.chat(chat('x'), model('m'), opts())).rejects.toThrow(/larger than 16 MB/);
      await expect(collect(a.chatStream(chat('x'), model('m'), opts()))).rejects.toThrow(/line that is too long/);
    });
    await serve(endless(500), async (a) => {
      await expect(a.chat(chat('x'), model('m'), opts())).rejects.toMatchObject({ kind: 'unavailable' });
    });
  });
});

describe('connections', () => {
  const config = (over: Partial<ProviderConfig> = {}): ProviderConfig => ({
    id: 'acme', name: 'Acme', kind: 'openai_compatible', base_url: 'https://api.acme.example/v1', access: 'chosen', enabled: true, settings: {}, revision: 1, deleted: false, models: [], keys: [], ...over,
  });
  afterEach(() => vi.unstubAllEnvs());

  it('a pool for added providers does not connect to this computer, whatever the name says', async () => {
    const a = new OpenAiCompatibleAdapter({ id: 'acme', name: 'Acme', settings: {} }, standin.url.replace('127.0.0.1', 'localhost'), createPool(1, true));
    await expect(a.chat(chat('x'), model('m'), opts())).rejects.toThrow(/not a public one/);
    expect(await standin.requests()).toEqual([]);
  });
  it('adapters follow the configuration, keep what has not changed and never touch the built-in ones', () => {
    vi.stubEnv('USE_STANDIN', 'true');
    const adapters = new Adapters();
    const openai = adapters.all.get('openai');
    adapters.sync([config(), config({ id: 'openai' })]);
    const first = adapters.all.get('acme');
    expect(first?.name).toBe('acme');
    expect(adapters.all.get('openai')).toBe(openai);
    adapters.sync([config({ revision: 2, access: 'all' })]);
    expect(adapters.all.get('acme')).toBe(first);
    adapters.sync([config({ base_url: 'https://other.example/v1' })]);
    expect(adapters.all.get('acme')).not.toBe(first);
    adapters.sync([config({ deleted: true })]);
    expect(adapters.all.has('acme')).toBe(false);
  });
  it('an address that is not allowed gives no adapter, even when it is already in the database', () => {
    const adapters = new Adapters();
    for (const base_url of ['http://api.acme.example', 'https://169.254.169.254/latest', 'https://[::1]/v1', null]) adapters.sync([config({ base_url })]);
    expect(adapters.all.has('acme')).toBe(false);
  });
  it('an old pool lets its open call finish', async () => {
    await standin.control({ provider: 'acme', mode: 'slow', delay_ms: 300 });
    const pool = createPool(2);
    const a = new OpenAiCompatibleAdapter({ id: 'acme', name: 'Acme', settings: {} }, `${standin.url}/compat/acme/v1`, pool);
    const running = a.chat(chat('x'), model('m'), opts());
    await new Promise((r) => setTimeout(r, 50));
    const closed = pool.close();
    expect((await running).model).toBe('acme-small');
    await closed;
  });
});

describe('the providers of the list', () => {
  const listed = PROVIDER_LIST.flatMap((p) => p.models.map((m) => [m.id, p, toModelInfo(p.id, { id: m.id, upstream_id: m.upstreamId, quality_rank: 1, default_ttfb_ms: 1, caps: m.caps, enabled: true })] as const));
  const of = (p: (typeof PROVIDER_LIST)[number]) => keepKeysOut(new OpenAiCompatibleAdapter({ id: p.id, name: p.name, settings: {} }, `${standin.url}/compat/${p.id}/v1`, createPool(5)));
  /** Everything a caller could send that one of them refuses. */
  const awkward = { max_tokens: 20, seed: 7, reasoning_effort: 'high', parallel_tool_calls: true, temperature: 0.3, stop: ['END'] } as Partial<ChatRequest>;
  const named = [{ role: 'developer', content: 'Be short', name: 'boss' }, { role: 'user', content: 'What is the weather in Pune?', name: 'ann' }] as ChatRequest['messages'];

  it.each(listed)('%s: plain, streamed and with a forced tool, whatever fields the caller sends', async (_id, p, m) => {
    const plain = await of(p).chat(chat('', { ...awkward, messages: named }), m, opts());
    expect(plain).toMatchObject({ model: m.id, choices: [{ message: { content: expect.stringMatching(/\w/) } }] });
    const chunks = await collect(of(p).chatStream(chat('', { ...awkward, messages: named }), m, opts()));
    expect(chunks.at(-1)?.usage?.completion_tokens).toBeGreaterThan(0);
    const tool = await of(p).chat(chat('', { ...awkward, messages: named, tools: [TOOL], tool_choice: { type: 'function', function: { name: 'get_weather' } } } as Partial<ChatRequest>), m, opts());
    expect(tool.choices[0]?.message.tool_calls?.[0]?.function.name).toBe('get_weather');
  });
  it('a caller cannot switch the reasoning on', () => {
    for (const [, p, m] of listed) expect(toCompatibleBody(chat('x', awkward), m, false, {}, p.quirks)).toMatchObject(m.always ?? {});
  });
  it('names in messages stay where they are allowed', () => {
    const names = (id: string) => {
      const [, p, m] = listed.find(([x]) => x === id) as (typeof listed)[number];
      return (toCompatibleBody(chat('', { messages: named }), m, false, {}, p.quirks).messages as { name?: string }[]).map((x) => x.name);
    };
    expect([names('gpt-oss-20b'), names('deepseek-flash')]).toEqual([[undefined, undefined], ['boss', 'ann']]);
  });
  it("DeepSeek's own word for cached tokens counts", () => {
    expect(fromOpenAiUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 64 }).prompt_tokens_details.cached_tokens).toBe(64);
  });
});
