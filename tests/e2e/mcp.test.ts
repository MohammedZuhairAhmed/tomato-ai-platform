/** The MCP server, used by the official client. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createDb, schema, sql } from '@tomato/db';
import { envStr, periodKey } from '@tomato/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { adminClient, adminTeam, ask, eventually, uid } from '../helpers.ts';

const URL_ = envStr('MCP_URL', 'http://127.0.0.1:3002/mcp');
const { db, pool } = createDb({ name: 'e2e' });
const mcp = new Client({ name: 'e2e', version: '1' });
beforeAll(() => mcp.connect(new StreamableHTTPClientTransport(new URL(URL_), { requestInit: { headers: { authorization: `Bearer ${envStr('MCP_TOKEN')}` } } }) as Parameters<typeof mcp.connect>[0]));
afterAll(async () => {
  await mcp.close();
  await pool.end();
});
const call = async (name: string, args: object = {}) => {
  const r = (await mcp.callTool({ name, arguments: { ...args } })) as { isError?: boolean; content: { text: string }[] };
  return { error: r.isError ?? false, text: r.content[0]?.text ?? '', json: r.isError ? null : JSON.parse(r.content[0]?.text ?? 'null') };
};

it('refuses calls without the token', async () => {
  for (const authorization of ['', 'Bearer wrong']) expect((await fetch(URL_, { method: 'POST', headers: { authorization }, body: '{}' })).status).toBe(401);
});
it('offers four read-only tools', async () => {
  const { tools } = await mcp.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(['prompt_versions', 'provider_health', 'team_usage', 'top_spending_teams']);
  expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
});
it('answers "which team spent the most yesterday?" from the ledger', async () => {
  // One charge dated yesterday, larger than any other. It is a test row and is removed again.
  const team = await adminTeam(await adminClient());
  const yesterday = new Date(Date.now() - 86_400_000);
  const eventId = `e2e-${uid()}`;
  await db.insert(schema.ledgerEntries).values({ eventId, teamId: team.id, kind: 'usage', amountMc: -123_450_000, tokens: 1000, ts: yesterday });
  try {
    const r = await call('top_spending_teams', { day: 'yesterday' });
    expect(r.json).toMatchObject({ day: periodKey('daily', yesterday), teams: expect.arrayContaining([expect.objectContaining({ rank: 1, team: team.name, spent: { inr: 123.45, text: '₹123.45' } })]) });
    expect(r.json.answer).toContain(`${team.name} spent the most`);
  } finally {
    await db.execute(sql`delete from ledger_entries where event_id = ${eventId}`);
  }
});
it('shows the budget of the day that was asked for, not the one of today', async () => {
  const team = await adminTeam(await adminClient(), { budgets: [{ period: 'daily', limit_inr: 5, limit_tokens: null }] });
  const yesterday = periodKey('daily', Date.now() - 86_400_000);
  // What the worker writes when a day ends. The first form has no token limit, as before 27 December 2026.
  const close = (day: string, detail: object) => ({ eventId: `close:${team.id}:daily:${day}`, teamId: team.id, kind: 'close_period' as const, period: 'daily' as const, periodKey: day, amountMc: 0, detail: { ...detail }, ts: new Date() });
  await db.insert(schema.ledgerEntries).values([
    close('2026-12-01', { limit_mc: 3_000_000, spent_mc: 1_000_000, spent_tokens: 10 }),
    close(yesterday, { limit_mc: null, limit_tokens: 900, spent_mc: 2_500_000, spent_tokens: 700 }),
  ]);
  try {
    const on = async (day: string) => (await call('team_usage', { team: team.name, day })).json.budgets;
    expect(await on(yesterday)).toEqual([{ period: 'daily', period_key: yesterday, open: false, limit: null, spent: { inr: 2.5, text: '₹2.50' }, limit_tokens: 900, spent_tokens: 700 }]);
    expect(await on('2026-12-01')).toEqual([{ period: 'daily', period_key: '2026-12-01', open: false, limit: { inr: 3, text: '₹3.00' }, spent: { inr: 1, text: '₹1.00' }, spent_tokens: 10 }]);
    expect(await on('today')).toMatchObject([{ period_key: periodKey('daily', Date.now()), open: true, limit: { inr: 5 }, spent: { inr: 0 } }]);
    // Before the team existed there was no budget, and today's must not take its place.
    expect(await on('2026-11-30')).toEqual([]);
  } finally {
    await db.execute(sql`delete from ledger_entries where team_id = ${team.id} and kind = 'close_period'`);
  }
});
it('knows today’s usage of a team, provider health and live prompts', async () => {
  const team = await adminTeam(await adminClient(), { budgets: [{ period: 'daily', limit_inr: 5, limit_tokens: null }] });
  await ask(team.key, `mcp ${uid()}`);
  const usage = await eventually(async () => {
    const r = await call('team_usage', { team: team.name });
    return r.json.requests === 1 && r.json;
  }, 'usage', 15_000);
  expect(usage).toMatchObject({ team: team.name, budgets: [{ period: 'daily', limit: { inr: 5 } }] });
  expect((await call('provider_health')).json.providers.map((p: { provider: string }) => p.provider)).toEqual(['openai', 'anthropic']);
  expect((await call('prompt_versions', { prompt: 'refund-resolution' })).json.prompts[0]).toMatchObject({ name: 'refund-resolution', live_version: expect.any(Number) });
  expect(await call('team_usage', { team: 'nobody' })).toMatchObject({ error: true, text: expect.stringContaining('no team') });
});
