import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiError, type ChatChunk, type ChatResult, makeUsage, mcToCredits } from '@tomato/shared';
import { createContext, type RequestContext } from './context.ts';
import { metrics } from './metrics.ts';
import { catalogueOf, type Services } from './services.ts';
import { settings } from './settings.ts';
import { admit, estimateTokens } from './steps/admit.ts';
import { authenticate, BILL_TEAM_HEADER, choosePayer } from './steps/auth.ts';
import { type CacheMiss, lookUp, store } from './steps/cache.ts';
import { ClientGone, execute, type ProviderCall } from './steps/execute.ts';
import { costMc, finalize, settleRequest } from './steps/finalize.ts';
import { guardrailsIn } from './steps/guardrails-in.ts';
import { checkOutput, enforceSchema, type OutputCheck, prepareOutputCheck, rehydrate } from './steps/guardrails-out.ts';
import { parseChaos, parseRequest } from './steps/parse.ts';
import { resolvePrompt } from './steps/prompt.ts';
import { choosePolicy, route } from './steps/route.ts';
import { StopCutter } from './steps/stop.ts';
import { cachedResult, forward, openStream, replay, SseWriter } from './steps/stream.ts';

const header = (req: FastifyRequest, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

/** The whole hot path, top to bottom. Each step may end the request by throwing an ApiError. */
export async function chatCompletions(request: FastifyRequest, reply: FastifyReply, s: Services): Promise<void> {
  const ctx = createContext({ traceparent: header(request, 'traceparent'), requestId: header(request, 'x-request-id'), user: header(request, 'x-tomato-user') });
  const out = new SseWriter(reply, ctx, () => responseHeaders(ctx));
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) ctx.abort.abort();
  });
  // From here on the raw response is ours, for JSON as well as for streams.
  reply.hijack();
  metrics.inFlight.inc();
  let slot: string | null = null;
  let aborted = false;
  try {
    if (s.loopLag.tooHigh) throw overloaded('This gateway has more work than it can do in time.');
    if (!s.slots.tryTake('all', settings.limits.inFlight)) throw overloaded('This gateway is at its limit.');
    slot = 'all';
    await authenticate(ctx, s, header(request, 'authorization'));
    await choosePayer(ctx, s, header(request, BILL_TEAM_HEADER));
    const teamSlot = `t:${ctx.team.id}`;
    if (!s.slots.tryTake(teamSlot, settings.limits.inFlightPerTeam)) throw overloaded(`This team already has ${settings.limits.inFlightPerTeam} requests running.`);
    try {
      ctx.chaos = parseChaos(header(request, 'x-tomato-chaos'), catalogueOf(s).chaosProviders(ctx.payer.allowed_providers));
      parseRequest(ctx, request.body);
      capOutput(ctx);
      await resolvePrompt(ctx, s);
      // Before the redaction, so that answers are checked against the schema as the caller wrote it.
      const check = prepareOutputCheck(ctx);
      guardrailsIn(ctx, s);
      const choice = choosePolicy(ctx, s);
      await admit(ctx, s);
      const cached = await lookUp(ctx, s);
      if ('hit' in cached) await sendCached(ctx, reply, out, cachedResult(ctx, cached.hit));
      else {
        route(ctx, s, choice);
        await (ctx.stream ? answerStream(ctx, s, out, check, cached.miss) : answerJson(ctx, s, reply, check, cached.miss));
      }
    } finally {
      s.slots.release(teamSlot);
    }
  } catch (e) {
    aborted = e instanceof ClientGone || (ctx.abort.signal.aborted && !(e instanceof ApiError));
    if (aborted) {
      ctx.status = 499;
      billOpenAttempt(ctx);
    } else await sendError(ctx, reply, out, toApiError(e, ctx));
    if (ctx.team) await settleRequest(ctx, s);
  } finally {
    if (slot) s.slots.release(slot);
    metrics.inFlight.dec();
    finalize(ctx, s, aborted);
  }
}

const overloaded = (why: string): ApiError => new ApiError('overloaded', `${why} Try again in a moment.`, { retryAfterS: 1 });

/** Teams from the public eval hook have a ceiling on output, because every token is real money. */
function capOutput(ctx: RequestContext): void {
  const cap = ctx.team.max_output_tokens;
  if (!cap) return;
  const asked = ctx.req.max_completion_tokens ?? ctx.req.max_tokens ?? cap;
  const { max_tokens: _old, ...rest } = ctx.req;
  ctx.req = { ...rest, max_completion_tokens: Math.min(asked, cap) };
}

const chat: ProviderCall<ChatResult> = async (adapter, req, model, scope, attempt) => {
  const r = await adapter.chat(req, model, scope);
  attempt.usage = r.usage;
  const choice = r.choices[0];
  if (choice?.message.content && !model.caps.stop && req.stop) {
    const stop = StopCutter.for(req.stop, false);
    const content = stop.push(choice.message.content) + stop.flush();
    if (stop.stopped) return { ...r, choices: [{ ...choice, message: { ...choice.message, content }, finish_reason: 'stop' }] };
  }
  return r;
};

async function answerJson(ctx: RequestContext, s: Services, reply: FastifyReply, check: OutputCheck | null, miss: CacheMiss | null): Promise<void> {
  const { value, model } = await execute(ctx, s, ctx.req, chat);
  servedBy(ctx, model);
  let result = value;
  noteOutput(ctx, result);
  if (check) {
    result = await enforceSchema(ctx, s, check, result, chat);
    noteOutput(ctx, result);
  }
  // Both writes finish before the answer does, so the caller's next request sees them.
  await Promise.all([settleRequest(ctx, s), store(ctx, s, miss, result)]);
  sendJson(ctx, reply, 200, rehydrate(ctx, result), { 'x-tomato-credits': credits(costMc(s, ctx.attempts, ctx.startMs)) });
}

async function answerStream(ctx: RequestContext, s: Services, out: SseWriter, check: OutputCheck | null, miss: CacheMiss | null): Promise<void> {
  const { value: stream, model, attempt } = await execute(ctx, s, ctx.req, openStream);
  servedBy(ctx, model);
  const { result, finish } = await forward(ctx, s, out, stream, attempt, ctx.req);
  // A stream is already with the caller, so a schema problem can only be reported on the trace.
  if (check && result.choices[0]?.message.content) ctx.outputValid = checkOutput(ctx, check, result.choices[0].message.content) === null;
  await Promise.all([settleRequest(ctx, s), store(ctx, s, miss, result)]);
  await endStream(ctx, out, finish, result);
}

/** finish_reason, then usage if it was asked for, then [DONE]. */
async function endStream(ctx: RequestContext, out: SseWriter, finish: ChatChunk | null, result: ChatResult): Promise<void> {
  ctx.status = 200;
  const base = { id: result.id, object: 'chat.completion.chunk' as const, created: result.created, model: result.model };
  if (finish) await out.chunk(finish);
  if (ctx.req.stream_options?.include_usage) await out.chunk({ ...base, choices: [], usage: result.usage });
  await out.done();
}

async function sendCached(ctx: RequestContext, reply: FastifyReply, out: SseWriter, result: ChatResult): Promise<void> {
  if (ctx.stream) await endStream(ctx, out, await replay(out, result), result);
  else sendJson(ctx, reply, 200, result, { 'x-tomato-credits': '0' });
}

function servedBy(ctx: RequestContext, model: NonNullable<RequestContext['served']>): void {
  ctx.served = model;
  // Compared with the first choice of the policy, also when that one was skipped for an open breaker.
  ctx.fallback = model.provider !== ctx.candidates[0]?.model.provider;
}

function noteOutput(ctx: RequestContext, r: ChatResult): void {
  const m = r.choices[0]?.message;
  ctx.redactedOutput = m?.tool_calls?.length ? JSON.stringify({ content: m.content, tool_calls: m.tool_calls.map((t) => ({ id: t.id, ...t.function })) }) : (m?.content ?? m?.refusal ?? null);
}

/** The caller hung up while a provider was still working. The provider bills the input either way. */
function billOpenAttempt(ctx: RequestContext): void {
  const a = ctx.attempts.at(-1);
  if (!a?.open || a.usage) return;
  a.usage = makeUsage(estimateTokens(ctx.req.messages), 0);
  a.estimated = true;
}

const credits = (mc: number): string => String(Number(mcToCredits(mc).toFixed(3)));

/** Present on every response, errors included. */
function responseHeaders(ctx: RequestContext): Record<string, string> {
  return {
    'x-tomato-trace-id': ctx.traceId,
    // The OpenAI SDKs read this one: `response._request_id`, and `request_id` on their errors.
    'x-request-id': ctx.traceId,
    'x-tomato-cache': ctx.cache === 'hit' ? 'hit' : 'miss',
    ...(ctx.cacheSkip ? { 'x-tomato-cache-reason': ctx.cacheSkip } : {}),
    'x-tomato-fallback': String(ctx.fallback),
    ...(ctx.route ? { 'x-tomato-route': ctx.route } : {}),
    ...(ctx.served ? { 'x-tomato-provider': ctx.served.provider } : {}),
    ...(ctx.prompt ? { 'x-tomato-prompt-version': String(ctx.prompt.version) } : {}),
    ...(ctx.prompt?.redirected ? { 'x-tomato-prompt-redirected': 'true' } : {}),
  };
}

function sendJson(ctx: RequestContext, reply: FastifyReply, status: number, body: unknown, extra: Record<string, string> = {}): void {
  ctx.status = status;
  if (reply.raw.destroyed) return;
  const json = JSON.stringify(body);
  reply.raw.writeHead(status, { ...responseHeaders(ctx), ...extra, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(json) });
  reply.raw.end(json);
}

function toApiError(e: unknown, ctx: RequestContext): ApiError {
  if (e instanceof ApiError) return e;
  ctx.log.error({ err: e }, 'unexpected error');
  return new ApiError('internal_error', 'Something went wrong in the gateway. Quote the trace id when you report this.');
}

async function sendError(ctx: RequestContext, reply: FastifyReply, out: SseWriter, e: ApiError): Promise<void> {
  ctx.errorCode = e.code;
  ctx.errorMessage = e.message;
  if (!out.open) {
    sendJson(ctx, reply, e.status, e.toBody(ctx.traceId), e.retryAfterS ? { 'retry-after': String(e.retryAfterS) } : {});
    return;
  }
  // The status line is long gone. The error goes into the stream and the stream ends without [DONE].
  ctx.status = e.status;
  await out.write(JSON.stringify(e.toBody(ctx.traceId))).catch(() => {});
  reply.raw.end();
}
