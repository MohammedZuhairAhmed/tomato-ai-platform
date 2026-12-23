/**
 * Several platform keys per provider. Needs, as in .env.example:
 *   OPENAI_API_KEYS     two keys of two organisations
 *   ANTHROPIC_API_KEYS  two keys of the same organisation
 */
import { createRedis, keys } from '@tomato/redis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminClient, ask, clearFaults, eventually, fault, forgetRequests, GATEWAY, GATEWAY_2, hookTeam, providerRequests, sleep, traceOf, uid } from '../helpers.ts';

const redis = createRedis({ timeoutMs: 1000 });
const OPENAI = { first: 'standin-openai-key-0001', second: 'standin-openai-key-0002' };
const CLAUDE = { first: 'standin-anthropic-key-0001' };
let key: string;
const reset = async () => {
  await clearFaults();
  await sleep(1100); // let the gateways see what they wrote themselves
  await redis.del(keys.providerKeys('openai'), keys.providerKeys('anthropic'), keys.breaker('openai'), keys.breaker('anthropic'), keys.alerts);
  await sleep(1100);
};
beforeAll(async () => {
  key = await hookTeam({ rpm: 2000 });
});
beforeEach(reset);
afterAll(async () => {
  await reset();
  redis.disconnect();
});
/** Last four characters of the key that a chat call arrived with. */
const usedKeys = async () => (await providerRequests()).filter((r) => !r.path.includes('embeddings')).map((r) => String(r.headers.authorization ?? r.headers['x-api-key']).slice(-4));
const luna = (g = GATEWAY) => ask(key, `pool ${uid()}`, { model: 'gpt-6-luna' }, {}, g);

describe('a rejected key', () => {
  it('is replaced by the next one inside the same request, switched off for both gateways, and can be switched on again', async () => {
    await fault({ provider: 'openai', mode: 'bad_key', key: OPENAI.first });
    await forgetRequests();
    const r = await luna();
    expect(r.status).toBe(200);
    expect(r.headers.get('x-tomato-provider')).toBe('openai');
    expect(r.headers.get('x-tomato-fallback')).toBe('false');
    expect(await usedKeys()).toEqual(['0001', '0002']);

    await sleep(1200);
    await forgetRequests();
    await luna(GATEWAY);
    await luna(GATEWAY_2);
    expect(await usedKeys()).toEqual(['0002', '0002']);
    // Another key took over, so the provider itself still counts as healthy.
    expect(await redis.hget(keys.breaker('openai'), 'state')).not.toBe('open');

    const admin = await adminClient();
    const list = (await admin('GET', '/provider-keys')).body.keys as { provider: string; label: string; state: { state: string } }[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ provider: 'openai', label: expect.stringMatching(/^openai-1-[0-9a-f]{4}$/), state: { state: 'off' } });
    expect(JSON.stringify((await admin('GET', '/health')).body.alerts)).toMatch(/switched off/);

    await clearFaults();
    expect((await admin('POST', `/provider-keys/${list[0]?.provider}/${list[0]?.label}/enable`)).status).toBeLessThan(300);
    await sleep(1200);
    await forgetRequests();
    await luna();
    expect(await usedKeys()).toEqual(['0001']);
  });
  it('when every key is rejected, the request falls back to the other provider', async () => {
    await fault({ provider: 'openai', mode: 'bad_key' });
    const r = await luna();
    expect(r.headers.get('x-tomato-provider')).toBe('anthropic');
    expect(r.headers.get('x-tomato-fallback')).toBe('true');
  });
});

describe('limits belong to the organisation behind a key', () => {
  it('429 or no credit: a key of another organisation takes over', async () => {
    for (const mode of ['rate_limit', 'no_credit']) {
      await fault({ provider: 'openai', mode, key: OPENAI.first });
      const r = await luna();
      expect(r.headers.get('x-tomato-provider'), mode).toBe('openai');
      expect((await traceOf(r)).spans.filter((s) => s.name === 'provider.attempt').map((s) => s.status)).toEqual(['error', 'ok']);
      await reset();
    }
  });
  it('429: a second key of the same organisation is not tried, because it shares the limit', async () => {
    await fault({ provider: 'anthropic', mode: 'rate_limit', key: CLAUDE.first, retry_after_s: 2 });
    await forgetRequests();
    const r = await ask(key, `pool ${uid()}`, { model: 'claude-haiku-5-5' });
    expect(r.headers.get('x-tomato-provider')).toBe('openai');
    expect((await providerRequests()).filter((x) => x.provider === 'anthropic')).toHaveLength(1);
    await clearFaults();
    // The pause ends by itself.
    await eventually(async () => (await ask(key, `pool ${uid()}`, { model: 'claude-haiku-5-5' })).headers.get('x-tomato-provider') === 'anthropic', 'end of the pause', 6000);
  });
});

it('no key, not even a part of one, is in Redis, alerts or traces', async () => {
  await fault({ provider: 'openai', mode: 'bad_key', key: OPENAI.first });
  const t = await traceOf(await luna());
  const stored = JSON.stringify([t, await redis.hgetall(keys.providerKeys('openai')), await redis.hgetall(keys.alerts)]);
  expect(stored).toContain('openai-1-');
  for (const secret of ['standin-openai', '***0001', OPENAI.second]) expect(stored).not.toContain(secret);
});
