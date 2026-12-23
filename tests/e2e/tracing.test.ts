/** One key follows a request through everything: the answer, the errors, the provider, the spans, the ledger and the logs. */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { findTraceId } from '@tomato/analytics';
import { createDb, ledgerOfTrace } from '@tomato/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { adminClient, AGENT, ask, ch, clearFaults, client, eventually, fault, forgetRequests, GATEWAY, hookTeam, providerRequests, traceOf, uid } from '../helpers.ts';

const { db, pool } = createDb({ name: 'e2e-tracing', max: 1 });
let key: string;
beforeAll(async () => {
  key = await hookTeam({ rpm: 2000, budget_inr: 100 });
});
afterEach(clearFaults);
afterAll(() => pool.end());

/** The native scripts write files, Docker keeps the logs itself. */
const NATIVE = existsSync('.data/pids/gateway-1');
const allLogs = (): string =>
  NATIVE
    ? readdirSync('.data/logs').filter((f) => f.endsWith('.log')).map((f) => readFileSync(`.data/logs/${f}`, 'utf8')).join('\n')
    : execFileSync('docker', ['compose', '--env-file', '.env', '-f', 'infra/docker-compose.yml', 'logs', '--since', '10m', '--no-log-prefix', '--no-color'], { encoding: 'utf8', maxBuffer: 1024 ** 3 });
const logLines = (traceId: string): Record<string, unknown>[] => allLogs().split('\n').filter((l) => l.includes(traceId)).map((l) => JSON.parse(l));

describe('the trace id', () => {
  it('is on every answer, and the OpenAI SDK shows it as _request_id', async () => {
    const { data, response, request_id } = await client(key).chat.completions.create({ model: 'auto', messages: [{ role: 'user', content: `id ${uid()}` }] }).withResponse();
    const id = response.headers.get('x-tomato-trace-id');
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(request_id).toBe(id);
    expect((data as { _request_id?: string })._request_id).toBe(id);
  });
  it('comes from the caller when they send a traceparent or a UUID as x-request-id', async () => {
    const uuid = crypto.randomUUID();
    const r = await ask(key, `mine ${uid()}`, {}, { 'x-request-id': uuid });
    expect(r.headers.get('x-request-id')).toBe(uuid.replaceAll('-', ''));
    // The admin app and `pnpm trace` accept the form that the caller knows.
    expect(await findTraceId(ch, uuid)).toBe(uuid.replaceAll('-', ''));
  });
  it.each([
    ['a wrong key', () => ask('tmt_wrong', 'x')],
    ['a wrong field', () => ask(key, 'x', { temperature: 'hot' })],
    ['a body that is not JSON', async () => {
      const res = await fetch(`${GATEWAY}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: '{' });
      return { headers: res.headers, body: (await res.json()) as any };
    }],
    ['a path that does not exist', async () => {
      const res = await fetch(`${GATEWAY}/v1/nothing`);
      return { headers: res.headers, body: (await res.json()) as any };
    }],
  ])('is in the body and the headers of an error: %s', async (_what, call) => {
    const r = await call();
    expect(r.body.error.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(r.headers.get('x-request-id')).toBe(r.body.error.trace_id);
    expect(r.headers.get('x-tomato-trace-id')).toBe(r.body.error.trace_id);
  });
  it('is in the error at the end of a broken stream', async () => {
    await fault({ provider: 'openai', route: 'chat', mode: 'break_stream' });
    const r = await ask(key, `broken ${uid()}`, { model: 'gpt-6-luna', stream: true });
    expect(r.body).toContain(`"trace_id":"${r.headers.get('x-tomato-trace-id')}"`);
  });
  it('leads to every span, the charge in the ledger, and the provider call, which can also be found by the id of the provider', async () => {
    await forgetRequests();
    const r = await ask(key, `follow ${uid()}`, { model: 'gpt-6-luna' });
    const id = r.headers.get('x-tomato-trace-id') as string;
    const [sent] = (await providerRequests()).filter((q) => q.path.endsWith('/chat/completions'));
    expect(sent.headers['x-client-request-id']).toBe(`${id}-1`);

    const t = await traceOf(r);
    const call = t.spans.find((s) => s.name === 'provider.attempt');
    const providerId = call?.attributes['tomato.provider_request_id'] as string;
    expect(providerId).toMatch(/^req_/);
    expect(await findTraceId(ch, providerId)).toBe(id);
    expect(await findTraceId(ch, t.requests[0]?.request_id as string)).toBe(id);
    expect(await findTraceId(ch, 'req_unknown')).toBeNull();

    const charges = await eventually(async () => {
      const rows = await ledgerOfTrace(db, id, new Date());
      return rows.length > 0 && rows;
    }, 'the charge');
    expect(charges.map((c) => c.model)).toContain('gpt-6-luna');
  });
  it('opens in the admin app from any of the ids', async () => {
    const r = await ask(key, `admin ${uid()}`);
    const t = await traceOf(r);
    const admin = await adminClient('viewer');
    expect((await admin('GET', `/traces/${t.requests[0]?.trace_id}`)).status).toBe(200);
    const missing = await admin('GET', `/traces/${'f'.repeat(32)}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.trace_id).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('the logs', () => {
  it('say what failed, on which key, with the id of the provider, and which model answered in the end', async () => {
    await fault({ provider: 'openai', route: 'chat', mode: 'error', status: 500, count: 1 });
    const r = await ask(key, `log ${uid()}`, { model: 'gpt-6-luna' });
    expect(r.status).toBe(200);
    const id = r.headers.get('x-tomato-trace-id') as string;
    const lines = await eventually(async () => {
      const l = logLines(id);
      return l.some((x) => x.msg === 'request') && l;
    }, 'log lines');
    expect(lines.find((l) => l.msg === 'provider call failed')).toMatchObject({
      level: 'warn', service: 'gateway', instance: expect.any(String), trace_id: id, provider: 'openai', model: 'gpt-6-luna', kind: 'unavailable', provider_status: expect.any(Number),
      key: expect.any(String), provider_request_id: expect.any(String),
    });
    expect(lines.find((l) => l.msg === 'request')).toMatchObject({ level: 'info', status: 200, attempts: 2, asked_for: 'gpt-6-luna', tokens_out: expect.any(Number) });
  });
  it('mark a refused request as a warning with the reason', async () => {
    const r = await ask(key, 'x', { temperature: 'hot' });
    await eventually(async () => {
      const line = logLines(r.body.error.trace_id).find((l) => l.msg === 'request failed');
      if (line) expect(line).toMatchObject({ level: 'warn', status: 400, code: 'invalid_request', reason: expect.stringContaining('temperature') });
      return line;
    }, 'the line');
  });
  it('carry the id through the refund agent as well, and `pnpm trace` puts it all in one list', async () => {
    const res = await fetch(`${AGENT}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Can I return order ORD-1001?' }) });
    const id = /"trace_id":"([0-9a-f]{32})"/.exec(await res.text())?.[1] as string;
    await traceOf(id);
    await eventually(async () => (await ledgerOfTrace(db, id, new Date())).length > 0, 'the charge');
    expect(new Set(logLines(id).map((l) => l.service))).toEqual(expect.objectContaining(new Set(['gateway', 'refund-agent'])));
    const out = execFileSync('pnpm', ['-s', 'trace', id], { encoding: 'utf8' });
    for (const part of ['refund-agent', 'span agent.turn', 'span provider.attempt', 'INFO chat turn', 'INFO request', 'charged in the ledger']) expect(out).toContain(part);
    expect(out).not.toContain('Left out');
  });
});
