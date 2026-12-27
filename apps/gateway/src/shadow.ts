import { keys } from '@tomato/redis';
import { type ChatRequest, type ChatResult, contentText, makeUsage, type ModelInfo, newUlid, periodKey, scrub, type ShadowConfig, type ShadowResult, type TeamConfig, type Usage } from '@tomato/shared';
import type { Attempt, RequestContext } from './context.ts';
import { log } from './logger.ts';
import { metrics } from './metrics.ts';
import { ProviderError } from './providers/types.ts';
import { catalogueOf, type Services } from './services.ts';
import { settings } from './settings.ts';
import { estimateTokens } from './steps/admit.ts';
import { chargePlatform, costMc } from './steps/finalize.ts';
import { checkFor, stripFences } from './steps/guardrails-out.ts';
import { hasContent } from './steps/stream.ts';

const SLOT = 'shadow';

/** Everything a copy knows. Placeholders stand for personal data, and there is nothing here that could turn them back. */
interface Copy {
  test: ShadowConfig;
  team: TeamConfig;
  model: ModelInfo;
  req: ChatRequest;
  stream: boolean;
  traceId: string;
  /** The answer that the caller got, still with placeholders. */
  realAnswer: string;
  /** What the gateway's own check said about the first answer. A repaired one was not valid, whatever the caller got. Null when nothing was checked. */
  realValid: boolean | null;
  real: Pick<ShadowResult, 'ts' | 'test_id' | 'team_id' | 'trace_id' | 'span_id' | 'stream' | 'real_provider' | 'real_model' | 'shadow_provider' | 'shadow_model' | 'real_ms' | 'real_tokens_in' | 'real_tokens_out' | 'real_cost_mc'>;
}
interface Answer {
  text: string;
  tools: { name: string; arguments: string }[];
  usage: Usage;
  ms: number;
}

/**
 * Sends a copy of some requests to a candidate model, after the caller has got the real answer. One rule is
 * above all others: a copy must never harm real traffic. It has no retry and no fallback, it reports to no
 * breaker, no retry budget, no key state and no latency sample, there is no queue, and whenever anything is
 * tight it is left out and counted as skipped.
 */
export class ShadowRunner {
  private stopping = false;
  private readonly running = new Map<AbortController, Promise<void>>();
  /** Providers that said "too many requests", until when. */
  private readonly paused = new Map<string, number>();

  constructor(
    private readonly s: Services,
    private readonly random: () => number = Math.random,
  ) {}

  /** Called at the end of every request. Never throws and never waits. */
  offer(ctx: RequestContext, aborted: boolean): void {
    try {
      const test = ctx.team?.shadow;
      if (!test || Date.parse(test.ends_at) <= Date.now() || !this.wanted(ctx, test, aborted)) return;
      const model = catalogueOf(this.s).find(test.model);
      const copy = this.copyOf(ctx, test, model);
      const why = this.stopping ? 'stopping' : this.blocked(ctx, model);
      if (why || !model) return this.report(copy, { outcome: 'skipped', reason: why ?? 'model is off' });
      const abort = new AbortController();
      const done = this.run({ ...copy, model }, abort)
        .catch((err: unknown) => log.warn({ err, trace_id: copy.traceId }, 'shadow copy failed'))
        .finally(() => {
          this.s.slots.release(SLOT);
          this.s.slots.release(`p:${model.provider}`);
          this.running.delete(abort);
        });
      this.running.set(abort, done);
    } catch (err) {
      log.warn({ err }, 'shadow copy could not be made');
    }
  }

  /** Is this a request that can be compared at all? Those that cannot are not counted anywhere. */
  private wanted(ctx: RequestContext, test: ShadowConfig, aborted: boolean): boolean {
    if (aborted || ctx.abort.signal.aborted || ctx.status !== 200 || !ctx.served || ctx.cache === 'hit' || ctx.chaos || ctx.team.created_via_eval_hook) return false;
    if (ctx.served.id === test.model || ctx.served.provider === 'mock') return false;
    if (this.random() * 100 >= test.percent) return false;
    if (!ctx.req.messages.every((m) => !Array.isArray(m.content) || m.content.every((p) => p.type === 'text'))) return false;
    // Adding up lengths first, so that a very large request is never written out as JSON.
    if (ctx.req.messages.reduce((n, m) => n + contentText(m.content).length, 0) > settings.shadow.maxBodyBytes) return false;
    return Buffer.byteLength(JSON.stringify([ctx.req.messages, ctx.req.tools, ctx.req.response_format])) <= settings.shadow.maxBodyBytes;
  }

  /** Why this copy is left out, or null. When it returns null, both slots are taken. */
  private blocked(ctx: RequestContext, model: ModelInfo | undefined): string | null {
    const { s } = this;
    if (!model || model.provider === 'mock' || !s.adapters.has(model.provider) || !s.config.card().models[model.id]) return 'model is off';
    const { allowed_providers: allowed } = ctx.team;
    // The list may have changed since the test was started. It is a promise about where the data goes.
    if (allowed && !allowed.includes(model.provider)) return 'provider not allowed';
    if ((ctx.req.tools?.length && !model.caps.tools) || (ctx.req.response_format?.type === 'json_schema' && !model.caps.jsonSchema)) return 'model lacks an ability';
    if (s.loopLag.tooHigh) return 'gateway busy';
    if ((this.paused.get(model.provider) ?? 0) > Date.now()) return 'provider rate limit';
    if (s.breakers.state(model.provider) !== 'closed') return 'breaker not closed';
    if (s.shared.hasFault(model.provider)) return 'simulated outage';
    if ('blocked' in s.credentials.pick(model.provider)) return 'no usable key';
    // Without Redis nobody knows what was spent, and real requests need every bit of what still works.
    if (!s.breakers.redisUp) return 'Redis is away';
    if (s.budget.seededShare() >= settings.shadow.maxShareOfCap) return 'half of the platform cap is used';
    const slot = `p:${model.provider}`;
    if (s.slots.count(slot) >= settings.limits.perProvider / 2) return 'provider busy';
    if (!s.slots.tryTake(SLOT, settings.shadow.maxRunning)) return 'too many copies running';
    s.slots.tryTake(slot, settings.limits.perProvider);
    return null;
  }

  private copyOf(ctx: RequestContext, test: ShadowConfig, model: ModelInfo | undefined): Omit<Copy, 'model'> {
    const { messages, tools, tool_choice, parallel_tool_calls, response_format, temperature, top_p, stop, seed, max_tokens, max_completion_tokens } = ctx.req;
    // Named one by one: `user` and prompt variables hold what the caller typed and stay here.
    const fields = { tools, tool_choice, parallel_tool_calls, response_format, temperature, top_p, stop, seed, max_tokens, max_completion_tokens };
    const req = { model: test.model, messages, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v != null)) } as ChatRequest;
    // After a repair the first call is the one to compare with: the candidate gets no second chance either.
    const answered = ctx.attempts.filter((a) => a.usage && a.ms !== undefined);
    const call = ctx.repaired ? answered[0] : answered.findLast((a) => a.model === ctx.served?.id);
    return {
      test, team: ctx.team, req, stream: ctx.stream, traceId: ctx.traceId, realAnswer: ctx.redactedOutput ?? '', realValid: ctx.repaired ? false : ctx.outputValid,
      real: {
        ts: new Date().toISOString(), test_id: test.id, team_id: ctx.team.id, trace_id: ctx.traceId, span_id: ctx.rootSpanId, stream: ctx.stream,
        real_provider: call?.provider ?? ctx.served?.provider ?? '', real_model: call?.model ?? ctx.served?.id ?? '', shadow_provider: model?.provider ?? '', shadow_model: test.model,
        real_ms: call?.ms ?? 0, real_tokens_in: call?.usage?.prompt_tokens ?? 0, real_tokens_out: call?.usage?.completion_tokens ?? 0, real_cost_mc: call ? costMc(this.s, [call], ctx.startMs) : 0,
      },
    };
  }

  private async run(copy: Copy, abort: AbortController): Promise<void> {
    const { s } = this;
    const { test, model } = copy;
    const day = periodKey('daily', Date.now());
    const spent = await s.redis.get(keys.shadowSpend(test.id, day)).then((v) => Number(v ?? 0), () => null);
    if (spent === null) return this.report(copy, { outcome: 'skipped', reason: 'Redis is away' });
    if (spent >= test.daily_limit_mc) return this.report(copy, { outcome: 'skipped', reason: 'daily limit reached' });
    const key = s.credentials.pick(model.provider);
    if ('blocked' in key || this.stopping) return this.report(copy, { outcome: 'skipped', reason: this.stopping ? 'stopping' : 'no usable key' });

    // Filled while the answer arrives, so that a broken one is still charged for what it used.
    const partial = { text: '', tools: [] as Answer['tools'], usage: undefined as Usage | undefined, started: false };
    let answer: Answer | null = null;
    let error: ProviderError | null = null;
    try {
      answer = await this.call(copy, key.key, abort, partial);
    } catch (e) {
      error = e instanceof ProviderError ? e : new ProviderError('unavailable', (e as Error).message);
      if (error.kind === 'rate_limited') this.paused.set(model.provider, Date.now() + settings.shadow.pauseAfter429Ms);
    }
    const known = answer?.usage ?? error?.detail.usage ?? partial.usage;
    const written = Math.ceil((partial.text.length + partial.tools.reduce((n, t) => n + t.arguments.length, 0)) / 4);
    // Stopped half way or too slow: the provider bills what it had read and produced, and did not say how
    // much. Without the estimate a slow candidate would never reach the daily limit.
    const usage = known ?? (partial.started || error?.kind === 'timeout' || (error?.kind === 'aborted' && this.stopping) ? makeUsage(estimateTokens(copy.req.messages), written) : null);
    const attempt: Attempt = { provider: model.provider, model: model.id, usage, estimated: !known, open: false };
    const cost = usage ? costMc(s, [attempt], Date.now()) : 0;
    if (usage) {
      chargePlatform(s, { traceId: copy.traceId }, attempt, 'shadow');
      s.redis.pipeline().incrby(keys.shadowSpend(test.id, day), cost).expire(keys.shadowSpend(test.id, day), 2 * 86_400).exec().catch(() => {});
    }
    const used = { shadow_tokens_in: usage?.prompt_tokens ?? 0, shadow_tokens_out: usage?.completion_tokens ?? 0, shadow_cost_mc: cost };
    if (!answer) return this.report(copy, { outcome: 'failed', reason: error?.kind.replaceAll('_', ' ') ?? 'unavailable', ...used });
    this.report(copy, { outcome: 'ok', reason: '', shadow_ms: answer.ms, ...used, ...compare(copy, answer), answer: this.stored(copy, answer) });
  }

  /** One try, in the same mode as the real request, so that the times can be compared. */
  private async call(copy: Copy, apiKey: string, abort: AbortController, partial: { text: string; tools: Answer['tools']; usage: Usage | undefined; started: boolean }): Promise<Answer> {
    const { shadow } = settings;
    const adapter = this.s.adapters.get(copy.model.provider);
    if (!adapter) throw new ProviderError('unavailable', 'The provider is gone');
    const limit = (ms: number, what: string) => setTimeout(() => abort.abort(new ProviderError('timeout', what)), ms);
    const opts = { apiKey, signal: abort.signal };
    const started = performance.now();
    const total = limit(copy.stream ? shadow.totalMs : shadow.fullMs, 'The copy took too long');
    const first = copy.stream ? limit(shadow.firstByteMs, 'No first byte in time') : undefined;
    try {
      if (!copy.stream) return fromResult(await adapter.chat(copy.req, copy.model, opts), performance.now() - started);
      let ms = 0;
      for await (const c of adapter.chatStream(copy.req, copy.model, opts)) {
        if (!partial.started && hasContent(c)) {
          partial.started = true;
          ms = performance.now() - started;
          clearTimeout(first);
        }
        partial.usage = c.usage ?? partial.usage;
        const delta = c.choices[0]?.delta;
        partial.text += delta?.content ?? '';
        for (const t of delta?.tool_calls ?? []) {
          const known = (partial.tools[t.index] ??= { name: '', arguments: '' });
          known.name ||= t.function?.name ?? '';
          known.arguments += t.function?.arguments ?? '';
        }
      }
      if (!partial.started || !partial.usage) throw new ProviderError('unavailable', 'The provider closed the stream without an answer');
      return { text: partial.text, tools: partial.tools.filter(Boolean), usage: partial.usage, ms };
    } finally {
      clearTimeout(total);
      clearTimeout(first);
    }
  }

  /** Only what the team lets us keep, cleaned and cut like every stored answer. */
  private stored(copy: Copy, a: Answer): string {
    if (!copy.team.payload_logging) return '';
    const text = scrub(a.tools.length ? JSON.stringify({ content: a.text, tool_calls: a.tools }) : a.text, this.s.config.detector(copy.team));
    return text.length <= settings.payloadPartBytes ? text : `${text.slice(0, settings.payloadPartBytes)}… [truncated]`;
  }

  private report(copy: Omit<Copy, 'model'>, r: Partial<ShadowResult> & Pick<ShadowResult, 'outcome' | 'reason'>): void {
    metrics.shadow.inc({ outcome: r.outcome, reason: r.reason });
    const shadow: ShadowResult = {
      ...copy.real, shadow_ms: 0, shadow_tokens_in: 0, shadow_tokens_out: 0, shadow_cost_mc: 0, real_json_valid: null, shadow_json_valid: null, same_tools: null, answer: '', ...r,
    };
    // An event of its own, so it can never become a row of the real requests.
    this.s.events.trace({ schema_version: 1, event_id: newUlid(), summary: null, spans: [], shadow }, copy.team.id);
  }

  /** Ends the running copies and waits until what they used is on its way to the ledger. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const abort of this.running.keys()) abort.abort(new ProviderError('aborted', 'The gateway is stopping'));
    await Promise.allSettled([...this.running.values()]);
  }
}

function fromResult(r: ChatResult, ms: number): Answer {
  const m = r.choices[0]?.message;
  if (!m) throw new ProviderError('unavailable', 'The provider sent no answer', { usage: r.usage });
  return { text: m.content ?? m.refusal ?? '', tools: (m.tool_calls ?? []).map((t) => t.function), usage: r.usage, ms };
}

/** Both answers are looked at in the same way: as the providers sent them, with placeholders. */
function compare(copy: Copy, a: Answer): Pick<ShadowResult, 'real_json_valid' | 'shadow_json_valid' | 'same_tools'> {
  const real = parseToolCalls(copy.realAnswer);
  const check = checkFor(copy.req.response_format);
  const valid = (text: string): boolean => {
    try {
      return check?.(JSON.parse(stripFences(text))) === null;
    } catch {
      return false;
    }
  };
  const names = (calls: { name?: string }[]) => calls.map((c) => c.name ?? '').sort().join('\n');
  return {
    real_json_valid: check ? (copy.realValid ?? valid(real?.text ?? copy.realAnswer)) : null,
    shadow_json_valid: check ? valid(a.text) : null,
    same_tools: copy.req.tools?.length ? names(real?.calls ?? []) === names(a.tools) : null,
  };
}

/** An answer with tool calls is kept as `{ content, tool_calls }`, see noteOutput in pipeline.ts. */
function parseToolCalls(output: string): { text: string; calls: { name?: string }[] } | null {
  try {
    const v = JSON.parse(output) as { content?: string | null; tool_calls?: { name?: string }[] } | null;
    return v && Array.isArray(v.tool_calls) ? { text: v.content ?? '', calls: v.tool_calls } : null;
  } catch {
    return null;
  }
}
