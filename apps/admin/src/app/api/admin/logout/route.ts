import { cookies } from 'next/headers';
import { guard } from '@/lib/api.ts';
import { logout, SESSION_COOKIE } from '@/lib/auth.ts';

export const POST = (req: Request) =>
  guard(req, async () => {
    await logout();
    (await cookies()).delete(SESSION_COOKIE);
    return Response.json({ ok: true });
  });
