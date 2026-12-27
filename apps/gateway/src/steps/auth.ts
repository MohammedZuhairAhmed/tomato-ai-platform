import { ApiError, sha256 } from '@tomato/shared';
import type { RequestContext } from '../context.ts';
import type { Services } from '../services.ts';

/** Its keys may name the team that pays for a request. */
const EVAL_RUNNER_TEAM = 'team_eval_runner';
export const BILL_TEAM_HEADER = 'x-tomato-bill-team';

/**
 * Refused for everybody else, and never just ignored: a caller could otherwise spend another team's money,
 * or believe that somebody else had paid.
 */
export async function choosePayer(ctx: Pick<RequestContext, 'team' | 'billTo'>, s: Services, billTeam: string | undefined): Promise<void> {
  if (billTeam === undefined) return;
  if (ctx.team.id !== EVAL_RUNNER_TEAM) throw new ApiError('forbidden', `Only the eval runner may send ${BILL_TEAM_HEADER}.`);
  const payer = await s.config.resolveTeam(billTeam);
  if (!payer || payer.deleted || payer.created_via_eval_hook) throw new ApiError('invalid_request', `${BILL_TEAM_HEADER}: there is no team with that id.`, { param: BILL_TEAM_HEADER });
  ctx.billTo = payer;
}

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
