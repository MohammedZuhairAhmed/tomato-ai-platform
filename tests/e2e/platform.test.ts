/** The refund agent, evals, traces and dashboards on the running system. */
import { createDb, desc, eq, schema } from '@tomato/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN, type AdminClient, adminClient, AGENT, ask, chaos, clearFaults, eventually, hookTeam, type Json, KEYS, sleep, traceOf, uid } from '../helpers.ts';

const { db, pool } = createDb({ name: 'e2e' });
let admin: AdminClient;
beforeAll(async () => {
  admin = await adminClient();
});
beforeEach(clearFaults);
afterAll(() => pool.end());

async function talk(message: string, conversation_id?: string): Promise<{ text: string; tools: string[]; done: Json; events: Json[] }> {
  const res = await fetch(`${AGENT}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, conversation_id }) });
  expect(res.status).toBe(200);
  const events = (await res.text()).split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  return {
    text: events.filter((e) => e.type === 'text' || e.type === 'delta' || e.type === 'text-delta').map((e) => e.text ?? e.delta ?? '').join(''),
    tools: events.filter((e) => /tool/.test(e.type) && e.name).map((e) => e.name), done: events.find((e) => e.type === 'done'), events,
  };
}

describe('refund agent through the gateway', () => {
  it('refunds an eligible order once, with checks before money, and its trace is one tree', async () => {
    const orders = await db.select().from(schema.demoOrders);
    const refunded = new Set((await db.select().from(schema.demoRefunds)).map((r) => r.orderId));
    const fresh = Date.now() - 5 * 86_400_000;
    const order = orders.find((o) => o.status === 'delivered' && !refunded.has(o.id) && !o.refundedAt && o.amountInr < 3000 && o.deliveredAt && o.deliveredAt.getTime() > fresh);
    if (!order) throw new Error('no eligible demo order left: run pnpm db:seed again');
    const r = await talk(`I want a refund for order ${order.id}, it arrived broken`);
    expect(r.done, JSON.stringify(r.events.at(-1))).toBeTruthy();
    const mine = await db.select().from(schema.demoRefunds).where(eq(schema.demoRefunds.orderId, order.id));
    expect(mine).toHaveLength(1);
    expect(mine[0]?.amountInr).toBe(order.amountInr);

    const t = await eventually(async () => {
      const x = await traceOf(r.done.trace_id);
      return x.spans.some((s) => s.name.includes('issue_refund')) && x.requests.length >= 2 && x;
    }, 'agent trace', 15_000);
    expect(new Set(t.spans.map((s) => s.service))).toEqual(new Set(['refund-agent', 'gateway']));
    expect(t.requests.every((q) => q.team === 'refund-agent' && q.prompt_version >= 1)).toBe(true);
    // Customer phone numbers from the order lookup were cleaned before they were stored.
    expect(JSON.stringify(t)).not.toContain(order.customerPhone.replace(/\D/g, '').slice(-10));
    expect(JSON.stringify(t)).not.toContain(order.customerEmail);

    const again = await talk(`Refund order ${order.id} again please`);
    expect(again.done).toBeTruthy();
    expect(await db.select().from(schema.demoRefunds).where(eq(schema.demoRefunds.orderId, order.id))).toHaveLength(1);
  });
  it('asks for an order id, and keeps the prompt version for the whole chat', async () => {
    const a = await talk('I want my money back');
    expect(a.done.prompt_version).toBeGreaterThanOrEqual(1);
    const b = await talk('Hello?', a.events[0].conversation_id);
    expect(b.done.prompt_version).toBe(a.done.prompt_version);
  });
});

it('an eval run compares two prompt versions on two models, through the gateway, and opens the gate', async () => {
  const prompt = (await db.select().from(schema.prompts).where(eq(schema.prompts.name, 'refund-resolution')))[0];
  const dataset = (await db.select().from(schema.evalDatasets).where(eq(schema.evalDatasets.name, 'refund-queries')))[0];
  if (!prompt || !dataset) throw new Error('not seeded');
  const started = await admin('POST', '/evals/runs', { dataset_id: dataset.id, prompt_id: prompt.id, versions: [1, 2], models: ['gpt-6-luna', 'claude-haiku-5-5'] });
  expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
  const run = await eventually(async () => {
    const [r] = await db.select().from(schema.evalRuns).where(eq(schema.evalRuns.promptId, prompt.id)).orderBy(desc(schema.evalRuns.createdAt)).limit(1);
    if (r?.status === 'failed') throw new Error(r.error ?? 'failed');
    return r?.status === 'done' && r;
  }, 'eval run', 55_000);
  expect(run.summary).toHaveLength(4);
  for (const s of run.summary ?? []) {
    expect(s.total).toBe(24);
    expect(s.p50_ms).toBeGreaterThan(0);
    expect(s.mean_cost_mc).toBeGreaterThan(0);
  }
  const accuracy = (v: number) => Math.min(...(run.summary ?? []).filter((s) => s.version === v).map((s) => s.accuracy));
  expect(accuracy(2)).toBeGreaterThan(accuracy(1));
  // The runs went through the gateway as the eval-runner team.
  const [result] = await db.select().from(schema.evalResults).where(eq(schema.evalResults.runId, run.id)).limit(1);
  expect((await traceOf(result?.traceId as string)).requests[0]?.team).toBe('eval-runner');

  // With this run, version 2 may go live, and the agent uses it without a deploy.
  const page = (await admin('GET', `/prompts/${prompt.id}`)).body;
  if (page.prompt.live_version !== 2) {
    const promoted = await admin('POST', `/prompts/${prompt.id}/promote`, { version: 2, expected_revision: page.prompt.revision, reason: 'better in the eval run' });
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
  }
  await eventually(async () => (await talk('hello')).done?.prompt_version === 2, 'version 2 in the agent');
}, 90_000);

describe('observability', () => {
  it('every kind of request has a trace with route, provider, tokens, rupees, latency, cache and fallback', async () => {
    const key = await hookTeam({ rpm: 1000 });
    const ok = await ask(key, `trace ${uid()}`, { user: 'x' }, { ...chaos('anthropic'), 'x-tomato-user': 'agent-7' });
    const t = await traceOf(ok);
    expect(t.requests[0]).toMatchObject({ provider: 'openai', model: 'gpt-6-luna', fallback: true, status: 200, tokens_in: ok.body.usage.prompt_tokens, tokens_out: ok.body.usage.completion_tokens, user: 'agent-7' });
    expect(Number(t.requests[0]?.cost_mc)).toBe(Math.round(Number(ok.headers.get('x-tomato-credits')) * 1000));
    expect(Number(t.requests[0]?.latency_ms)).toBeGreaterThan(0);
    const names = t.spans.map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(['gateway.request', 'auth', 'guardrails.in', 'admit', 'route', 'provider.attempt']));
    const root = t.spans.find((s) => s.name === 'gateway.request');
    expect(t.spans.filter((s) => s !== root).every((s) => s.parent_span_id === root?.span_id)).toBe(true);
    expect(root?.attributes['tomato.cost_inr']).toBeCloseTo(Number(ok.headers.get('x-tomato-credits')) / 1000, 6);
    const bad = await ask(key, 'x', { n: 3 });
    expect((await traceOf(bad)).requests[0]).toMatchObject({ status: 400, error_code: 'unsupported_parameter' });
  });
  it('a team can switch payloads off and still has its numbers', async () => {
    const team = (await admin('POST', '/teams', { name: `private-${uid()}` })).body;
    await admin('PATCH', `/teams/${team.team.id}`, { payload_logging: false });
    await sleep(2500);
    const t = await traceOf(await ask(team.api_key, `secret words ${uid()}`));
    expect(JSON.stringify(t.spans)).not.toContain('secret words');
    expect(t.requests[0]?.tokens_in).toBeGreaterThan(0);
  });
  it('the dashboard shows p50, p95, error rate, spend by team and cache hits', async () => {
    await ask(KEYS.search, `dash ${uid()}`);
    const d = await eventually(async () => {
      const r = (await admin('GET', '/dashboard?range=1h')).body;
      return JSON.stringify(r).includes('"search"') && r;
    }, 'dashboard', 15_000);
    const text = JSON.stringify(d);
    for (const word of ['p50', 'p95', 'error', 'cost_mc', 'cache_hits', 'fallbacks']) expect(text).toContain(word);
    const page = await fetch(`${ADMIN}/`, { redirect: 'manual' });
    expect(page.status).toBeGreaterThanOrEqual(300);
  });
});
