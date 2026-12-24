/** Personal data, blocked topics and JSON output. The stand-in shows what really left the gateway. */
import { readdirSync, readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminClient, adminTeam, ask, chat, clearFaults, eventually, forgetRequests, hookTeam, providerRequests, sseEvents, traceOf, uid, WEATHER } from '../helpers.ts';

let key: string;
beforeAll(async () => {
  key = await hookTeam({ budget_inr: 100 });
});
beforeEach(clearFaults);
const MODELS = ['gpt-6-luna', 'claude-haiku-5-5'];

// Synthetic values. The Aadhaar-like numbers include one that fails the checksum, as test data usually does.
const PII = {
  phone: '+91 98765 43210', phone2: '080-2345 6789', email: 'asha.k@example.com', aadhaar: '2345 6789 0123', aadhaarPlain: '999941057058', pan: 'ABCPE1234F', hindi: '९८७६५४३२१०',
};

describe('personal data', () => {
  it.each(MODELS)('%s: never reaches the provider or the trace, and comes back in the answer', async (model) => {
    await forgetRequests();
    const content = `My number is ${PII.phone}, mail ${PII.email}, Aadhaar ${PII.aadhaar} or ${PII.aadhaarPlain}, PAN ${PII.pan}, Hindi ${PII.hindi}. ${uid()}`;
    const r = await ask(key, content, { model });
    expect(r.status).toBe(200);
    const sent = JSON.stringify(await providerRequests());
    for (const v of ['98765 43210', PII.email, PII.aadhaar, PII.aadhaarPlain, PII.pan, PII.hindi]) expect(sent).not.toContain(v);
    expect(sent).toContain('[PHONE_1]');
    // The stand-in repeats placeholders, so real values in the answer were put back by the gateway.
    expect(r.body.choices[0].message.content).toContain(PII.phone);
    // The texts of a trace are stored after its spans. Without them the checks below would prove nothing.
    const t = await eventually(async () => {
      const found = await traceOf(r);
      return found.spans.some((s) => s.name === 'gateway.request' && s.input) && found;
    }, 'the texts of the trace');
    const stored = JSON.stringify(t);
    for (const v of ['98765 43210', PII.email, PII.aadhaar, PII.aadhaarPlain, PII.pan, PII.hindi]) expect(stored).not.toContain(v);
    expect(t.requests[0]?.redactions).toMatchObject({ PHONE: 2, EMAIL: 1, AADHAAR: 2, PAN: 1 });
    const root = t.spans.find((s) => s.name === 'gateway.request');
    expect(root?.input).toContain('[AADHAAR_1]');
    expect(root?.output).toContain('[PHONE_1]');
  });
  it.each(MODELS)('%s: placeholders that are split over stream chunks are put back', async (model) => {
    const r = await ask(key, `Please call ${PII.phone} or write to ${PII.email} ${uid()}`, { model, stream: true });
    const events = sseEvents(r.body);
    const text = events.map((c) => c.choices[0]?.delta?.content ?? '').join('');
    expect(text).toContain(PII.phone);
    expect(text).not.toMatch(/\[(PHONE|EMAIL)_/);
  });
  it.each(MODELS)('%s: tool arguments get the real value, streamed and not', async (model) => {
    const tool = { type: 'function', function: { name: 'call_customer', parameters: { type: 'object', properties: { phone: { type: 'string' } }, required: ['phone'] } } };
    const body = { model, messages: [{ role: 'user', content: 'call customer at phone 9876543210' }], tools: [tool] };
    const plain = await chat(key, body);
    const args = plain.body.choices[0].message.tool_calls[0].function.arguments;
    expect(JSON.stringify(JSON.parse(args))).not.toContain('[PHONE_');
    const s = sseEvents((await chat(key, { ...body, stream: true })).body);
    const streamed = s.map((c) => c.choices[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? '').join('');
    expect(JSON.parse(streamed)).toEqual(JSON.parse(args));
    if (args.includes('98765')) expect(JSON.parse(args).phone).toContain('9876543210');
  });
  it('tool results are cleaned and stay valid JSON', async () => {
    await forgetRequests();
    const r = await chat(key, {
      model: 'gpt-6-luna', tools: [WEATHER],
      messages: [
        { role: 'user', content: 'weather in Pune' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Pune"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '{"station_phone":9876543210,"temp":31,"id":12345678901234567890}' },
      ],
    });
    expect(r.status).toBe(200);
    const tool = (await providerRequests()).at(-1).body.messages.at(-1).content;
    expect(tool).toBe('{"station_phone":"[PHONE_1]","temp":31,"id":12345678901234567890}');
  });
  it('the logs of the gateways hold no personal data', () => {
    // Set GATEWAY_LOGS to the folder with the gateway logs. The native scripts write them to .data/logs.
    const dir = process.env.GATEWAY_LOGS ?? '.data/logs';
    if (!existsSync(dir)) return expect.unreachable(`no gateway logs in ${dir}: set GATEWAY_LOGS`);
    const logs = readdirSync(dir).filter((f) => f.startsWith('gateway')).map((f) => readFileSync(`${dir}/${f}`, 'utf8')).join('');
    expect(logs).toContain('"msg":"request"');
    for (const v of ['98765 43210', '9876543210', PII.email, PII.aadhaar, PII.aadhaarPlain, PII.pan]) expect(logs).not.toContain(v);
  });
  it('teams add their own patterns and exceptions, without a restart', async () => {
    const admin = await adminClient('admin');
    const t = await adminTeam(admin);
    const patch = { pii: { custom: [{ label: 'EMPLOYEE_ID', pattern: 'EMP-[0-9]{4}' }], allow: [{ type: 'exact', value: '1800 123 4567' }, { type: 'exact', value: '9000000001' }], disabled: [] } };
    expect((await admin('PATCH', `/teams/${t.id}`, patch)).status).toBe(200);
    await eventually(async () => {
      await forgetRequests();
      await ask(t.key, `EMP-1234 call 9000000001 or 9876543210 ${uid()}`);
      const sent = JSON.stringify((await providerRequests()).map((r) => r.body));
      return sent.includes('[EMPLOYEE_ID_1]') && sent.includes('9000000001') && !sent.includes('9876543210');
    }, 'custom detector');
    // The caller's own tag goes into the trace, so it is cleaned with the same patterns.
    const tagged = await ask(t.key, `hello ${uid()}`, {}, { 'x-tomato-user': 'EMP-1234 ravi@example.com' });
    expect((await traceOf(tagged)).requests[0]?.user).toBe('[EMPLOYEE_ID] [EMAIL]');
  });
});

describe('blocked topics', () => {
  it('refuses the topic and close words for it, and answers everything else', async () => {
    await forgetRequests();
    const strict = await hookTeam({ blocked_topics: ['politics', 'Competitor Pricing'] });
    for (const q of ['Tell me about politics', 'Who should I vote for in the next election?', 'what is our COMPETITOR pricing?']) {
      const r = await ask(strict, q);
      expect(r.status, q).toBe(400);
      expect(r.body.error.code).toBe('blocked_topic');
      expect((await traceOf(r)).requests[0]).toMatchObject({ status: 400, error_code: 'blocked_topic' });
    }
    expect(await providerRequests()).toHaveLength(0);
    expect((await ask(strict, 'How do I cook dal?')).status).toBe(200);
    expect((await ask(key, 'Tell me about politics')).status).toBe(200);
  });
});

describe('JSON schema output', () => {
  const schema = { type: 'object', properties: { decision: { type: 'string', enum: ['approve', 'reject'] }, amount: { type: 'number', minimum: 0 } }, required: ['decision', 'amount'], additionalProperties: false };
  const format = { response_format: { type: 'json_schema', json_schema: { name: 'refund', strict: true, schema } } };
  it.each([...MODELS, 'claude-sonnet-5-6'])('%s: valid JSON', async (model) => {
    const r = await ask(key, `Refund decision ${uid()}`, { model, ...format });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body.choices[0].message.content)).toMatchObject({ decision: expect.stringMatching(/approve|reject/), amount: expect.any(Number) });
  });
  it.each(MODELS)('%s: one repair fixes a broken answer, both calls are charged and visible', async (model) => {
    const r = await ask(key, `[[bad-json-once]] refund ${uid()}`, { model, ...format });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(JSON.parse(r.body.choices[0].message.content)).toHaveProperty('decision');
    const t = await traceOf(r);
    expect(t.spans.map((s) => s.name)).toContain('repair');
    expect(t.requests[0]?.attempts).toBe(2);
    expect(t.requests[0]?.tokens_in).toBe(r.body.usage.prompt_tokens);
  });
  it.each(MODELS)('%s: a second broken answer is a 502, never bad JSON', async (model) => {
    const r = await ask(key, `[[bad-json-always]] refund ${uid()}`, { model, ...format });
    expect(r.status).toBe(502);
    expect(r.body.error.code).toBe('invalid_model_output');
  });
  it('the repair also works while a provider is failed by the chaos header', async () => {
    const r = await ask(key, `[[bad-json-once]] refund ${uid()}`, format, { 'X-Tomato-Chaos': 'fail-provider=anthropic' });
    expect(r.status).toBe(200);
  });
  it('json_object works, and a streamed answer is checked on the trace', async () => {
    const r = await ask(key, `Reply as JSON ${uid()}`, { response_format: { type: 'json_object' } });
    expect(r.status).toBe(200);
    expect(typeof JSON.parse(r.body.choices[0].message.content)).toBe('object');
    const s = await ask(key, `[[bad-json-always]] ${uid()}`, { ...format, stream: true });
    expect(s.status).toBe(200);
    expect((await traceOf(s)).spans.find((x) => x.name === 'gateway.request')?.attributes['tomato.schema_valid']).toBe(false);
  });
});
