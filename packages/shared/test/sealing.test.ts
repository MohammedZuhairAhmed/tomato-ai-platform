import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isPublicKey, open, seal, sealContext } from '../src/sealing.ts';

const pair = () => {
  const k = generateKeyPairSync('x25519');
  return { pub: k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), priv: k.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') };
};
const { pub, priv } = pair();
const SECRET = 'made-up-provider-value-ü';
const context = sealContext('openai', 'pk_1', null);

describe('sealed provider keys', () => {
  it('come back exactly, and look different every time', () => {
    const [a, b] = [seal(SECRET, pub, context), seal(SECRET, pub, context)];
    expect([open(a, priv, context), open(b, priv, context)]).toEqual([SECRET, SECRET]);
    expect(a).not.toBe(b);
    expect(a).not.toContain(SECRET);
  });
  it('do not open with another private key', () => {
    expect(() => open(seal(SECRET, pub, context), pair().priv, context)).toThrow();
  });
  it('do not open in another row, for another provider or for another address', () => {
    const sealed = seal(SECRET, pub, sealContext('acme', 'pk_1', 'https://api.acme.example/v1'));
    expect(open(sealed, priv, sealContext('acme', 'pk_1', 'https://api.acme.example/v1'))).toBe(SECRET);
    for (const other of [sealContext('acme', 'pk_2', 'https://api.acme.example/v1'), sealContext('evil', 'pk_1', 'https://api.acme.example/v1'), sealContext('acme', 'pk_1', 'https://evil.example/v1'), sealContext('acme', 'pk_1', null)]) {
      expect(() => open(sealed, priv, other), other).toThrow();
    }
  });
  it('do not open when one byte was changed, in any part', () => {
    const parts = seal(SECRET, pub, context).split('.');
    for (let i = 1; i < parts.length; i++) {
      const bytes = Buffer.from(parts[i] as string, 'base64url');
      bytes[bytes.length - 1] = (bytes.at(-1) as number) ^ 1;
      expect(() => open(parts.with(i, bytes.toString('base64url')).join('.'), priv, context), `part ${i}`).toThrow();
    }
  });
  it.each(['', 'v1', 'v2.a.b.c.d', 'v1.a.b.c'])('refuse the format %j', (s) => expect(() => open(s, priv, context)).toThrow());
  it('the public half is recognised', () => {
    expect([pub, undefined, '', 'nonsense', priv].map(isPublicKey)).toEqual([true, false, false, false, false]);
  });
});
