/** Facts about the request as the browser saw it, read through the reverse proxy's headers. */
const first = (v: string | null): string | null => v?.split(',')[0]?.trim() || null;

export const publicHost = (h: Headers): string => first(h.get('x-forwarded-host')) ?? h.get('host') ?? '';

/**
 * CSRF check for every request that changes something. Browsers always send Origin on those, so a
 * missing Origin means a script or curl, which carries no victim's cookie. The session cookie is
 * also SameSite=Lax, which is the second, independent layer.
 */
export function sameOrigin(h: Headers): boolean {
  const origin = h.get('origin');
  if (origin === null) return true;
  try {
    return new URL(origin).host === publicHost(h);
  } catch {
    return false; // "null", sent by sandboxed frames
  }
}

/** The last entry was added by our own proxy; earlier ones can be made up by the caller. */
export const clientIp = (h: Headers): string => h.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'direct';

/** Secure cookies everywhere in production except a plain-http localhost, where browsers may drop them. */
export function secureCookie(h: Headers): boolean {
  if (first(h.get('x-forwarded-proto')) === 'https') return true;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(publicHost(h));
  return process.env.NODE_ENV === 'production' && !local;
}
