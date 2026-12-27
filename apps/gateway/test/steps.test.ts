import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BudgetStatus, inrToMc, periodKey, type UsageEvent } from '@tomato/shared';
import { describe, expect, it } from 'vitest';
import { BudgetGuard } from '../src/budget.ts';
import { cacheKey, cacheSkip, guardTokens, sameMeaningAllowed } from '../src/cache/keys.ts';
import { UsageSpool } from '../src/events/spool.ts';
import { spansFromOtlp } from '../src/otlp.ts';
import type { Services } from '../src/services.ts';
import { guardrailsIn } from '../src/steps/guardrails-in.ts';
import { checkOutput, prepareOutputCheck, stripFences } from '../src/steps/guardrails-out.ts';
import { parseChaos, parseRequest } from '../src/steps/parse.ts';
import { settleRequest } from '../src/steps/finalize.ts';
import { choosePolicy, route } from '../src/steps/route.ts';
import { StopCutter } from '../src/steps/stop.ts';
import { compileDetector, defaultRateCard, makeUsage } from '@tomato/shared';
import { chat, context, team } from './helpers.ts';

const services = (over: object = {}): Services =>
  ({
    config: { detector: (t: ReturnType<typeof team>) => compileDetector(t.pii), card: () => defaultRateCard(90) },
    credentials: { configured: () => true }, adapters: new Map([['openai', {}], ['anthropic', {}]]), shared: { latencyMs: () => undefined }, ...over,
  }) as unknown as Services;

describe('parsing', () => {
  const parse = (body: unknown) => { const c = context(chat('x')); parseRequest(c, body); return c; };
  it('defaults the model to auto and keeps unknown fields', () => {
    expect(parse({ messages: [{ role: 'user', content: 'x' }], foo: 1 }).req).toMatchObject({ model: 'auto', foo: 1 });
  });
  it.each([[{}, 'invalid_request'], [{ messages: [] }, 'invalid_request'], [{ ...chat('x'), n: 2 }, 'unsupported_parameter'], [{ ...chat('x'), logprobs: true }, 'unsupported_parameter'], [{ ...chat('x'), variables: { a: 1 } }, 'invalid_request']])(
    'refuses %j', (body, code) => expect(() => parse(body)).toThrow(expect.objectContaining({ code, status: 400 })));
  it.each([
    [{ model: 'auto' }, '"messages" is missing', 'messages'],
    [{ messages: [{ content: 'x' }] }, '"messages.0.role" is missing', 'messages.0.role'],
    [{ messages: 'x' }, 'Invalid request at "messages": Invalid input: expected array, received string', 'messages'],
    [undefined, 'The request has no body. Send JSON with "messages"', null],
    [null, 'The request has no body. Send JSON with "messages"', null],
    ['x', 'Invalid request: Invalid input: expected object, received string', null],
  ])('says in plain words what is wrong with %j', (body, message, param) => expect(() => parse(body)).toThrow(expect.objectContaining({ message, param })));
  it.each([['fail-provider=openai', 'openai'], [' Fail-Provider = Anthropic ', 'anthropic'], [undefined, null], ['', null]])('chaos %j', (h, p) => expect(parseChaos(h)).toBe(p));
  it.each(['fail-provider=gemini', 'fail-provider=mock', 'nonsense'])('unknown chaos %j is a 400', (h) => expect(() => parseChaos(h)).toThrow(expect.objectContaining({ code: 'unknown_chaos_provider' })));
});

describe('routing', () => {
  const plan = (t: Parameters<typeof team>[0], asked = 'auto', s = services()) => {
    const c = context(chat('x', { model: asked }), { team: team(t) });
    route(c, s, choosePolicy(c, s));
    return { route: c.route, models: c.candidates.map((x) => x.model.id) };
  };
  it('cheapest, best_quality and fastest order the models, with both providers first', () => {
    expect(plan({}).models).toEqual(['claude-haiku-5-5', 'gpt-6-luna', 'claude-sonnet-5-6', 'gpt-6-sol']);
    expect(plan({ routing: { default: 'best_quality', routes: {} } }).models).toEqual(['claude-sonnet-5-6', 'gpt-6-sol', 'claude-haiku-5-5', 'gpt-6-luna']);
    const slow = services({ shared: { latencyMs: (m: string) => ({ 'gpt-6-luna': 900, 'claude-haiku-5-5': 300, 'gpt-6-sol': 950, 'claude-sonnet-5-6': 2000 })[m] } });
    expect(plan({ routing: { default: 'fastest', routes: {} } }, 'auto', slow).models).toEqual(['claude-haiku-5-5', 'gpt-6-luna', 'gpt-6-sol', 'claude-sonnet-5-6']);
  });
  it('an unknown model uses the policy, a known one goes first, a route name picks its policy', () => {
    expect(plan({}, 'gpt-99').route).toBe('a/cheapest');
    expect(plan({}, 'gpt-6-sol')).toMatchObject({ route: 'gpt-6-sol/cheapest', models: ['gpt-6-sol', 'claude-haiku-5-5', 'gpt-6-luna', 'claude-sonnet-5-6'] });
    const t = { routing: { default: 'cheapest' as const, routes: { summaries: 'best_quality' as const } } };
    expect(plan(t, 'summaries')).toMatchObject({ route: 'summaries/best_quality' });
    expect(plan(t, 'best-quality').route).toBe('a/best_quality');
    expect(plan(t, 'constructor').route).toBe('a/cheapest');
  });
  it('keeps to the providers a team may use', () => {
    expect(plan({ allowed_providers: ['anthropic'] }).models).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-6']);
    expect(() => plan({ allowed_providers: ['anthropic'] }, 'gpt-6-sol')).toThrow(/may not use/);
  });
});

describe('guardrails before the provider', () => {
  it('replaces personal data everywhere and keeps tool JSON valid', () => {
    const c = context(chat('', {
      messages: [
        { role: 'system', content: 'Support: help@tomato.test' },
        { role: 'user', content: [{ type: 'text', text: 'I am at 9876543210' }] },
        { role: 'assistant', tool_calls: [{ id: '1', type: 'function', function: { name: 'f', arguments: '{"phone":9876543210}' } }] },
        { role: 'tool', tool_call_id: '1', content: '{"pan":"ABCPE1234F","aadhaar":"2345 6789 0123"}' },
      ],
    }));
    guardrailsIn(c, services());
    const sent = JSON.stringify(c.req);
    for (const raw of ['help@tomato', '9876543210', 'ABCPE1234F', '2345 6789 0123']) expect(sent).not.toContain(raw);
    expect(JSON.parse(c.req.messages.find((m) => m.tool_calls)?.tool_calls?.[0]?.function.arguments as string)).toEqual({ phone: '[PHONE_1]' });
    expect(JSON.parse(c.req.messages.find((m) => m.role === 'tool')?.content as string)).toEqual({ pan: '[PAN_1]', aadhaar: '[AADHAAR_1]' });
    expect(c.redaction.counts).toEqual({ EMAIL: 1, PHONE: 2, PAN: 1, AADHAAR: 1 });
  });
  it('tells the model what a placeholder is, after the instructions of the caller, and only when there is one', () => {
    const run = (messages: object[]) => {
      const c = context(chat('', { messages } as never));
      guardrailsIn(c, services());
      return c.req.messages;
    };
    const [rules, note, question] = run([{ role: 'system', content: 'Be kind.' }, { role: 'user', content: 'Call 9876543210, not ravi@example.com' }]);
    expect([rules?.content, question?.content]).toEqual(['Be kind.', 'Call [PHONE_1], not [EMAIL_1]']);
    expect(note).toMatchObject({ role: 'system', content: expect.stringContaining('such as [PHONE_1], [EMAIL_1] stands for the real value') });
    expect(JSON.stringify(note)).not.toMatch(/9876543210|ravi/);
    expect(run([{ role: 'user', content: 'How do I cook rice?' }])).toEqual([{ role: 'user', content: 'How do I cook rice?' }]);
  });
  it('blocks a topic in the message or in a prompt variable, after cleaning the trace', () => {
    const blocked = team({ blocked_topics: ['politics'] });
    const c = context(chat('Who should I vote for? Call 9876543210'), { team: blocked });
    expect(() => guardrailsIn(c, services())).toThrow(expect.objectContaining({ code: 'blocked_topic', status: 400 }));
    expect(JSON.stringify(c.req)).not.toContain('9876543210');
    expect(() => guardrailsIn(context(chat('hi', { prompt_id: 'p', variables: { q: 'the election' } }), { team: blocked }), services())).toThrow(/politics/);
    expect(() => guardrailsIn(context(chat('How do I cook rice?'), { team: blocked }), services())).not.toThrow();
  });
});

describe('personal data outside the message text', () => {
  it('is replaced in schema values, links and refusals, and unknown fields are left out', () => {
    const c = context(
      chat('', {
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'https://x.test/a.png?phone=9876543210' } }] },
          { role: 'assistant', content: null, refusal: 'I cannot call 9876543210', surprise: 'ravi@example.com' } as never,
          { role: 'user', content: 'ok' },
        ],
        tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: { description: { type: 'string', enum: ['9876543210', 'ravi@example.com'] } } } } }],
      }),
    );
    guardrailsIn(c, services());
    const sent = JSON.stringify(c.req);
    expect(sent).not.toMatch(/9876543210|ravi@/);
    expect(sent).toContain('"enum":["[PHONE_1]","[EMAIL_1]"]');
    expect(sent).toContain('a.png?phone=[PHONE_1]');
  });
});

describe('JSON output', () => {
  const format = (schema: Record<string, unknown>) => ({ response_format: { type: 'json_schema' as const, json_schema: { name: 'x', schema } } });
  it('checks the real value, not the placeholder', () => {
    const c = context(chat('my number is 9876543210', format({ type: 'object', properties: { phone: { type: 'string', pattern: '^[0-9]{10}$' } }, required: ['phone'] })));
    const check = prepareOutputCheck(c);
    guardrailsIn(c, services());
    if (!check) throw new Error('no check');
    expect(checkOutput(c, check, '```json\n{"phone":"[PHONE_1]"}\n```')).toBeNull();
    expect(checkOutput(c, check, '{"phone":"abc"}')).toMatch(/pattern/);
    expect(checkOutput(c, check, 'Sure! {')).toMatch(/not valid JSON/);
  });
  it('a broken schema is a 400 before anything is spent', () => {
    expect(() => prepareOutputCheck(context(chat('x', format({ type: 'nope' }))))).toThrow(expect.objectContaining({ status: 400 }));
  });
  it('what is wrong with an answer is told without personal data', () => {
    const c = context(chat('count per phone: 9876543210', format({ type: 'object', additionalProperties: { type: 'number' } })));
    const check = prepareOutputCheck(c);
    guardrailsIn(c, services());
    expect(check && checkOutput(c, check, '{"[PHONE_1]":"delivered"}')).toBe('/[PHONE_1] must be number');
  });
  it.each(['https://json-schema.org/draft/2020-12/schema', 'https://json-schema.org/draft/2019-09/schema', 'http://json-schema.org/draft-07/schema#', 'http://json-schema.org/draft-04/schema#'])('accepts a schema that names %s', ($schema) => {
    const check = prepareOutputCheck(context(chat('x', format({ $schema, type: 'object', properties: { a: { type: 'number' } }, required: ['a'] }))));
    expect(check?.({ a: 1 })).toBeNull();
    expect(check?.({})).toMatch(/required/);
  });
  it('a pattern that would hang a normal regex engine is harmless', () => {
    const c = context(chat('x', format({ type: 'object', properties: { a: { type: 'string', pattern: '^(a+)+$' } } })));
    const check = prepareOutputCheck(c);
    const started = Date.now();
    expect(check?.({ a: `${'a'.repeat(50_000)}!` })).toMatch(/pattern/);
    expect(Date.now() - started).toBeLessThan(500);
  });
  it('strips code fences', () => expect(stripFences('```json\n{"a":1}\n```')).toBe('{"a":1}'));
});

describe('stop sequences made by the gateway', () => {
  const run = (stops: string[], parts: string[]) => { const s = new StopCutter(stops); return parts.map((p) => s.push(p)).join('') + s.flush(); };
  it('cuts at a sequence that is split over chunks', () => expect(run(['END'], ['one E', 'N', 'D two'])).toBe('one '));
  it('gives back text that only looked like one', () => expect(run(['END'], ['one E', 'N', 'O two E'])).toBe('one ENO two E'));
  it('uses the earliest of several', () => expect(run(['b', 'a'], ['xxab'])).toBe('xx'));
});

describe('cache keys', () => {
  const key = (c: ReturnType<typeof context>) => cacheKey(c, '1.1');
  const base = 'What is the refund window for a late grocery delivery?';
  it('changes with team, prompt, system text, route, context and settings', () => {
    const variants = [
      context(chat(base)),
      context(chat(base), { team: team({ id: 'team_b' }) }),
      context(chat(base), { prompt: { id: 'p', version: 1, redirected: false } }),
      context(chat(base), { prompt: { id: 'p', version: 2, redirected: false } }),
      context(chat(base), { route: 'a/fastest' }),
      context(chat(base, { max_tokens: 5 })),
      context(chat(base, { response_format: { type: 'json_object' } })),
      context(chat(base, { messages: [{ role: 'system', content: 's' }, { role: 'user', content: base }] })),
      context(chat(base, { messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'x' }, { role: 'user', content: base }] })),
    ].map((c) => key(c)?.exact);
    expect(new Set(variants).size).toBe(variants.length);
    expect(key(context(chat(`  ${base}\n`, { stream: true })))?.exact).toBe(variants[0]);
  });
  it('names the reason when the cache is not used', () => {
    const picture = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:x' } }] }] as never;
    const off = team({ cache: { enabled: false, ttl_s: 60, threshold: 0.95 } });
    expect([
      context(chat(base)), context(chat(base), { chaos: 'openai' }), context(chat(base), { team: off }), context(chat(base, { temperature: 0.7 })),
      context(chat(base, { tools: [{ type: 'function', function: { name: 'f' } }] })), context(chat(base, { messages: picture })), context(chat('  ')),
    ].map(cacheSkip)).toEqual([null, 'chaos', 'cache-off', 'temperature', 'tools', 'attachments', 'no-question']);
    const personal = context(chat(base));
    personal.redaction.redact('call 98765 43210');
    expect(cacheSkip(personal)).toBe('personal-data');
  });
  it.each([
    ['temperature above 0.3', context(chat(base, { temperature: 0.7 }))],
    ['tools', context(chat(base, { tools: [{ type: 'function', function: { name: 'f' } }] }))],
    ['chaos', context(chat(base), { chaos: 'openai' })],
    ['ttl 0', context(chat(base), { team: team({ cache: { enabled: true, ttl_s: 0, threshold: 0.95 } }) })],
    ['switched off', context(chat(base), { team: team({ cache: { enabled: false, ttl_s: 60, threshold: 0.95 } }) })],
    ['a picture', context(chat('', { messages: [{ role: 'user', content: [{ type: 'image_url' }] }] }))],
  ])('is not used with %s', (_, c) => expect(key(c)).toBeNull());
  it('is not used when personal data was found', () => {
    const c = context(chat('Where is my order? Call 9876543210'));
    guardrailsIn(c, services());
    expect(key(c)).toBeNull();
  });
  it.each([
    ['two words that trade places', 'What is the train fare from Mumbai to Nagpur city?', 'What is the train fare from Nagpur to Mumbai city?'],
    ['two words that trade places', 'How do I convert a Word document into a PDF file?', 'How do I convert a PDF document into a Word file?'],
    ['one word exchanged', 'Does the train to Goa have a sleeper coach available?', 'Does the bus to Goa have a sleeper coach available?'],
    ['one word exchanged', 'Can I schedule an order for tomorrow evening, please?', 'Can I schedule an order for tomorrow morning, please?'],
  ])('real embeddings find these nearly equal, the guard does not: %s', (_, a, b) => {
    const [ka, kb] = [a, b].map((q) => key(context(chat(q))));
    expect(ka && kb && sameMeaningAllowed(ka, kb)).toBe(false);
  });

  it('a paraphrase, a part moved to the front and a plural may still share an answer', () => {
    const ok = (a: string, b: string) => {
      const [ka, kb] = [a, b].map((q) => key(context(chat(q))));
      return ka && kb && sameMeaningAllowed(ka, kb);
    };
    expect(ok('Which vegetables grow well in winter in Pune?', 'What vegetables are good to grow in Pune during the winter?')).toBe(true);
    expect(ok('Which spices do I need for a classic chicken biryani?', 'For a classic chicken biryani, which spices do I need?')).toBe(true);
    expect(ok('Which vegetable grows best in the winter in Pune?', 'Which vegetables grows best in the winter in Pune?')).toBe(true);
  });

  it('numbers and negations must be equal, and short questions must be the same', () => {
    expect(guardTokens('Is it ok after 7 days? I don’t know, ७')).toBe('after 7 dont 7');
    const k = key(context(chat('Can I return an opened jar of sauce after 7 days?')));
    const same = (question: string) => k && sameMeaningAllowed(k, { question, guardTokens: guardTokens(question) });
    expect(same('After 7 days, may I return a jar of sauce that I opened?')).toBe(true);
    expect(same('Can I return an opened jar of sauce after 10 days?')).toBe(false);
    expect(same('Can I not return an opened jar of sauce after 7 days?')).toBe(false);
    const short = key(context(chat('Capital of France?')));
    expect(short && sameMeaningAllowed(short, { question: 'capital of france', guardTokens: '' })).toBe(true);
    expect(short && sameMeaningAllowed(short, { question: 'Capital of Spain?', guardTokens: '' })).toBe(false);
  });
  it.each([
    ['What is 12 + 5?', 'What is 12 - 5?'], ['12 * 5', '12 / 5'], ['Is C++ hard to learn?', 'Is C# hard to learn?'], ['What is 2⁵?', 'What is 25?'],
    ['Is -5 even?', 'Is 5 even?'], ['Explain ^a+$', 'Explain ^a*$'], ['Is ₹500 a fair price for this?', 'Is $500 a fair price for this?'],
    ['What does this print?\nfor x in y:\n    print(x)\nprint(1)', 'What does this print?\nfor x in y:\n    print(x)\n    print(1)'],
  ])('"%s" and "%s" never share an answer', (a, b) => {
    const [ka, kb] = [key(context(chat(a))), key(context(chat(b)))];
    expect(ka?.exact).not.toBe(kb?.exact);
    expect(ka && kb && sameMeaningAllowed(ka, kb)).toBe(false);
  });
  it('a hyphen inside a word means nothing', () => {
    const k = key(context(chat('Do you offer cash-on-delivery for orders in Pune today?')));
    const q = 'Do you offer cash on delivery for orders in Pune today?';
    expect(k && sameMeaningAllowed(k, { question: q, guardTokens: guardTokens(q) })).toBe(true);
  });
});

it('a request is added to the shared spend once, also when the caller leaves while it is being added', async () => {
  let calls = 0;
  const redis = { pipeline: () => redis, incrby: () => redis, expire: () => redis, exec: async () => [] };
  const s = services({ budget: { record: () => {} }, redis, scripts: { spend: async () => void calls++ } });
  const c = context(chat('x'), { attempts: [{ provider: 'openai', model: 'gpt-6-luna', usage: makeUsage(10, 10), estimated: false, open: false }] });
  await Promise.all([settleRequest(c, s), settleRequest(c, s)]);
  expect(calls).toBe(1);
});

describe('budget guard', () => {
  const now = Date.now();
  const status = (over: { spent?: number; grant?: number | null; tokens?: number | null; key?: string; seq?: number } = {}): BudgetStatus => ({
    schema_version: 1, team_id: 'team_a', seq: over.seq ?? 1, status: 'allow',
    daily: { period_key: periodKey('daily', now), grant_mc: null, spent_mc: 0, grant_tokens: over.tokens ?? null, spent_tokens: 0 },
    monthly: { period_key: over.key ?? periodKey('monthly', now), grant_mc: over.grant === undefined ? inrToMc(1) : over.grant, spent_mc: over.spent ?? 0, grant_tokens: null, spent_tokens: 0 },
  });
  const guard = (s: BudgetStatus) => ({ g: new BudgetGuard(() => s), t: team() });
  it('a budget of 0 refuses the first request, and the message names rupees and the reset', () => {
    const { g, t } = guard(status({ grant: 0 }));
    expect(() => g.check(t)).toThrow(expect.objectContaining({ code: 'budget_exceeded', status: 429, message: expect.stringMatching(/monthly budget of ₹0\.00.*IST/) }));
  });
  it('counts what this gateway spent since the last known balance, and starts again when a new one arrives', () => {
    const { g, t } = guard(status({ spent: inrToMc(0.5) }));
    g.record(t, inrToMc(0.4), 100, now);
    expect(() => g.check(t)).not.toThrow();
    g.record(t, inrToMc(0.1), 100, now);
    expect(() => g.check(t)).toThrow(/budget/);
    g.onStatus(status({ seq: 2 }));
    expect(() => g.check(t)).not.toThrow();
  });
  it('enforces token budgets', () => {
    const { g, t } = guard(status({ tokens: 100 }));
    g.record(t, 0, 100, now);
    expect(() => g.check(t)).toThrow(/100 tokens/);
  });
  it('a new period starts without the old spend but with the old debt', () => {
    expect(guard(status({ key: '2020-01', spent: inrToMc(1.25) })).g.grants('team_a').monthly.mc).toBe(inrToMc(0.75));
  });
  it('stops everyone in a pool at the daily cap, and not the other pool', () => {
    const { g, t } = guard(status({ grant: null }));
    g.setPools(periodKey('daily', now), inrToMc(100_000), 0);
    expect(() => g.check(t)).not.toThrow();
    expect(() => g.check(team({ created_via_eval_hook: true }))).toThrow(/daily spending cap/);
  });
});

describe('usage spool', () => {
  const event = (id: string) => ({ event_id: id }) as UsageEvent;
  it('keeps events over a restart and sends them once Kafka is back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spool-'));
    const a = new UsageSpool(dir);
    await a.open();
    await Promise.all(['1', '2', '3'].map((id) => a.append(event(id))));
    await writeFile(join(dir, 'torn.ndjson'), '{"event_id":"4"}\n{"event_id":"5');
    const b = new UsageSpool(dir);
    await b.open();
    expect(b.depth).toBe(4);
    expect(await b.drain(() => Promise.reject(new Error('down')))).toBe(0);
    expect(b.depth).toBe(4);
    const got = new Set<string>();
    await b.drain(async (e) => { if (e.event_id === '2' && !got.has('2x')) { got.add('2x'); throw new Error('one fails'); } got.add(e.event_id); });
    expect(b.depth).toBe(1);
    await b.drain(async (e) => void got.add(e.event_id));
    expect([...got].sort()).toEqual(['1', '2', '2x', '3', '4']);
    expect(b.depth).toBe(0);
    expect(await readdir(dir)).toEqual([]);
  });
});

it('spans sent by agents are cleaned and cut', () => {
  const [span] = spansFromOtlp(
    { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'refund-agent' } }] }, scopeSpans: [{ spans: [{
      traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'get_order', startTimeUnixNano: '1000000000', endTimeUnixNano: '1500000000', status: { code: 2 },
      attributes: [{ key: 'output.value', value: { stringValue: '{"phone":"9876543210"}' } }, { key: 'n', value: { intValue: '3' } }],
    }] }] }] },
    team(), compileDetector(team().pii),
  );
  expect(span).toMatchObject({ service: 'refund-agent', duration_ms: 500, status: 'error', attributes: { n: 3 }, payload: { output: '{"phone":"[PHONE]"}' } });
});
