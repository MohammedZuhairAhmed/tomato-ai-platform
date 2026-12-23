import 'server-only';
import { type Actor, pgCode } from '@tomato/db';
import { ApiError, newTraceId } from '@tomato/shared';
import type { z } from 'zod';
import { actorOf, currentUser, notSignedIn, type User } from './auth.ts';
import { describeError, log } from './log.ts';
import { sameOrigin } from './origin.ts';

interface Context<P> {
  req: Request;
  params: P;
  user: User;
  actor: Actor;
}

export function errorResponse(e: unknown, req?: Request): Response {
  const trace_id = newTraceId();
  let err: ApiError;
  if (e instanceof ApiError) err = e;
  else if (pgCode(e) === '23505') err = new ApiError('conflict', 'That name is already taken');
  else {
    err = new ApiError('internal_error', 'Something went wrong. The change was not saved');
  }
  const reason = err.status === 500 ? describeError(e) : err.message;
  log(err.status >= 500 ? 'error' : 'warn', 'admin request failed', { trace_id, status: err.status, code: err.code, reason, method: req?.method, path: req && new URL(req.url).pathname });
  const headers = { 'x-request-id': trace_id, ...(err.retryAfterS ? { 'retry-after': String(err.retryAfterS) } : {}) };
  return Response.json(err.toBody(trace_id), { status: err.status, headers });
}

/** Refuses a cross-site write, then turns whatever the handler throws into one error shape. */
export async function guard(req: Request, handler: () => Promise<Response>): Promise<Response> {
  try {
    if (req.method !== 'GET' && !sameOrigin(req.headers)) throw new ApiError('forbidden', 'Cross-site request refused');
    return await handler();
  } catch (e) {
    return errorResponse(e, req);
  }
}

/** Wraps every route that needs a session. What a role may write is decided in packages/db/control.ts. */
export const route =
  <P = Record<string, never>>(handler: (c: Context<P>) => Promise<unknown>, status = 200) =>
  (req: Request, ctx: { params: Promise<P> }): Promise<Response> =>
    guard(req, async () => {
      const user = await currentUser();
      if (!user) throw notSignedIn();
      const result = await handler({ req, params: await ctx.params, user, actor: actorOf(user) });
      return Response.json(result ?? { ok: true }, { status, headers: { 'cache-control': 'no-store' } });
    });

export async function readBody<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S>> {
  const text = await req.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError('invalid_request', 'The request body is not valid JSON');
  }
  return parse(schema, json);
}

export function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  const param = issue?.path.join('.') ?? '';
  throw new ApiError('invalid_request', `${param ? `${param}: ` : ''}${issue?.message ?? 'Invalid input'}`, param ? { param } : {});
}

/** For the few admin actions that live in Redis and so do not pass through control.ts. */
export function requireRole(actor: Actor, roles: Actor['role'][], what: string): void {
  if (!roles.includes(actor.role)) throw new ApiError('forbidden', `The ${actor.role} role cannot ${what}`);
}

/** ClickHouse is optional for most of this app, so its failure is a clear 503 and not a 500. */
export const fromClickHouse = <T>(query: Promise<T>): Promise<T> =>
  query.catch((e: unknown) => {
    log('error', 'ClickHouse query failed', { error: describeError(e) });
    throw new ApiError('service_unavailable', 'The trace store is not reachable. Teams, prompts and evals still work');
  });
