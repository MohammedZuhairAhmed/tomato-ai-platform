import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject, randomBytes } from 'node:crypto';

/**
 * Provider keys are locked with a public key and can only be opened with the private one. The admin app
 * imports `seal` and has the public half, the gateway imports `open` and has the private half. Nobody
 * else imports this file, and it is not part of the index on purpose.
 *
 * X25519 with a new key pair for every sealed text, HKDF-SHA256, AES-256-GCM.
 */
const VERSION = 'v1';

const derive = (shared: Buffer, ephemeral: Buffer, recipient: Buffer): Buffer =>
  Buffer.from(hkdfSync('sha256', shared, Buffer.concat([ephemeral, recipient]), 'tomato provider key', 32));
const readPublic = (b64: string): KeyObject => createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
const readPrivate = (b64: string): KeyObject => createPrivateKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs8' });
const der = (k: KeyObject): Buffer => k.export({ format: 'der', type: 'spki' });

/**
 * What a sealed key is bound to. A sealed text that was moved to another row, or whose provider got
 * another address, no longer opens, so a key can never be sent to an address it was not meant for.
 */
export const sealContext = (provider: string, keyId: string, baseUrl: string | null): string => `${provider}/${keyId}/${baseUrl ?? 'builtin'}`;

export function seal(plain: string, publicB64: string, context: string): string {
  const to = readPublic(publicB64);
  const ephemeral = generateKeyPairSync('x25519');
  const ephemeralDer = der(ephemeral.publicKey);
  const key = derive(diffieHellman({ privateKey: ephemeral.privateKey, publicKey: to }), ephemeralDer, der(to));
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(context));
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [VERSION, ...[ephemeralDer, iv, c.getAuthTag(), body].map((p) => p.toString('base64url'))].join('.');
}

export function open(sealed: string, privateB64: string, context: string): string {
  const [version, ephemeral, iv, tag, body] = sealed.split('.');
  if (version !== VERSION || !ephemeral || !iv || !tag || !body) throw new Error('unknown sealed format');
  const mine = readPrivate(privateB64);
  const ephemeralDer = Buffer.from(ephemeral, 'base64url');
  const shared = diffieHellman({ privateKey: mine, publicKey: createPublicKey({ key: ephemeralDer, format: 'der', type: 'spki' }) });
  const d = createDecipheriv('aes-256-gcm', derive(shared, ephemeralDer, der(createPublicKey(mine))), Buffer.from(iv, 'base64url'), { authTagLength: 16 });
  d.setAAD(Buffer.from(context));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
}

/** Is this the public half that `seal` needs? A typing mistake should show up before the first key is typed in. */
export function isPublicKey(b64: string | undefined): b64 is string {
  try {
    return Boolean(b64) && readPublic(b64 as string).asymmetricKeyType === 'x25519';
  } catch {
    return false;
  }
}
