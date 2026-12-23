import { cookies } from 'next/headers';
import { guard, readBody } from '@/lib/api.ts';
import { login, SESSION_COOKIE, SESSION_HOURS } from '@/lib/auth.ts';
import { clientIp, secureCookie } from '@/lib/origin.ts';
import { loginBody } from '@/lib/schemas.ts';

export const POST = (req: Request) =>
  guard(req, async () => {
    const { email, password } = await readBody(req, loginBody);
    const { token, user } = await login(email, password, clientIp(req.headers));
    (await cookies()).set(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: secureCookie(req.headers),
      path: '/',
      maxAge: SESSION_HOURS * 3600,
    });
    return Response.json({ user });
  });
