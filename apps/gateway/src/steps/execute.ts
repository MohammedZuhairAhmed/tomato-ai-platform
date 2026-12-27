import { ApiError, type ChatRequest, type ModelInfo } from '@tomato/shared';
import type { Attempt, RequestContext } from '../context.ts';
import { metrics } from '../metrics.ts';
import { type CallOptions, type FaultKind, type ProviderAdapter, ProviderError } from '../providers/types.ts';
import type { Services } from '../services.ts';
import { settings } from '../settings.ts';

const { retry, timeouts, limits } = settings;

export interface CallScope extends CallOptions {
  /** Stops this one provider call. */
  abort(reason: ProviderError): void;
  /** A stream outlives the call that opened it: it keeps the concurrency slot and must release it. */
  keepSlot(): () => void;
}
export type ProviderCall<T> = (adapter: ProviderAdapter, req: ChatRequest, model: ModelInfo, scope: CallScope, attempt: Attempt) => Promise<T>;

export class ClientGone extends Error {}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });
const failureKinds: FaultKind[] = ['unavailable', 'timeout', 'rate_limited', 'bad_key', 'no_credit'];

/**
 * Tries the candidates in order until one answers.
 *
 *   server error, network     up to 2 retries with random backoff, then the next candidate
 *   timeout                   next candidate: waiting again would use up the deadline
 *   429, bad key, no credit   another key of the same provider if there is one, else next candidate
 *   the request is invalid    back to the caller. For routed requests one other provider may try first
 *
 * `first` puts one model at the front: the repair call uses it to stay with the same model.
 */
export async function execute<T>(ctx: RequestContext, s: Services, req: ChatRequest, call: ProviderCall<T>, first?: ModelInfo): Promise<{ value: T; model: ModelInfo; attempt: Attempt }> {
  const order = first ? [first, ...ctx.candidates.map((c) => c.model).filter((m) => m !== first)] : ctx.candidates.map((c) => c.model);
  const run = new Execution(ctx, s, req, call);
  const skipped: ModelInfo[] = [];

  for (const model of order) {
    if (run.finished(model)) break;
    const why = await run.blocked(model);
    if (why) {
      if (why !== 'chaos') skipped.push(model);
      continue;
    }
    const done = await run.tryModel(model);
    if (done) return { ...done, model };
  }
  // Every healthy candidate failed. One that was skipped for its breaker or a paused key may work by now.
  if (!run.callerError) {
    skipped.sort((a, b) => s.breakers.openedAtS(a.provider) - s.breakers.openedAtS(b.provider));
    for (const model of skipped) {
      if (run.finished(model)) break;
      const done = await run.tryModel(model, true);
      if (done) return { ...done, model };
    }
  }
  throw run.failure();
}

class Execution<T> {
  callerError: ProviderError | null = null;
  private callerErrorFrom = '';
  private readonly errors: ProviderError[] = [];
  private readonly deadline: number;

  constructor(
    private readonly ctx: RequestContext,
    private readonly s: Services,
    private readonly req: ChatRequest,
    private readonly call: ProviderCall<T>,
  ) {
    this.deadline = ctx.startedAt + timeouts.overallMs;
  }

  private left = (): number => this.deadline - performance.now();

  finished(next: ModelInfo): boolean {
    if (this.ctx.abort.signal.aborted) throw new ClientGone();
    if (this.left() <= 50) return true;
    // An invalid request is worth one try at a different provider, and only if the caller left the choice to us.
    return this.callerError !== null && (this.ctx.candidates[0]?.model.id === this.ctx.requestedModel || next.provider === this.callerErrorFrom);
  }

  /** Reason to skip this model without calling it, or null. */
  async blocked(model: ModelInfo): Promise<string | null> {
    const { ctx, s } = this;
    const provider = model.provider;
    const skip = (reason: string, chaos = false): string => {
      ctx.log.info({ provider, model: model.id, reason }, 'provider skipped');
      ctx.tracer.start('provider.attempt', { 'gen_ai.system': provider, 'gen_ai.request.model': model.id, 'tomato.skipped': reason, 'tomato.chaos': chaos }).end('error');
      return chaos ? 'chaos' : reason;
    };
    if (ctx.chaos === provider) {
      // Counted on a breaker that only this team's chaos requests see. Tests cannot slow down real traffic.
      const scope = `${provider}:t:${ctx.team.id}`;
      const open = !(await s.breakers.acquire(scope));
      if (!open) s.breakers.report(scope, 'fail');
      ctx.tries++;
      return skip(open ? 'chaos: breaker open' : 'chaos: simulated 503', true);
    }
    const key = s.credentials.pick(provider);
    if ('blocked' in key) {
      // A rejected key or an empty account is a broken provider, and its breaker should show that.
      if (key.blocked === 'unusable') s.breakers.report(provider, 'fail');
      return skip(`no usable key: ${key.reason}`);
    }
    if (provider !== 'mock' && !(await s.breakers.acquire(provider))) return skip('breaker open');
    if (s.slots.count(`p:${provider}`) >= limits.perProvider) return skip('too many calls in flight');
    return null;
  }

  async tryModel(model: ModelInfo, lastResort = false): Promise<{ value: T; attempt: Attempt } | null> {
    const { ctx, s } = this;
    const provider = model.provider;
    for (let retries = 0; ; ) {
      const key = s.credentials.pick(provider, lastResort);
      if ('blocked' in key) return null;
      const attempt: Attempt = { provider, model: model.id, usage: null, estimated: false, open: true };
      ctx.attempts.push(attempt);
      ctx.tries++;
      s.retries.call(provider);
      const span = ctx.tracer.start('provider.attempt', {
        'gen_ai.system': provider, 'gen_ai.request.model': model.id, 'tomato.key': key.label, 'tomato.retry': retries, 'tomato.chaos': false,
      });
      const started = performance.now();
      try {
        const value = await this.callOnce(model, key.key, attempt);
        attempt.open = attempt.usage === null;
        const ms = performance.now() - started;
        attempt.ms = ms;
        metrics.attempts.inc({ provider, outcome: 'ok' });
        if (provider !== 'mock') {
          s.breakers.report(provider, 'ok');
          s.shared.recordLatency(provider, model.id, ctx.stream ? 'stream' : 'full', ms);
        }
        span.end('ok', { ...providerId(attempt), ...usageAttributes(attempt) });
        ctx.log.debug({ provider, model: model.id, key: key.label, retry: retries, ms: Math.round(ms), provider_request_id: attempt.providerRequestId }, 'provider answered');
        return { value, attempt };
      } catch (e) {
        attempt.open = ctx.abort.signal.aborted;
        // An ApiError comes from translating the request, before anything was sent: that is the caller's mistake.
        const err = e instanceof ProviderError ? e : new ProviderError(e instanceof ApiError ? 'caller' : 'unavailable', (e as Error).message);
        if (err.detail.usage) attempt.usage = err.detail.usage;
        metrics.attempts.inc({ provider, outcome: err.kind });
        span.end('error', { 'error.type': err.kind, 'error.message': err.message.slice(0, 500), ...(err.detail.status ? { 'http.response.status_code': err.detail.status } : {}), ...providerId(attempt), ...usageAttributes(attempt) });
        if (err.kind === 'aborted' || ctx.abort.signal.aborted) throw new ClientGone();
        ctx.log.warn(
          {
            provider, model: model.id, key: key.label, kind: err.kind, provider_status: err.detail.status, reason: err.message.slice(0, 300),
            retry: retries, ms: Math.round(performance.now() - started), provider_request_id: attempt.providerRequestId,
          },
          'provider call failed',
        );
        this.errors.push(err);

        if (err.kind === 'caller') {
          this.callerErrorFrom = this.callerError ? this.callerErrorFrom : provider;
          this.callerError ??= err;
          return null;
        }
        if (err.kind === 'model_missing') {
          s.credentials.modelMissing(provider, model.id);
          return null;
        }
        if (err.kind === 'bad_key') s.credentials.rejected(provider, key, err.message);
        if (err.kind === 'no_credit') s.credentials.noCredit(provider, key, err.message);
        if (err.kind === 'rate_limited') s.credentials.rateLimited(provider, key, err.detail.retryAfterMs);
        const keyProblem = err.kind === 'bad_key' || err.kind === 'no_credit' || err.kind === 'rate_limited';
        // Another key can take over at once. The provider itself is fine then, so its breaker is left alone.
        if (keyProblem && !lastResort && !('blocked' in s.credentials.pick(provider))) continue;
        if (failureKinds.includes(err.kind) && provider !== 'mock') s.breakers.report(provider, 'fail');
        if (err.kind !== 'unavailable' || lastResort) return null;

        const wait = Math.random() * Math.min(retry.capMs, retry.baseMs * 2 ** retries);
        if (retries >= retry.maxPerProvider || this.left() < wait + 100 || !s.retries.tryRetry(provider)) return null;
        retries++;
        await sleep(wait, ctx.abort.signal);
        if (ctx.abort.signal.aborted) throw new ClientGone();
        // The breaker may have opened because of these very failures.
        if (s.breakers.state(provider) === 'open') return null;
      }
    }
  }

  private async callOnce(model: ModelInfo, apiKey: string, attempt: Attempt): Promise<T> {
    const { ctx, s } = this;
    if (s.shared.hasFault(model.provider)) throw new ProviderError('unavailable', 'Fault switched on by an admin', { status: 503 });
    const slot = `p:${model.provider}`;
    if (!s.slots.tryTake(slot, limits.perProvider)) throw new ProviderError('unavailable', 'Too many calls in flight to this provider');
    const abort = new AbortController();
    const onClientGone = () => abort.abort(new ProviderError('aborted', 'The caller closed the connection'));
    ctx.abort.signal.addEventListener('abort', onClientGone, { once: true });
    const limit = Math.min(ctx.stream ? timeouts.firstByteMs : timeouts.attemptMs, Math.max(1, this.left()));
    const timer = setTimeout(() => abort.abort(new ProviderError('timeout', `No answer within ${Math.round(limit)} ms`)), limit);
    const started = performance.now();
    let release = () => s.slots.release(slot);
    const cleanUp = () => {
      ctx.abort.signal.removeEventListener('abort', onClientGone);
      release();
    };
    let kept = false;
    const scope: CallScope = {
      apiKey,
      signal: abort.signal,
      clientRequestId: `${ctx.traceId}-${ctx.tries}`,
      onRequestId: (id) => {
        attempt.providerRequestId = id;
      },
      abort: (reason) => abort.abort(reason),
      keepSlot: () => {
        kept = true;
        return () => {
          cleanUp();
          release = () => {};
        };
      },
    };
    try {
      const adapter = s.adapters.get(model.provider);
      if (!adapter) throw new ProviderError('unavailable', `No adapter for ${model.provider}`);
      return await this.call(adapter, this.req, model, scope, attempt);
    } finally {
      clearTimeout(timer);
      if (!kept) cleanUp();
      ctx.externalMs += performance.now() - started;
    }
  }

  failure(): ApiError {
    if (this.callerError) return new ApiError('invalid_request', `The provider refused this request: ${this.callerError.message}`);
    const last = this.errors.at(-1);
    if (this.errors.length && this.errors.every((e) => e.kind === 'timeout')) {
      return new ApiError('upstream_timeout', 'No provider answered in time. Try again.', { retryAfterS: 2 });
    }
    return new ApiError('all_providers_unavailable', `Every provider for this request failed${last ? ` (last problem: ${last.kind.replaceAll('_', ' ')})` : ''}. Try again shortly.`, { retryAfterS: 5 });
  }
}

const providerId = (a: Attempt): Record<string, string> => (a.providerRequestId ? { 'tomato.provider_request_id': a.providerRequestId } : {});
const usageAttributes = (a: Attempt): Record<string, number | boolean> =>
  a.usage
    ? {
        'gen_ai.usage.input_tokens': a.usage.prompt_tokens,
        'gen_ai.usage.output_tokens': a.usage.completion_tokens,
        'gen_ai.usage.cached_tokens': a.usage.prompt_tokens_details.cached_tokens,
        'tomato.usage_estimated': a.estimated,
      }
    : {};
