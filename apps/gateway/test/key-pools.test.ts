import { generateKeyPairSync } from 'node:crypto';
import type { Redis } from '@tomato/redis';
import { describe, expect, it } from 'vitest';
import { type Credential, ProviderCredentials } from '../src/providers/credentials.ts';
import { keepKeysOut, withoutKey } from '../src/providers/http.ts';
import { type CallOptions, type ProviderAdapter, ProviderError } from '../src/providers/types.ts';
import { chat, collect, model } from './helpers.ts';

const quiet = { hset: async () => 0, hget: async () => null } as unknown as Redis;
const cred = (n: number, org = 'x'): Credential => ({ label: `openai-ABCDE${n}-0000`, org, key: `admin-key-${n}` });
const name = (c: ReturnType<ProviderCredentials['pick']>) => ('blocked' in c ? c.blocked : c.key);

describe('keys from the admin app and from the settings together', () => {
  const pool = () => new ProviderCredentials(quiet, { OPENAI_API_KEYS: 'env-1|e,env-2|e' });
  it('the admin keys come first, in their order, and the settings are the last spares', () => {
    const p = pool();
    p.setPool('openai', [cred(1, 'a'), cred(2, 'b')]);
    expect(p.list('openai').map((c) => c.key)).toEqual(['admin-key-1', 'admin-key-2', 'env-1', 'env-2']);
    const used: string[] = [];
    for (let i = 0; i < 3; i++) {
      const c = p.pick('openai');
      if ('blocked' in c) throw new Error('no key');
      used.push(c.key);
      p.rejected('openai', c, 'invalid');
    }
    expect(used).toEqual(['admin-key-1', 'admin-key-2', 'env-1']);
    expect(name(p.pick('openai'))).toBe('env-2');
  });
  it('a request that holds a key finishes with it when the pool is replaced', () => {
    const p = pool();
    p.setPool('openai', [cred(1)]);
    const held = p.pick('openai');
    p.setPool('openai', [cred(2)]);
    expect(name(held)).toBe('admin-key-1');
    expect(name(p.pick('openai'))).toBe('admin-key-2');
    p.setPool('openai', []);
    expect(name(p.pick('openai'))).toBe('env-1');
  });
  it('a provider without keys in the settings can live from admin keys alone', () => {
    const p = new ProviderCredentials(quiet, {});
    expect(p.configured('openai')).toBe(false);
    p.setPool('openai', [cred(1)]);
    expect(p.configured('openai')).toBe(true);
  });
  it('tells the admin app labels and organisations, and nothing of the keys', () => {
    const written: unknown[] = [];
    const chain = { hset: (...a: unknown[]) => (written.push(a), chain), expire: () => chain, exec: async () => [] };
    new ProviderCredentials({ pipeline: () => chain } as unknown as Redis, { OPENAI_API_KEYS: 'env-secret-1|org-a' }).announceEnv('g1');
    expect(JSON.stringify(written)).toMatch(/openai-1-[0-9a-f]{4}/);
    expect(JSON.stringify(written)).toContain('org-a');
    expect(JSON.stringify(written)).not.toContain('env-secret');
  });
});

describe('a provider that repeats the key in an error', () => {
  // Made here, so that no text in this file looks like a real key.
  const key = `sk-${generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).toString('hex').slice(-40)}`;
  it('the key and every part of 8 or more characters are taken out, shorter ones stay', () => {
    expect(withoutKey(`Bad key ${key}!`, key)).toBe('Bad key [key]!');
    expect(withoutKey(`Bad key ${key.slice(0, 8)}...${key.slice(-9)}.`, key)).toBe('Bad key [key]...[key].');
    expect(withoutKey(`ends with ${key.slice(-4)}`, key)).toBe(`ends with ${key.slice(-4)}`);
    expect(withoutKey('Nothing to see here', key)).toBe('Nothing to see here');
    expect(withoutKey('', key)).toBe('');
  });
  const opts: CallOptions = { signal: new AbortController().signal, apiKey: key };
  const loud: ProviderAdapter & { embed(): Promise<never> } = {
    name: 'loud',
    chat: async () => { throw new ProviderError('unavailable', `No service for ${key}`, { status: 500, code: key }); },
    // biome-ignore lint/correctness/useYield: it fails before the first chunk
    async *chatStream() { throw new SyntaxError(`Unexpected token in ${key.slice(3, 20)}`); },
    embed: async () => { throw new Error(key); },
  };
  it('no error of an adapter holds it: not in the message, the code or the stack', async () => {
    const safe = keepKeysOut(loud);
    const errors = await Promise.all([
      safe.chat(chat('x'), model('gpt-6-luna'), opts).catch((e: unknown) => e),
      collect(safe.chatStream(chat('x'), model('gpt-6-luna'), opts)).catch((e: unknown) => e),
      (safe.embed as unknown as (t: string, o: CallOptions) => Promise<never>)('x', opts).catch((e: unknown) => e),
    ]);
    expect(errors[0]).toBeInstanceOf(ProviderError);
    expect(errors[0]).toMatchObject({ kind: 'unavailable', detail: { status: 500 } });
    for (const e of errors as (Error & { detail?: unknown })[]) {
      const all = `${e.message} ${e.stack} ${JSON.stringify(e.detail ?? {})}`;
      expect(all).toContain('[key]');
      expect(withoutKey(all, key)).toBe(all);
    }
  });
  it('everything else of the adapter stays as it was', () => expect(keepKeysOut(loud).name).toBe('loud'));
});
