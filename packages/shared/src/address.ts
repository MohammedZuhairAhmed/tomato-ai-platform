import { lookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { lookup as resolve } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * The address of an added provider is typed in by an admin, and a gateway then sends keys and prompts
 * there. So it is treated like input from a stranger: https on the usual port, and only public addresses.
 * Checked when it is saved, before a connection pool is made, and again for every new connection,
 * because a name can start to point somewhere else. Not part of the index, because browsers have no DNS.
 */
const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked.addSubnet(net, bits, 'ipv6');
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !blocked.check(ip, 'ipv4');
  return family === 6 && publicV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
}

const NOT_PUBLIC = 'the address is not a public one';
type Done = (err: Error | null, address?: string | LookupAddress[], family?: number) => void;

/** For `connect.lookup`. One private address among several is enough to refuse all of them. */
export function publicLookup(host: string, options: LookupOptions, done: Done): void {
  lookup(host, { ...options, all: true }, (err, found) => {
    if (err) return done(err);
    if (!found.length || !found.every((a) => isPublicAddress(a.address))) return done(new Error(NOT_PUBLIC));
    if (options.all) return done(null, found);
    done(null, found[0]?.address as string, found[0]?.family as number);
  });
}

/** Throws with a text that can be shown. An address given as a number never reaches `publicLookup`, so it is checked here. */
export function checkUrl(text: string): URL {
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new Error('This is not a valid address');
  }
  // URL has already turned forms like 2130706433 and 0x7f.1 into 127.0.0.1.
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (u.protocol !== 'https:') throw new Error('The address must start with https://');
  if (u.username || u.password || u.href.includes('?') || u.href.includes('#')) throw new Error('The address must not have a login, a query or a fragment');
  if (u.port) throw new Error('Only the usual port for https, 443, is allowed');
  if (isIP(host) && !isPublicAddress(host)) throw new Error('This is not a public address');
  return u;
}

/** The one form in which an address is stored and keys are bound to it. */
export const cleanUrl = (text: string): string => {
  const u = checkUrl(text);
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
};

/** When saving: a name that points to a private address now is refused. One that does not resolve yet fails its check later. */
export async function assertPublicName(url: string): Promise<void> {
  const host = checkUrl(url).hostname.replace(/^\[|\]$/g, '');
  const found = await resolve(host, { all: true }).catch(() => []);
  if (found.some((a) => !isPublicAddress(a.address))) throw new Error('This name points to an address that is not public');
}
