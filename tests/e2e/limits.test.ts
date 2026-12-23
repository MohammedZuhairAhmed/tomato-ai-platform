/** Rate limits, budgets and the ledger. */
import { createDb, desc, eq, schema } from '@tomato/db';
import { createRedis } from '@tomato/redis';
import { EMBEDDING_MODEL, inrToMc } from '@tomato/shared';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { adminClient, adminTeam, ask, chaos, clearFaults, client, eventually, GATEWAY, GATEWAY_2, hookTeam, sleep, traceOf, uid } from '../helpers.ts';

const { db, pool } = createDb({ name: 'e2e' });
const redis = createRedis({ timeoutMs: 1000 });
beforeEach(clearFaults);
afterAll(async () => {
  redis.disconnect();
  await pool.end();
});
const teamIdOf = async (r: Awaited<ReturnType<typeof ask>>) => (await traceOf(r)).requests[0]?.team_id as string;
const ledger = (teamId: string) => db.select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.teamId, teamId)).orderBy(desc(schema.ledgerEntries.recordedAt));
const balance = async (teamId: string, period: 'daily' | 'monthly') => (await db.select().from(schema.balances).where(eq(schema.balances.teamId, teamId))).find((b) => b.period === period);

describe('requests per minute', () => {
  it('rpm 5: five pass and the sixth is a clear 429, one after the other', async () => {
    const key = await hookTeam({ rpm: 5 });
    for (let i = 0; i < 5; i++) expect((await ask(key, `n${i} ${uid()}`)).status).toBe(200);
    const sixth = await ask(key, 'one more');
    expect(sixth.status).toBe(429);
    expect(sixth.body.error).toMatchObject({ code: 'rate_limit_exceeded', type: 'rate_limit_exceeded' });
    expect(sixth.body.error.message).toMatch(/5 requests per minute.*Try again in \d+ s/);
    const wait = Number(sixth.headers.get('retry-after'));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(60);
  });
  it('holds when requests arrive together at both gateways', async () => {
    const key = await hookTeam({ rpm: 5 });
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => ask(key, `p${i} ${uid()}`, {}, {}, i % 2 ? GATEWAY : GATEWAY_2)));
    expect(all.filter((r) => r.status === 200)).toHaveLength(5);
    expect(all.filter((r) => r.status === 429)).toHaveLength(15);
  });
  it('cache hits and chaos requests count as requests too', async () => {
    const key = await hookTeam({ rpm: 3 });
    const statuses = [];
    for (const h of [{}, {}, chaos('openai'), {}]) statuses.push((await ask(key, 'the same question every time, please answer', {}, h)).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });
  it('rpm 0 refuses everything', async () => expect((await ask(await hookTeam({ rpm: 0 }), 'x')).status).toBe(429));
  it('the OpenAI SDK sees a RateLimitError', async () => {
    const c = client(await hookTeam({ rpm: 1 }));
    const go = () => c.chat.completions.create({ model: 'auto', messages: [{ role: 'user', content: 'x' }] });
    await go();
    await expect(go()).rejects.toMatchObject({ status: 429, code: 'rate_limit_exceeded' });
  });
  it('tokens per minute are limited per team', async () => {
    const admin = await adminClient();
    const t = await adminTeam(admin, { tpm: 200 });
    const long = `${uid()} ${'word '.repeat(150)}`;
    expect((await ask(t.key, long)).status).toBe(200);
    const second = await ask(t.key, `${long}!`);
    expect(second.status).toBe(429);
    expect(second.body.error.message).toMatch(/200 tokens per minute/);
  });
});

describe('budgets', () => {
  it('budget 0 refuses the first request, on both gateways', async () => {
    const key = await hookTeam({ budget_inr: 0 });
    for (const g of [GATEWAY, GATEWAY_2]) {
      const r = await ask(key, 'x', {}, {}, g);
      expect(r.status).toBe(429);
      expect(r.body.error).toMatchObject({ code: 'budget_exceeded', type: 'budget_exceeded', period: 'monthly' });
      expect(r.body.error.message).toMatch(/₹0\.00.*resets on .*IST/);
      expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    }
  });

  it.each([['one gateway', [GATEWAY]], ['two gateways in turn', [GATEWAY, GATEWAY_2]]])('a tiny budget stops the very next request after it is used up: %s', async (_, gateways) => {
    // Rs 0.01 is about 6 requests of this size.
    const key = await hookTeam({ budget_inr: 0.01 });
    let spent = 0;
    let refused = false;
    for (let i = 0; i < 40; i++) {
      const r = await ask(key, `count ${i} ${uid()}`, {}, {}, gateways[i % gateways.length]);
      if (r.status === 429) {
        expect(r.body.error.code).toBe('budget_exceeded');
        refused = true;
        break;
      }
      expect(spent).toBeLessThan(10);
      spent += Number(r.headers.get('x-tomato-credits'));
    }
    expect(refused).toBe(true);
    expect(spent).toBeGreaterThanOrEqual(10);
    expect(spent).toBeLessThan(13);
  });

  it('streams are charged before they end, so the next request sees it', async () => {
    const key = await hookTeam({ budget_inr: 0.001 });
    expect((await ask(key, `s ${uid()}`, { stream: true })).status).toBe(200);
    expect((await ask(key, `s ${uid()}`, { stream: true })).status).toBe(429);
  });

  it('20 requests at the same moment overshoot by at most what was in flight, and the debt is recorded', async () => {
    const key = await hookTeam({ budget_inr: 0.002, rpm: 1000 });
    const all = await Promise.all(Array.from({ length: 20 }, () => ask(key, `burst ${uid()}`)));
    const ok = all.filter((r) => r.status === 200);
    expect(ok.length).toBeGreaterThan(0);
    expect((await ask(key, 'after')).body.error?.code).toBe('budget_exceeded');
    const teamId = await teamIdOf(ok[0] as (typeof all)[number]);
    const charged = ok.reduce((n, r) => n + Number(r.headers.get('x-tomato-credits')) * 1000, 0);
    const b = await eventually(async () => {
      const x = await balance(teamId, 'monthly');
      return x && x.spentMc >= charged && x;
    }, 'ledger');
    expect(b.spentMc).toBe(Math.round(charged));
    expect(b.spentMc).toBeGreaterThan(inrToMc(0.002));
  });

  it('the ledger matches the provider token counts, charges each request once, and leaves cache hits out', async () => {
    const key = await hookTeam();
    const q = `What does a mango lassi contain, please? ${uid()}`;
    const first = await ask(key, q);
    const hit = await ask(key, q);
    expect(hit.headers.get('x-tomato-cache')).toBe('hit');
    expect(hit.headers.get('x-tomato-credits')).toBe('0');
    const streamed = await client(key).chat.completions.create({ model: 'gpt-6-luna', messages: [{ role: 'user', content: `s ${uid()}` }], stream: true, stream_options: { include_usage: true } });
    let usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null | undefined;
    for await (const c of streamed) usage = c.usage ?? usage;
    const teamId = await teamIdOf(first);
    const rows = await eventually(async () => {
      const l = (await ledger(teamId)).filter((e) => e.kind === 'usage');
      return l.length >= 2 && l;
    }, 'ledger rows');
    await sleep(1500);
    expect((await ledger(teamId)).filter((e) => e.kind === 'usage')).toHaveLength(2);
    expect(rows.map((e) => e.tokens).sort()).toEqual([first.body.usage.total_tokens, usage?.total_tokens].sort());
    const charge = rows.find((e) => e.traceId === first.headers.get('x-tomato-trace-id'));
    expect(-(charge?.amountMc ?? 0)).toBe(Math.round(Number(first.headers.get('x-tomato-credits')) * 1000));
  });

  it('a client that repeats a trace id still pays for every request', async () => {
    const key = await hookTeam();
    const id = `${Date.now().toString(16).padStart(16, '0')}${'c'.repeat(16)}`;
    const headers = { traceparent: `00-${id}-00f067aa0ba902b7-01` };
    for (let i = 0; i < 3; i++) await ask(key, `same trace ${i} ${uid()}`, {}, headers);
    await eventually(async () => (await db.select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.traceId, id))).filter((e) => e.model !== EMBEDDING_MODEL.id).length === 3, 'three charges');
  });

  it('limits, token budgets and top-ups made by an admin take effect without a restart', async () => {
    const admin = await adminClient();
    const t = await adminTeam(admin, { budgets: [{ period: 'daily', limit_inr: null, limit_tokens: 10 }] });
    expect((await ask(t.key, `a ${uid()}`)).status).toBe(200);
    const over = await ask(t.key, `b ${uid()}`);
    expect(over.status).toBe(429);
    expect(over.body.error.message).toMatch(/daily budget of 10 tokens/);
    expect((await admin('PUT', `/teams/${t.id}/budgets`, { period: 'daily', limit_inr: 0.001, limit_tokens: null })).status).toBeLessThan(300);
    await eventually(async () => /₹0\.001/.test((await ask(t.key, `c ${uid()}`)).body.error?.message ?? ''), 'rupee limit in the message');
    expect((await admin('POST', `/teams/${t.id}/top-up`, { period: 'daily', amount_inr: 1, reason: 'test' })).status).toBeLessThan(300);
    for (const g of [GATEWAY, GATEWAY_2]) await eventually(async () => (await ask(t.key, `d ${uid()}`, {}, {}, g)).status === 200, 'top-up');
    const kinds = (await ledger(t.id)).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['opening', 'limit_change', 'top_up', 'usage']));
  });
});

it('a revoked key stops working on both gateways within seconds', async () => {
  const admin = await adminClient();
  const t = await adminTeam(admin);
  const made = await admin('POST', `/teams/${t.id}/keys`, { name: 'second' });
  const second = made.body.api_key as string;
  for (const g of [GATEWAY, GATEWAY_2]) expect((await ask(second, 'x', {}, {}, g)).status).toBe(200);
  expect((await admin('DELETE', `/keys/${made.body.key?.key_id ?? made.body.key_id}`, { reason: 'test' })).status).toBeLessThan(300);
  for (const g of [GATEWAY, GATEWAY_2]) await eventually(async () => (await ask(second, 'x', {}, {}, g)).status === 401, 'revocation', 5000);
  expect((await ask(t.key, 'x')).status).toBe(200);
});
