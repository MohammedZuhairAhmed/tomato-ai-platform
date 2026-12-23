import { ApiError, sha256 } from '@tomato/shared';
import type { RequestContext } from '../context.ts';
import type { Services } from '../services.ts';

export async function authenticate(ctx: Pick<RequestContext, 'tracer' | 'team' | 'key'>, s: Services, authorization: string | undefined): Promise<void> {
  const span = ctx.tracer.start('auth');
  try {
    const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? '')?.[1];
    if (!token) throw new ApiError('invalid_api_key', 'Send the team API key as "Authorization: Bearer <key>".');
    const { key, team } = await s.config.resolveKey(sha256(token));
    ctx.key = key;
    ctx.team = team;
    span.end('ok', { 'tomato.team': team.name, 'tomato.key_prefix': key.key_prefix });
  } finally {
    span.end('error');
  }
}
