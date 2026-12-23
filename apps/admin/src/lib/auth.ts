import 'server-only';
import { randomBytes } from 'node:crypto';
import { type Actor, hashPassword, schema, verifyPassword } from '@tomato/db';
import { ApiError, sha256 } from '@tomato/shared';
import { and, eq, gt, lt } from '@tomato/db';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { db, redis } from './clients.ts';

const { adminSessions, adminUsers } = schema;

export const SESSION_COOKIE = 'tomato_admin';
export const SESSION_HOURS = 12;
const MAX_ATTEMPTS = 8;
const ATTEMPT_WINDOW_S = 15 * 60;

export interface User {
  id: string;
  email: string;
  name: string;
  role: 'viewer' | 'editor' | 'admin';
}
/** The email identifies the person in the audit log, because names are not unique. */
export const actorOf = (u: User): Actor => ({ name: u.email, role: u.role });

export const notSignedIn = () => new ApiError('invalid_api_key', 'Sign in first', { extra: { code: 'not_signed_in' } });

/** Verified when the email is unknown, so both kinds of failure take the same time. */
let decoy: Promise<string> | undefined;

export async function login(email: string, password: string, ip: string): Promise<{ token: string; user: User }> {
  const address = email.trim().toLowerCase();
  const key = `admin:login:${sha256(`${ip}|${address}`)}`;
  // Counted before the check, so parallel guesses cannot slip under the limit.
  const replies = await redis()
    .multi()
    .incr(key)
    .expire(key, ATTEMPT_WINDOW_S, 'NX')
    .ttl(key)
    .exec()
    .catch(() => null);
  // Without the counter there is no protection against guessing. Open sessions keep working.
  if (!replies) throw new ApiError('service_unavailable', 'Sign-in is unavailable for a moment. Try again shortly');
  const [attempts, , ttl] = replies.map((r) => Number(r[1]));
  if ((attempts ?? 0) > MAX_ATTEMPTS) {
    throw new ApiError('rate_limit_exceeded', 'Too many sign-in attempts. Wait a few minutes and try again', { retryAfterS: ttl ?? ATTEMPT_WINDOW_S });
  }

  const [row] = await db().select().from(adminUsers).where(eq(adminUsers.email, address));
  decoy ??= hashPassword(randomBytes(16).toString('hex'));
  const ok = await verifyPassword(row?.passwordHash ?? (await decoy), password);
  if (!row || !ok) throw new ApiError('invalid_api_key', 'Wrong email or password', { extra: { code: 'invalid_credentials' } });

  await redis().del(key).catch(() => {});
  const token = randomBytes(32).toString('base64url');
  await db().delete(adminSessions).where(lt(adminSessions.expiresAt, new Date()));
  await db()
    .insert(adminSessions)
    .values({ tokenHash: sha256(token), userId: row.id, expiresAt: new Date(Date.now() + SESSION_HOURS * 3600_000) });
  return { token, user: { id: row.id, email: row.email, name: row.name, role: row.role } };
}

export async function logout(): Promise<void> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (token) await db().delete(adminSessions).where(eq(adminSessions.tokenHash, sha256(token)));
}

/** Cached for one request: the layout and the page ask once between them. */
export const currentUser = cache(async (): Promise<User | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const [row] = await db()
    .select({ id: adminUsers.id, email: adminUsers.email, name: adminUsers.name, role: adminUsers.role })
    .from(adminSessions)
    .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.userId))
    .where(and(eq(adminSessions.tokenHash, sha256(token)), gt(adminSessions.expiresAt, new Date())));
  return row ?? null;
});

/** For pages. Every page calls it itself: a layout does not run again on client-side navigation. */
export async function requireUser(): Promise<User> {
  return (await currentUser()) ?? redirect('/login');
}
