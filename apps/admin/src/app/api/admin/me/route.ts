import { route } from '@/lib/api.ts';

export const GET = route(async ({ user }) => ({ user }));
