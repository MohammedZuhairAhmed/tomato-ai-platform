/** Who pays: the caller, unless the eval runner names the team that owns the pack. */
import { makeUsage } from '@tomato/shared';
import { describe, expect, it, vi } from 'vitest';
import type { Services } from '../src/services.ts';
import { admit } from '../src/steps/admit.ts';
import { choosePayer } from '../src/steps/auth.ts';
import { finalize, settleRequest } from '../src/steps/finalize.ts';
import { chat, context, team } from './helpers.ts';

const runner = team({ id: 'team_eval_runner', name: 'eval-runner', rpm: 600, allowed_providers: ['openai'] });
const support = team({ id: 'team_support', name: 'support', rpm: 1, tpm: 5 });
const teams = new Map([runner, support, team({ id: 'gone', deleted: true }), team({ id: 'hook', created_via_eval_hook: true })].map((t) => [t.id, t]));
const services = () => {
  const spends: string[] = [];
  const events: { team_id: string; purpose?: string }[] = [];
  const traces: { summary: { team_id: string; payer_id?: string } }[] = [];
  const checked: string[] = [];
  const limits: { rpm: string; tpm: string; daily: string }[] = [];
  const s = {
    config: { resolveTeam: async (id: string) => teams.get(id), card: () => ({ pricing_version: 'v', fx_usd_inr: 90, markup: 0, models: { 'gpt-6-luna': { provider: 'openai', usd: { input: 1, cached: 1, cacheWrite: 1, output: 1 } } } }), detector: () => ({ find: () => [] }) },
    budget: { check: (t: { id: string }) => checked.push(t.id), grants: () => ({ daily: { mc: null, tokens: null }, monthly: { mc: null, tokens: null } }), record: (t: { id: string }) => spends.push(`local:${t.id}`) },
    scripts: { admit: async (k: { rpm: string; tpm: string; daily: string }) => (limits.push(k), { code: 0 }), spend: async (daily: string) => void spends.push(daily) },
    redis: { pipeline: () => ({ incrby: () => ({ expire: () => ({ exec: async () => [] }) }) }) },
    events: { usage: (e: { team_id: string }) => events.push(e), trace: (e: { summary: { team_id: string } }) => traces.push(e) },
  } as unknown as Services;
  return { s, spends, events, traces, checked, limits };
};
const attempt = { provider: 'openai', model: 'gpt-6-luna', usage: makeUsage(100, 10), estimated: false, open: false };

describe('X-Tomato-Bill-Team', () => {
  it('is a 403 for every other team, also when it names itself', async () => {
    const { s } = services();
    for (const value of ['team_support', 'team_eval_runner', '']) {
      const ctx = context(chat('x'), { team: support });
      await expect(choosePayer(ctx, s, value)).rejects.toMatchObject({ status: 403 });
      expect(ctx.billTo).toBeNull();
    }
  });
  it('without it the caller pays', async () => {
    const ctx = context(chat('x'), { team: support });
    await choosePayer(ctx, services().s, undefined);
    expect(ctx.payer.id).toBe('team_support');
  });
  it('the eval runner may name a team that exists, and no other', async () => {
    const { s } = services();
    for (const id of ['nobody', 'gone', 'hook', '']) await expect(choosePayer(context(chat('x'), { team: runner }), s, id), id).rejects.toMatchObject({ status: 400 });
    const ctx = context(chat('x'), { team: runner });
    await choosePayer(ctx, s, 'team_support');
    expect([ctx.team.id, ctx.payer.id]).toEqual(['team_eval_runner', 'team_support']);
  });
});

it('budget, counters and the usage event belong to the payer; limits and the trace to the caller', async () => {
  const { s, spends, events, traces, checked, limits } = services();
  const ctx = context(chat('x'), { team: runner, key: { key_id: 'k', rpm: null } as never, attempts: [attempt], status: 200 });
  await choosePayer(ctx, s, 'team_support');
  await admit(ctx, s);
  await settleRequest(ctx, s);
  finalize(ctx, s, false);
  expect(checked).toEqual(['team_support']);
  expect(limits[0]?.rpm).toContain('team_eval_runner');
  expect(limits[0]?.tpm).toContain('team_eval_runner');
  expect(limits[0]?.daily).toContain('team_support');
  expect(spends).toHaveLength(2);
  expect(spends.every((k) => k.includes('team_support'))).toBe(true);
  expect(events).toMatchObject([{ team_id: 'team_support', purpose: 'eval' }]);
  expect(traces[0]?.summary).toMatchObject({ team_id: 'team_eval_runner', payer_id: 'team_support' });
});

it('an ordinary request has no purpose and no payer of its own', async () => {
  const { s, events, traces } = services();
  finalize(context(chat('x'), { team: support, key: { key_id: 'k', rpm: null } as never, attempts: [attempt], status: 200 }), s, false);
  expect(events[0]).not.toHaveProperty('purpose');
  expect(traces[0]?.summary).not.toHaveProperty('payer_id');
  vi.restoreAllMocks();
});
