/**
 * Runs the real roles against the local Postgres, Kafka, Redis and ClickHouse. Every run uses its own
 * topics, consumer groups and teams, so it can run beside a live worker on the same services.
 */
import { createTeam, schema, SYSTEM } from '@tomato/db';
import { BroadcastConsumer, type Incoming, RdKafka } from '@tomato/kafka';
import { keys as redisKeys } from '@tomato/redis';
import { type BudgetCommand, type BudgetStatus, defaultRateCard, inrToMc, mcToInr, newUlid, periodKey, rate } from '@tomato/shared';
import { and, eq, inArray, like, sql } from '@tomato/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { commit } from '../src/budget/aggregator.ts';
import { refreshStatuses, rollDueTeams } from '../src/budget/timers.ts';
import { closeDeps, createDeps, type Deps, type Topics } from '../src/deps.ts';
import { DLQ_STATS } from '../src/dlq.ts';
import { capCache, deleteExpiredCache, expireHookTeams, removeHookTeams, runMaintenance } from '../src/maintenance.ts';
import { relayOutbox } from '../src/outbox.ts';
import { findLedgerDrift, reconcileLedger, reconcileProviders } from '../src/reconcile.ts';
import { startWorker } from '../src/worker.ts';
import { span, summary, usageEvent } from './helpers.ts';

const { balances, cacheEntries, configOutbox, consumerOffsets, ledgerEntries, rateCards, teams } = schema;
vi.setConfig({ testTimeout: 40_000 });
const DAY = 86_400_000;
const run = newUlid().toLowerCase();
const topic = (name: string) => `test.${run}.${name}`;
const topics = Object.fromEntries(
  ['usage', 'usageRetry', 'usageDlq', 'traces', 'tracesRetry', 'tracesDlq', 'prompts', 'teams', 'keys', 'pricing', 'budgetStatus'].map((n) => [n, topic(n)]),
) as Topics;

const myTeams: string[] = [];
const statuses: BudgetStatus[] = [];
const seen: Incoming[] = [];
let d: Deps;
let worker: ReturnType<typeof startWorker>;
let watcher: BroadcastConsumer;
let costMc: number; // of one usageEvent() attempt with 1000 + 500 tokens

const withAdmin = async (work: (a: ReturnType<typeof RdKafka.AdminClient.create>) => Promise<void>): Promise<void> => {
  const a = RdKafka.AdminClient.create({ 'bootstrap.servers': process.env.KAFKA_BROKERS as string });
  try {
    await work(a);
  } finally {
    a.disconnect();
  }
};
/** The mock broker creates a topic when a producer asks for its metadata. A real one has to be told to. */
async function createTopics(names: string[]): Promise<void> {
  const p = new RdKafka.Producer({ 'bootstrap.servers': process.env.KAFKA_BROKERS as string });
  await new Promise<void>((res, rej) => p.connect({}, (e) => (e ? rej(e) : res())));
  for (const t of names) await new Promise<void>((res, rej) => p.getMetadata({ topic: t, timeout: 5000 }, (e) => (e ? rej(e) : res())));
  await new Promise<void>((r) => p.disconnect(() => r()));
  await withAdmin(async (a) => {
    const existing = await new Promise<string[]>((res, rej) => a.listTopics({ timeout: 10_000 }, (e, t) => (e ? rej(e) : res(t))));
    for (const t of names.filter((n) => !existing.includes(n))) {
      await new Promise<void>((res, rej) => a.createTopic({ topic: t, num_partitions: 4, replication_factor: 1 }, 10_000, (e) => (e ? rej(e) : res())));
    }
  });
}
/** A real broker keeps the topics of every run. The mock broker never answers this, so it gets three seconds. */
const deleteTopics = (names: string[]): Promise<void> =>
  withAdmin(async (a) => {
    const all = names.map((t) => new Promise<void>((res) => a.deleteTopic(t, 3000, () => res())));
    await Promise.race([Promise.all(all), new Promise((res) => setTimeout(res, 3000))]);
  });

async function team(over: { daily?: number | null; monthly?: number | null; dailyTokens?: number | null; hook?: { expiresAt: Date } } = {}): Promise<string> {
  const id = `team_test_${newUlid()}`;
  await createTeam(
    d.db,
    {
      id, name: id, routing: { default: 'cheapest', routes: {} }, rpm: 600,
      budgets: [
        { period: 'daily', limitInr: over.daily ?? null, limitTokens: over.dailyTokens ?? null },
        { period: 'monthly', limitInr: over.monthly ?? null, limitTokens: null },
      ],
      createdViaEvalHook: Boolean(over.hook),
      expiresAt: over.hook?.expiresAt ?? null,
    },
    SYSTEM,
  );
  myTeams.push(id);
  return id;
}

const send = (teamId: string, value: unknown) => d.producer.send(topics.usage, teamId, value);
const row = async (teamId: string, period: 'daily' | 'monthly' = 'daily') =>
  (await d.db.select().from(balances).where(and(eq(balances.teamId, teamId), eq(balances.period, period))))[0]!;
const ledger = (teamId: string, kind = 'usage') =>
  d.db.select().from(ledgerEntries).where(and(eq(ledgerEntries.teamId, teamId), eq(ledgerEntries.kind, kind as 'usage'))).orderBy(ledgerEntries.line);
const until = <T>(fn: () => T | Promise<T>) => vi.waitFor(fn, { timeout: 15_000, interval: 50 });
const lastStatus = (teamId: string) => statuses.filter((s) => s.team_id === teamId).sort((a, b) => a.seq - b.seq).at(-1);
const topUp = (teamId: string, amount_mc: number): BudgetCommand => ({
  schema_version: 1, kind: 'top_up', event_id: newUlid(), ts: new Date().toISOString(), team_id: teamId, period: 'daily', amount_mc, actor: 'test',
});

beforeAll(async () => {
  d = createDeps({
    topics,
    groups: { usage: `test-${run}-budget`, usageRetry: `test-${run}-retry`, traces: `test-${run}-traces` },
    retryDelayMs: 200,
    onlyTeams: myTeams,
    cacheMaxEntriesPerTeam: 3,
    cacheMaxEntriesPerScope: 2,
  });
  const card = defaultRateCard(90);
  if ((await d.db.select().from(rateCards)).length === 0) {
    await d.db.insert(rateCards).values({
      pricingVersion: card.pricing_version, effectiveFrom: new Date(card.effective_from), fxUsdInr: card.fx_usd_inr, markup: card.markup, models: card.models,
    }).onConflictDoNothing();
  }
  costMc = rate(usageEvent('x').attempts[0]!.usage, 'gpt-6-luna', card);
  await createTopics(Object.values(topics));
  watcher = new BroadcastConsumer(Object.values(topics), (m) => {
    seen.push(m);
    if (m.topic === topics.budgetStatus) statuses.push(JSON.parse(m.value) as BudgetStatus);
  });
  worker = startWorker(d, ['budget', 'traces']);
  await until(() => expect(d.producer.healthy && watcher.caughtUp).toBe(true));
}, 30_000);

afterAll(async () => {
  await worker.stop();
  await watcher.close();
  await deleteTopics(Object.values(topics));
  await d.db.delete(ledgerEntries).where(inArray(ledgerEntries.teamId, myTeams));
  await d.db.delete(consumerOffsets).where(like(consumerOffsets.consumerGroup, `test-${run}%`));
  await d.db.delete(configOutbox).where(like(configOutbox.topic, `test.${run}%`));
  await d.db.update(teams).set({ createdViaEvalHook: true, deletedAt: new Date(Date.now() - 8 * DAY) }).where(inArray(teams.id, myTeams));
  await removeHookTeams(d);
  for (const t of ['requests', 'spans', 'payloads']) {
    await d.ch.command({ query: `DELETE FROM ${t} WHERE team_id IN ({ids:Array(String)})`, query_params: { ids: myTeams } }).catch(() => {});
  }
  await d.redis.hdel(DLQ_STATS, topics.usageDlq, topics.tracesDlq);
  await d.redis.hdel(redisKeys.alerts, `dlq:${topics.usageDlq}`, `dlq:${topics.tracesDlq}`, `provider-gap:test-${run}`, ...myTeams.map((t) => `ledger-drift:${t}:daily`));
  await closeDeps(d);
}, 30_000);

describe('budget aggregator', () => {
  it('writes one ledger line per attempt, and the lines add up to the balance', async () => {
    const t = await team({ daily: 100, monthly: 1000 });
    const e = usageEvent(t, [[1000, 500], [1000, 500]]);
    await send(t, e);
    await until(async () => expect(await ledger(t)).toHaveLength(2));
    const lines = await ledger(t);
    expect(lines.map((l) => [l.eventId, l.line, l.amountMc, l.tokens])).toEqual([[e.event_id, 0, -costMc, 1500], [e.event_id, 1, -costMc, 1500]]);
    for (const p of ['daily', 'monthly'] as const) expect(await row(t, p)).toMatchObject({ spentMc: 2 * costMc, spentTokens: 3000 });
    expect(await findLedgerDrift(d)).toEqual([]);
  });

  it('charges once when the same event arrives twice', async () => {
    const t = await team({ daily: 100 });
    const e = usageEvent(t);
    await send(t, e);
    await send(t, e);
    await until(async () => expect((await row(t)).spentMc).toBe(costMc));
    await send(t, e); // and again, in a later batch
    const marker = usageEvent(t);
    await send(t, marker);
    await until(async () => expect((await ledger(t)).map((l) => l.eventId)).toContain(marker.event_id));
    expect(await row(t)).toMatchObject({ spentMc: 2 * costMc, spentTokens: 3000 });
  });

  it('denies when the limit is crossed and allows again after a top-up while usage keeps flowing', async () => {
    const t = await team({ daily: mcToInr(costMc * 2) });
    await send(t, usageEvent(t));
    await send(t, usageEvent(t));
    await until(() => expect(lastStatus(t)?.status).toBe('deny'));
    await send(t, usageEvent(t)); // still in flight when the deny went out: becomes debt
    await send(t, topUp(t, inrToMc(5)));
    await send(t, usageEvent(t));
    await until(() => expect(lastStatus(t)?.status).toBe('allow'));
    await until(async () => expect(await row(t)).toMatchObject({ spentMc: 4 * costMc, topUpMc: inrToMc(5) }));
    expect(await ledger(t, 'top_up')).toHaveLength(1);
  });

  it('applies a new limit in order with usage', async () => {
    const t = await team({ daily: 100 });
    await send(t, usageEvent(t));
    const change: BudgetCommand = {
      schema_version: 1, kind: 'limit_change', event_id: newUlid(), ts: new Date().toISOString(), team_id: t, period: 'daily', limit_mc: costMc, limit_tokens: null, actor: 'test',
    };
    await send(t, change);
    await until(() => expect(lastStatus(t)).toMatchObject({ status: 'deny', daily: { grant_mc: costMc, spent_mc: costMc } }));
  });

  it('enforces a token limit', async () => {
    const t = await team({ dailyTokens: 1500 });
    await send(t, usageEvent(t));
    await until(() => expect(lastStatus(t)).toMatchObject({ status: 'deny', daily: { grant_mc: null, grant_tokens: 1500, spent_tokens: 1500 } }));
  });

  it('charges an event of a closed day to the open day and marks it late', async () => {
    const t = await team({ daily: 100 });
    await send(t, usageEvent(t, [[1000, 500]], { ts: new Date(Date.now() - DAY).toISOString() }));
    await until(async () => expect((await row(t)).spentMc).toBe(costMc));
    expect((await ledger(t))[0]).toMatchObject({ periodKey: periodKey('daily', Date.now()), detail: { late: true } });
  });

  it('moves bad messages aside and keeps going', async () => {
    const t = await team({ daily: 100 });
    const ghost = `team_gone_${run}`;
    const orphan = usageEvent(ghost);
    // Same key, so everything is on one partition and in one order.
    await d.producer.send(topics.usage, t, '{"half": ');
    await d.producer.send(topics.usage, t, orphan);
    const good = usageEvent(t);
    await d.producer.send(topics.usage, t, good);
    await until(async () => expect((await ledger(t)).map((l) => l.eventId)).toEqual([good.event_id]));
    await until(() => expect(seen.filter((m) => m.topic === topics.usageDlq)).toHaveLength(2));
    const [bad, gone] = seen.filter((m) => m.topic === topics.usageDlq);
    expect(bad).toMatchObject({ value: '{"half": ', headers: { error: 'not valid JSON' } });
    expect(JSON.parse(gone!.value)).toMatchObject({ event_id: orphan.event_id });
    expect(gone!.headers.error).toBe(`failed 3 retries: unknown team ${ghost}`);
    expect(seen.filter((m) => m.topic === topics.usageRetry).map((m) => m.headers.attempt)).toEqual(['1', '2', '3']);
    expect(await d.redis.hget(DLQ_STATS, topics.usageDlq)).toBe('2');
  });

  it('ledger, balance and offset are committed together or not at all', async () => {
    const t = await team({ daily: 100 });
    const e = usageEvent(t);
    const fake = { topic: 'fake', partition: null as unknown as number, offset: 1, key: t, value: '', headers: {} };
    await expect(commit(d, [fake], [e], [defaultRateCard(90)])).rejects.toThrow();
    expect(await ledger(t)).toEqual([]);
    expect((await row(t)).spentMc).toBe(0);
  });

  it('continues from the offsets in Postgres after a restart', async () => {
    const t = await team({ daily: 100 });
    await send(t, usageEvent(t));
    await until(async () => expect(await ledger(t)).toHaveLength(1));
    await worker.stop();
    const saved = await d.db.select().from(consumerOffsets).where(eq(consumerOffsets.consumerGroup, d.config.groups.usage));
    expect(saved.length).toBeGreaterThan(0);
    await send(t, usageEvent(t)); // sent while no worker is running
    worker = startWorker(d, ['budget', 'traces']);
    await until(async () => expect(await ledger(t)).toHaveLength(2));
    const poison = seen.filter((m) => m.topic === topics.usageDlq);
    expect(poison).toHaveLength(2); // the old bad messages were not read again
  }, 30_000);
});

describe('timers', () => {
  it('publishes deny for a budget of zero that never had traffic', async () => {
    const t = await team({ daily: 0 });
    await refreshStatuses(d, 0);
    await until(() => expect(lastStatus(t)?.status).toBe('deny'));
  });

  it('heals a crash between the commit and the publish', async () => {
    const t = await team({ daily: mcToInr(costMc) });
    const before = statuses.length;
    // The commit happens, the process "dies" before publishStatuses.
    const pending = await commit(d, [], [usageEvent(t)], [defaultRateCard(90)]);
    expect(pending).toMatchObject([{ team_id: t, status: 'deny' }]);
    expect(statuses.slice(before).filter((s) => s.team_id === t)).toEqual([]);
    await refreshStatuses(d, 120);
    await until(() => expect(lastStatus(t)?.status).toBe('deny'));
  });

  it('opens a new day without any traffic and carries the debt', async () => {
    const t = await team({ daily: mcToInr(costMc * 2) });
    await commit(d, [], [usageEvent(t, [[1000, 500], [1000, 500], [1000, 500]])], [defaultRateCard(90)]);
    const today = (await row(t)).periodKey;
    // The same connections with tomorrow's clock, for this team only.
    const tomorrow: Deps = { ...d, config: { ...d.config, now: () => Date.now() + DAY, onlyTeams: [t] } };
    await rollDueTeams(tomorrow);
    expect(await row(t)).toMatchObject({ periodKey: periodKey('daily', Date.now() + DAY), spentMc: 0, carriedMc: costMc });
    await until(() => expect(lastStatus(t)).toMatchObject({ status: 'allow', daily: { grant_mc: costMc, spent_mc: 0 } }));
    expect((await ledger(t, 'close_period')).find((l) => l.period === 'daily')).toMatchObject({
      eventId: `close:${t}:daily:${today}`, detail: { limit_mc: 2 * costMc, limit_tokens: null, debt_mc: costMc, spent_mc: 3 * costMc },
    });
    expect((await ledger(t, 'carry_forward')).find((l) => l.period === 'daily')).toMatchObject({ amountMc: -costMc });
    const seq = (await row(t)).seq;
    await rollDueTeams(tomorrow); // nothing left to do
    expect((await row(t)).seq).toBe(seq);
  });
});

describe('midnight', () => {
  it('splits a batch that spans two days: old day first, then its debt moves on', async () => {
    const t = await team({ daily: mcToInr(costMc) });
    const now = Date.now();
    const tomorrow: Deps = { ...d, config: { ...d.config, now: () => now + DAY } };
    const at = (ms: number) => usageEvent(t, [[1000, 500]], { ts: new Date(ms).toISOString() });
    await commit(tomorrow, [], [at(now + DAY), at(now), at(now)], [defaultRateCard(90)]);
    expect((await ledger(t)).map((l) => l.periodKey).sort()).toEqual([now, now, now + DAY].map((x) => periodKey('daily', x)));
    expect(await row(t)).toMatchObject({ periodKey: periodKey('daily', now + DAY), carriedMc: costMc, spentMc: costMc });
    expect(await findLedgerDrift(d)).toEqual([]);
  });
  it('does not open tomorrow for a gateway whose clock runs ahead', async () => {
    const t = await team({ daily: 100 });
    await commit(d, [], [usageEvent(t, [[1000, 500]], { ts: new Date(Date.now() + DAY).toISOString() })], [defaultRateCard(90)]);
    expect(await row(t)).toMatchObject({ periodKey: periodKey('daily', Date.now()), spentMc: costMc });
  });
});

describe('outbox relay', () => {
  it('keeps the order of each key with several relays running', async () => {
    const t = topics.prompts;
    const rows = Array.from({ length: 60 }, (_, i) => ({ topic: t, key: `k${i % 3}`, payload: { n: i } }));
    await d.db.insert(configOutbox).values(rows);
    const relay = async () => {
      for (let i = 0; i < 20; i++) await relayOutbox(d);
    };
    await Promise.all([relay(), relay(), relay()]);
    await until(() => expect(new Set(seen.filter((m) => m.topic === t).map((m) => m.value)).size).toBe(60));
    for (const k of ['k0', 'k1', 'k2']) {
      const got = seen.filter((m) => m.topic === t && m.key === k).map((m) => (JSON.parse(m.value) as { n: number }).n);
      expect(got).toEqual([...got].sort((a, b) => a - b));
    }
    const left = await d.db.select().from(configOutbox).where(and(eq(configOutbox.topic, t), sql`published_at is null`));
    expect(left).toEqual([]);
  });

  it('leaves rows in place while Kafka does not answer', async () => {
    const [r] = await d.db.insert(configOutbox).values({ topic: topics.keys, key: 'k', payload: { n: 1 } }).returning();
    const offline: Deps = { ...d, producer: { send: () => Promise.reject(new Error('Kafka is not connected')) } as unknown as Deps['producer'] };
    await relayOutbox(offline).catch(() => {});
    // Another worker on this machine may publish the row, so only our own relay's claim is checked.
    const state = async () => (await d.db.select().from(configOutbox).where(eq(configOutbox.id, r!.id)))[0];
    const seenOnKafka = () => seen.some((m) => m.topic === topics.keys);
    if ((await state())?.publishedAt) await until(() => expect(seenOnKafka()).toBe(true));
    await relayOutbox(d);
    await until(() => expect(seenOnKafka()).toBe(true));
  });
});

describe('trace sink', () => {
  it('stores spans, scrubs an agent span and moves a bad message to the DLQ', async () => {
    const t = await team();
    const agent = span({
      team_id: t, service: 'refund-agent', name: 'tool.get_order',
      attributes: { note: 'customer 9876543210' }, payload: { input: 'mail asha@example.com', output: 'ok', truncated: false },
    });
    const s = summary(t, { trace_id: agent.trace_id });
    await d.producer.send(topics.traces, t, { schema_version: 1, event_id: 'bad', spans: 'call 9876543210' });
    await d.producer.send(topics.traces, t, { schema_version: 1, event_id: newUlid(), summary: s, spans: [agent] });
    const query = async (table: string) =>
      (await d.ch.query({ query: `SELECT * FROM ${table} FINAL WHERE team_id = {t:String}`, query_params: { t }, format: 'JSONEachRow' })).json<Record<string, string>>();
    // Requests, spans and payloads are three inserts, in this order. When the last one is there, all are.
    await until(async () => expect(await query('payloads')).toHaveLength(1));
    expect(await query('spans')).toHaveLength(1);
    const [stored] = await query('spans');
    expect(stored).toMatchObject({ trace_id: agent.trace_id, span_id: agent.span_id });
    expect(JSON.parse(stored!.attributes!)).toEqual({ note: 'customer [PHONE]' });
    expect((await query('payloads'))[0]).toMatchObject({ input: 'mail [EMAIL]', output: 'ok' });
    expect(await query('requests')).toHaveLength(1);
    await until(() => expect(seen.find((m) => m.topic === topics.tracesDlq)).toBeDefined());
    const dead = seen.find((m) => m.topic === topics.tracesDlq)!;
    expect(dead.value).toContain('[PHONE]');
    expect(dead.headers.error).toContain('trace schema');
  });
});

describe('maintenance', () => {
  const entry = (teamId: string, hitCount: number, ageMin: number, ttlMin = 60) => ({
    id: newUlid(), teamId, cacheEpoch: '1.1', systemHash: 's', promptRef: '', route: 'r', contextHash: 'c', paramsHash: 'p', question: `q${hitCount}-${ageMin}`,
    guardTokens: '', embedding: new Array<number>(1536).fill(0.1), response: {}, provider: 'openai', model: 'm', hitCount,
    createdAt: new Date(Date.now() - ageMin * 60_000), expiresAt: new Date(Date.now() + ttlMin * 60_000),
  });
  const questions = async (t: string) =>
    (await d.db.select({ q: cacheEntries.question }).from(cacheEntries).where(eq(cacheEntries.teamId, t))).map((r) => r.q).sort();

  it('drops expired cache entries, then the least used and oldest above the cap', async () => {
    const t = await team();
    await d.db.insert(cacheEntries).values([entry(t, 9, 1, -1), entry(t, 0, 30), entry(t, 0, 10), entry(t, 0, 20), entry(t, 5, 40), entry(t, 2, 50)]);
    await deleteExpiredCache(d);
    expect(await questions(t)).toHaveLength(5);
    // Two groups: at most 2 in each, and at most 3 in all.
    await d.db.insert(cacheEntries).values([{ ...entry(t, 1, 15), systemHash: 'other' }, { ...entry(t, 7, 5), systemHash: 'other' }]);
    expect(await capCache(d)).toBe(4);
    expect(await questions(t)).toEqual(['q2-50', 'q5-40', 'q7-5']);
  });

  it('expires eval hook teams, announces it, and removes them a week later', async () => {
    const t = await team({ hook: { expiresAt: new Date(Date.now() - 1000) } });
    await expireHookTeams(d);
    const [gone] = await d.db.select().from(teams).where(eq(teams.id, t));
    expect(gone).toMatchObject({ revision: 2 });
    expect(gone?.deletedAt).not.toBeNull();
    const news = await d.db.select().from(configOutbox).where(eq(configOutbox.key, t)).orderBy(configOutbox.id);
    expect(news.at(-1)?.payload).toMatchObject({ id: t, deleted: true, revision: 2 });
    await d.db.update(teams).set({ deletedAt: new Date(Date.now() - 8 * DAY) }).where(eq(teams.id, t));
    await removeHookTeams(d);
    expect(await d.db.select().from(teams).where(eq(teams.id, t))).toEqual([]);
    expect(await ledger(t, 'opening')).toHaveLength(2); // the financial record stays
  });

  it('raises an alert when a balance does not match the ledger', async () => {
    const t = await team({ daily: 100 });
    await d.db.update(balances).set({ spentMc: 777 }).where(and(eq(balances.teamId, t), eq(balances.period, 'daily')));
    expect(await reconcileLedger(d)).toMatchObject([{ teamId: t, period: 'daily', balanceMc: 777, ledgerMc: 0 }]);
    expect(await d.redis.hget(redisKeys.alerts, `ledger-drift:${t}:daily`)).toContain('disagree');
    await d.db.update(balances).set({ spentMc: 0 }).where(eq(balances.teamId, t));
  });

  it('compares with provider reports only when they are configured', async () => {
    expect(await reconcileProviders(d, '2026-12-01')).toEqual([]);
    const provider = `test-${run}`;
    const withReports: Deps = { ...d, config: { ...d.config, fetchProviderUsage: async () => [{ provider, tokens: 1000 }] } };
    expect(await reconcileProviders(withReports, '2026-12-01')).toEqual([provider]);
  });

  it('runs a whole round', async () => {
    await expect(runMaintenance(d)).resolves.toBe(false);
  });
});
