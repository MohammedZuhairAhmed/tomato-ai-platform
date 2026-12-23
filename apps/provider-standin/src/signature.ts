import { createHash } from 'node:crypto';

/**
 * Signatures of thinking blocks. The real ones are opaque; these carry what the stand-in needs to
 * run the same checks: who wrote the block, for which account, and what came before it.
 */
interface Signed {
  model: string;
  account: string;
  prefix: string;
  text: string;
  seal: string;
}

const digest = (text: string): string => createHash('sha256').update(text).digest('base64url').slice(0, 24);
const sealOf = (s: Omit<Signed, 'seal'>): string => digest(`stand-in|${s.model}|${s.account}|${s.prefix}|${s.text}`);

export function sign(model: string, key: string, prefix: string, thinking: string): string {
  const signed = { model, account: digest(key), prefix: digest(prefix), text: digest(thinking) };
  return Buffer.from(JSON.stringify({ ...signed, seal: sealOf(signed) })).toString('base64');
}

export type SignatureCheck = 'ok' | 'dropped' | 'tampered' | 'other_conversation';

/** Which models can read each other's thinking: Sonnet 5.6 reads Haiku 5.5, not the other way round. */
const canRead = (reader: string, writer: string): boolean => reader === writer || reader === 'claude-sonnet-5-6';

export function checkSignature(signature: string, model: string, key: string, prefix: string, thinking: string): SignatureCheck {
  let s: Signed;
  try {
    s = JSON.parse(Buffer.from(signature, 'base64').toString()) as Signed;
  } catch {
    return 'tampered';
  }
  if (typeof s?.seal !== 'string' || s.seal !== sealOf(s)) return 'tampered';
  // Blocks from another account or an unreadable model are ignored, without an error.
  if (s.account !== digest(key) || !canRead(model, s.model)) return 'dropped';
  if (s.prefix !== digest(prefix)) return 'other_conversation';
  // Text added to an empty (omitted) block is ignored, changed text is not.
  return s.text === digest('') || s.text === digest(thinking) ? 'ok' : 'tampered';
}
