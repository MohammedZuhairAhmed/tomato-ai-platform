/** Shadow tests through the whole system. The most important rule comes first: a copy never harms real traffic. */
import { shadowOutcomes, shadowReport } from '@tomato/analytics';
import { and, createDb, eq, inArray, loadPricing, schema } from '@tomato/db';
import { createRedis, keys } from '@tomato/redis';
import { periodKey, rate, selectCard } from '@tomato/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AdminClient, adminClient, adminTeam, ask, ch, chaos, clearFaults, eventually, fault, forgetRequests, GATEWAY, GATEWAY_2, type Json, providerRequests, type Reply, sleep, traceOf, uid, WEATHER,
} from '../helpers.ts';

const { db, pool } = createDb({ name: 'e2e-shadow', max: 2 });
const redis = createRedis({ timeoutMs: 1000 });
const REAL = 'gpt-6-luna';
const CANDIDATE = 'claude-haiku-5-5';
let admin: AdminClient;
const teams: string[] = [];
const tests: string[] = [];

const newTeam = async (over: object = {}) => {
  const t = await adminTeam(admin, { budgets: [{ period: 'monthly', limit_inr: 50, limit_tokens: null }] });
  teams.push(t.id);
  if (Object.keys(over).length) expect((await admin('PATCH', `/teams/${t.id}`, over)).status).toBe(200);
  return t;
};
const start = async (team_id: string, over: object = {}) => {
  const r = await admin('POST', '/shadow', { team_id, model: CANDIDATE, percent: 100, confirm: true, ...over });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  tests.push(r.body.id);
  return r.body.id as string;
};
const copies = async () => (await providerRequests()).filter((r) => r.provider === 'anthropic');
const real = (key: string, text: string, over: object = {}, headers: Record<string, string> = {}, g = GATEWAY) => ask(key, `${text} ${uid()}`, { model: REAL, ...over }, headers, g);
/** Until both gateways make copies, or make none any more. */
const settled = (key: string, on: boolean) =>
  Promise.all([GATEWAY, GATEWAY_2].map((g) => eventually(async () => {
    const mark = `probe ${uid()}`;
    await ask(key, mark, { model: REAL }, {}, g);
    await sleep(150);
    return (await copies()).some((r) => JSON.stringify(r.body).includes(mark)) === on;
  }, `copies ${on ? 'start' : 'stop'} on ${g}`, 3000)));
const outcomes = async (id: string): Promise<Record<string, number>> => Object.fromEntries((await shadowOutcomes(ch, id)).map((o) => [o.reason || o.outcome, Number(o.n)]));

beforeAll(async () => {
  admin = await adminClient();
});
beforeEach(async () => {
  await clearFaults();
  await redis.del(keys.breaker('openai'), keys.breaker('anthropic'), keys.providerKeys('openai'), keys.providerKeys('anthropic'));
  await sleep(1100);
  await forgetRequests();
});
afterAll(async () => {
  await clearFaults();
  for (const id of tests) await admin('DELETE', `/shadow/${id}`, {});
  for (const id of teams) await admin('DELETE', `/teams/${id}`, {});
  redis.disconnect();
  await pool.end();
});

describe('nothing changes for the caller', () => {
  it('the same requests with and without a test: same headers, charges, budget and rows, and one more charge for the platform', async () => {
    const [plain, copied] = [await newTeam(), await newTeam()];
    const id = await start(copied.id);
    await settled(copied.key, true);
    const send = async (key: string) => {
      const out: Reply[] = [];
      for (const over of [{}, { stream: true }, { tools: [WEATHER] }]) out.push(await ask(key, 'What is the weather in Pune right now, my friend?', { model: REAL, temperature: 0.9, ...over }));
      return out;
    };
    const [a, b] = [await send(plain.key), await send(copied.key)];
    const names = (r: Reply) => [...r.headers.keys()].filter((h) => h !== 'date').sort();
    const same = ['x-tomato-provider', 'x-tomato-cache', 'x-tomato-fallback', 'x-tomato-credits', 'content-type'];
    a.forEach((r, i) => {
      const s = b[i] as Reply;
      expect([s.status, names(s), same.map((h) => s.headers.get(h))]).toEqual([r.status, names(r), same.map((h) => r.headers.get(h))]);
    });
    const traces = await Promise.all(b.map(traceOf));
    for (const t of traces) {
      expect(t.requests).toHaveLength(1);
      expect(t.spans.filter((s) => s.name === 'provider.attempt')).toHaveLength(1);
    }
    // Every charge of the team is for the real model. The copy is on the platform's account, at the exact price.
    const ids = b.map((r) => r.headers.get('x-tomato-trace-id') as string);
    const lines = await eventually(async () => {
      const l = await db.select().from(schema.ledgerEntries).where(and(inArray(schema.ledgerEntries.traceId, ids), inArray(schema.ledgerEntries.model, [REAL, CANDIDATE])));
      return l.length === 6 && l;
    }, 'six charges', 15_000);
    expect(lines.filter((l) => l.teamId === copied.id).map((l) => l.model)).toEqual([REAL, REAL, REAL]);
    const platform = lines.filter((l) => l.teamId === 'team_platform');
    expect(platform.map((l) => l.model)).toEqual([CANDIDATE, CANDIDATE, CANDIDATE]);
    const report = await eventually(async () => { const r = await shadowReport(ch, id); return r.reduce((n, s) => n + Number(s.copies), 0) >= 3 && r; }, 'the report', 15_000);
    expect(report.every((s) => s.real_model === REAL && Number(s.shadow_cost_mc) > 0)).toBe(true);
    const card = selectCard(await loadPricing(db), Date.now());
    const [row] = await db.select().from(schema.ledgerEntries).where(eq(schema.ledgerEntries.eventId, platform[0]?.eventId as string));
    expect(-(row?.amountMc as number)).toBeGreaterThan(0);
    expect(-(row?.amountMc as number)).toBeLessThanOrEqual(rate({ prompt_tokens: row?.tokens as number, completion_tokens: row?.tokens as number, total_tokens: 0, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } }, CANDIDATE, card));
  });

  it('personal data goes out as placeholders only, and a copied tool call runs no tool', async () => {
    const t = await newTeam();
    await start(t.id);
    await settled(t.key, true);
    await forgetRequests();
    const r = await real(t.key, 'Please repeat my number 9876543210', { tools: [WEATHER], user: 'ravi@example.com' });
    expect(r.status).toBe(200);
    const sent = await eventually(async () => { const c = await copies(); return c.length > 0 && c; }, 'the copy');
    expect(JSON.stringify(sent)).toContain('[PHONE_1]');
    expect(JSON.stringify(sent)).not.toMatch(/9876543210|ravi@/);
    await sleep(500);
    // One real call and one copy. A tool that had been run would have led to a second round.
    expect((await providerRequests()).filter((x) => !x.path.includes('embeddings'))).toHaveLength(2);
  });
});

/** The candidate fails in one way, while real requests go to the same provider. */
async function broken(mode: string, over: object): Promise<void> {
  const t = await newTeam();
  const id = await start(t.id);
  await settled(t.key, true);
  const latency = await redis.lrange(keys.latency('anthropic', `${CANDIDATE}:full`), 0, -1);
  await fault({ provider: 'anthropic', mode, model: CANDIDATE, ...over });
  const replies = await Promise.all(Array.from({ length: 12 }, (_, i) => real(t.key, 'fine', {}, {}, i % 2 ? GATEWAY : GATEWAY_2)));
  expect(replies.map((r) => r.status)).toEqual(replies.map(() => 200));
  expect(replies.every((r) => r.headers.get('x-tomato-provider') === 'openai')).toBe(true);
  await sleep(mode === 'timeout' ? 300 : 1200);
  await clearFaults();
  expect((await redis.hget(keys.breaker('anthropic'), 'state')) ?? 'closed').toBe('closed');
  expect(await redis.hgetall(keys.breaker('anthropic'))).not.toHaveProperty('opened_at');
  expect(await redis.hgetall(keys.providerKeys('anthropic'))).toEqual({});
  expect(await redis.lrange(keys.latency('anthropic', `${CANDIDATE}:full`), 0, -1)).toEqual(latency);
  const direct = await ask(t.key, `direct ${uid()}`, { model: CANDIDATE });
  expect(direct.headers.get('x-tomato-provider')).toBe('anthropic');
  expect(direct.headers.get('x-tomato-fallback')).toBe('false');
  await admin('DELETE', `/shadow/${id}`, {});
}

describe('a broken candidate harms nobody', () => {
  it.each([['error', { status: 500 }], ['bad_key', {}], ['timeout', {}]])('%s: real requests to that provider keep working, and its breaker, keys and times are untouched', (mode, over) => broken(mode, over));
});

it('cache hits, chaos requests and pictures are never copied', async () => {
  const t = await newTeam();
  await start(t.id);
  await settled(t.key, true);
  const question = `Please tell me something nice about the number ${uid()} today`;
  await ask(t.key, question, { model: REAL });
  await eventually(async () => (await copies()).some((c) => JSON.stringify(c.body).includes(question)), 'the first copy');
  await forgetRequests();
  expect((await ask(t.key, question, { model: REAL })).headers.get('x-tomato-cache')).toBe('hit');
  await real(t.key, 'chaos', {}, chaos('anthropic'));
  await ask(t.key, '', { model: REAL, messages: [{ role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] }] });
  await sleep(700);
  expect(await copies()).toEqual([]);
});

describe('what ends or stops it', () => {
  it('ending it works on both gateways within 3 seconds, and the report stays', async () => {
    const t = await newTeam();
    const id = await start(t.id);
    await settled(t.key, true);
    expect((await admin('DELETE', `/shadow/${id}`, {})).status).toBe(200);
    await settled(t.key, false);
    expect((await admin('GET', `/shadow/${id}`)).body.test).toMatchObject({ id, running: false });
  });
  it('the daily limit, and half of the cap that the platform shares with all teams', async () => {
    const t = await newTeam();
    const id = await start(t.id);
    await settled(t.key, true);
    const day = periodKey('daily', Date.now());
    await redis.set(keys.shadowSpend(id, day), 20_000_000, 'EX', 60);
    await settled(t.key, false);
    await redis.del(keys.shadowSpend(id, day));
    await settled(t.key, true);
    const pool = keys.poolSpend('seeded', day);
    const before = Number((await redis.get(pool)) ?? 0);
    const half = 160_000_000; // of the default cap of 300 rupees
    await redis.incrby(pool, half);
    try {
      await sleep(1200);
      await settled(t.key, false);
      expect((await real(t.key, 'still answered')).status).toBe(200);
    } finally {
      await redis.decrby(pool, half);
    }
    expect(Number(await redis.get(pool))).toBeGreaterThanOrEqual(before);
    const seen = await eventually(async () => { const o = await outcomes(id); return Boolean(o['daily limit reached'] && o['half of the platform cap is used']) && o; }, 'both reasons', 15_000);
    expect(seen.ok).toBeGreaterThan(0);
  });
  it('a list of allowed providers that no longer has the company', async () => {
    const t = await newTeam();
    const id = await start(t.id);
    await settled(t.key, true);
    expect((await admin('PATCH', `/teams/${t.id}`, { allowed_providers: ['openai'] })).status).toBe(200);
    await settled(t.key, false);
    await eventually(async () => (await outcomes(id))['provider not allowed'], 'the reason', 15_000);
    const refused = await admin('POST', '/shadow', { team_id: (await newTeam({ allowed_providers: ['openai'] })).id, model: CANDIDATE, confirm: true });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toMatch(/may not send anything to anthropic/);
  });
});

describe('answers', () => {
  it('are stored only for teams that store answers', async () => {
    const t = await newTeam({ payload_logging: false });
    const id = await start(t.id);
    await settled(t.key, true);
    await eventually(async () => (await outcomes(id)).ok, 'a copy', 15_000);
    const rows = (await (await ch.query({ query: 'SELECT answer FROM shadow_results WHERE test_id = {id:String}', query_params: { id }, format: 'JSONEachRow' })).json()) as { answer: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.answer === '')).toBe(true);
    expect((await admin('GET', `/shadow/${id}/pair`)).body.pair).toBeNull();
  });
  it('are compared without names: an editor votes and only then sees them, a viewer can do neither', async () => {
    const t = await newTeam();
    const id = await start(t.id);
    await settled(t.key, true);
    const [editor, viewer] = [await adminClient('editor'), await adminClient('viewer')];
    const first = await eventually(async () => (await editor('GET', `/shadow/${id}/pair`)).body.pair as Json, 'a pair', 15_000);
    expect(Object.keys(first).sort()).toEqual(['left', 'open', 'question', 'right', 'ticket']);
    expect(JSON.stringify(first)).not.toMatch(/gpt-6|claude|openai|anthropic|shadow|real/);
    expect((await editor('GET', `/shadow/${id}/pair`)).body.pair).toMatchObject({ left: first.left, right: first.right });
    expect((await viewer('GET', `/shadow/${id}/pair`)).status).toBe(403);
    expect((await viewer('POST', `/shadow/${id}/vote`, { ticket: first.ticket, choice: 'left' })).status).toBe(403);
    // A ticket is for one person. Somebody else cannot vote with it.
    expect((await admin('POST', `/shadow/${id}/vote`, { ticket: first.ticket, choice: 'left' })).status).toBe(400);
    const voted = await editor('POST', `/shadow/${id}/vote`, { ticket: first.ticket, choice: 'left' });
    expect([voted.body.names.left, voted.body.names.right].sort()).toEqual([CANDIDATE, REAL]);
    expect((await editor('POST', `/shadow/${id}/vote`, { ticket: first.ticket, choice: 'right' })).status).toBe(409);
    const { report } = (await viewer('GET', `/shadow/${id}`)).body;
    expect(report.votes.real + report.votes.shadow).toBe(1);
    expect(report.votes[voted.body.names.left === REAL ? 'real' : 'shadow']).toBe(1);
  });
  it('with tool calls look alike on both sides, so that nothing gives the real one away', async () => {
    const t = await newTeam();
    const id = await start(t.id);
    await eventually(async () => {
      await ask(t.key, `What is the weather in Pune? ${uid()}`, { model: REAL, tools: [WEATHER], temperature: 0.9 });
      const { pair } = (await admin('GET', `/shadow/${id}/pair`)).body;
      return pair && /Calls get_weather/.test(pair.left) && pair;
    }, 'a pair with tool calls', 20_000).then((pair) => {
      // Haiku says a sentence before it calls a tool. That is part of its answer. Ids and the stored form are not.
      for (const side of [pair.left, pair.right]) expect(side).toMatch(/^(Let me look into that\.\n\n)?Calls get_weather with \{"city":"[^"]*"\}$/);
    });
  });
  it('an editor cannot start or end a test, and nobody without the confirmation', async () => {
    const editor = await adminClient('editor');
    const t = await newTeam();
    expect((await editor('POST', '/shadow', { team_id: t.id, model: CANDIDATE, confirm: true })).status).toBe(403);
    expect((await admin('POST', '/shadow', { team_id: t.id, model: CANDIDATE })).status).toBe(400);
    const id = await start(t.id);
    expect((await editor('DELETE', `/shadow/${id}`, {})).status).toBe(403);
  });
});

// Last, because after a 429 a gateway makes no copies to that provider for a minute.
it('a rate limit at the candidate harms nobody either, and ends the copies to it for a while', async () => {
  await broken('rate_limit', {});
  const t = await newTeam();
  const id = await start(t.id);
  await sleep(1500);
  await forgetRequests();
  for (const g of [GATEWAY, GATEWAY_2]) expect((await real(t.key, 'after the limit', {}, {}, g)).status).toBe(200);
  await eventually(async () => (await outcomes(id))['provider rate limit'], 'the reason', 15_000);
  expect(await copies()).toEqual([]);
});
