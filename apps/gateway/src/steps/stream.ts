import type { FastifyReply } from 'fastify';
import {
  ApiError, type AssistantMessage, type ChatChunk, type ChatRequest, type ChatResult, type FinishReason, makeUsage, StreamRehydrator, type ToolCallDelta, ZERO_USAGE,
} from '@tomato/shared';
import type { CachedAnswer } from '../cache/semantic.ts';
import type { Attempt, RequestContext } from '../context.ts';
import { ProviderError } from '../providers/types.ts';
import type { Services } from '../services.ts';
import { settings } from '../settings.ts';
import { estimateTokens } from './admit.ts';
import { type CallScope, ClientGone, type ProviderCall } from './execute.ts';
import { StopCutter } from './stop.ts';

/** Server-sent events to the caller. Waits for a slow reader instead of filling memory. */
export class SseWriter {
  private started = false;

  constructor(
    private readonly reply: FastifyReply,
    private readonly ctx: RequestContext,
    private readonly headers: () => Record<string, string>,
  ) {}

  get open(): boolean {
    return this.started;
  }

  async write(data: string): Promise<void> {
    const { raw } = this.reply;
    if (!this.started) {
      this.started = true;
      this.ctx.ttfbMs = performance.now() - this.ctx.startedAt;
      raw.writeHead(200, { ...this.headers(), 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    }
    if (this.ctx.abort.signal.aborted) throw new ClientGone();
    if (raw.write(`data: ${data}\n\n`)) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => raw.destroy(), settings.timeouts.clientStallMs);
      const done = () => (clearTimeout(timer), raw.off('drain', done), raw.off('close', done), resolve());
      raw.on('drain', done).on('close', done);
    });
    if (this.ctx.abort.signal.aborted) throw new ClientGone();
  }
  chunk = (c: ChatChunk): Promise<void> => this.write(JSON.stringify(c));

  async done(): Promise<void> {
    await this.write('[DONE]');
    this.reply.raw.end();
  }
}

export interface OpenStream {
  first: ChatChunk[];
  rest: AsyncIterator<ChatChunk>;
  scope: CallScope;
  release(): void;
}

export const hasContent = (c: ChatChunk): boolean => {
  const choice = c.choices[0];
  return Boolean(choice && (choice.delta.content || choice.delta.tool_calls?.length || choice.delta.refusal || choice.finish_reason));
};

/** Opens a stream and reads up to its first real content. Until then a failure can still fall back. */
export const openStream: ProviderCall<OpenStream> = async (adapter, req, model, scope) => {
  const rest = adapter.chatStream(req, model, scope)[Symbol.asyncIterator]();
  const first: ChatChunk[] = [];
  for (;;) {
    const { value, done } = await rest.next();
    if (done) throw new ProviderError('unavailable', 'The provider closed the stream without an answer');
    first.push(value);
    if (hasContent(value)) return { first, rest, scope, release: scope.keepSlot() };
  }
};

/** Forwards the stream and returns the whole answer, still with placeholders, for the trace and the cache. */
export async function forward(ctx: RequestContext, s: Services, out: SseWriter, stream: OpenStream, attempt: Attempt, req: ChatRequest): Promise<{ result: ChatResult; finish: ChatChunk | null }> {
  const { caps } = ctx.served ?? { caps: { stop: true } };
  const stop = StopCutter.for(req.stop, caps.stop);
  const real = (json: boolean) => (ctx.team.pii_rehydrate ? new StreamRehydrator(ctx.redaction, json) : null);
  const isJson = req.response_format?.type === 'json_schema' || req.response_format?.type === 'json_object';
  const contentOut = real(isJson);
  const toolOut = new Map<number, StreamRehydrator | null>();

  let text = '';
  let refusal = '';
  const tools: { id: string; name: string; arguments: string }[] = [];
  let finish: ChatChunk | null = null;
  let last: ChatChunk | null = null;

  const handle = async (c: ChatChunk): Promise<void> => {
    if (c.usage) {
      attempt.usage = c.usage;
      return;
    }
    const choice = c.choices[0];
    if (!choice) return;
    last = c;
    const delta = { ...choice.delta };
    if (delta.content) {
      const kept = stop.push(delta.content);
      text += kept;
      delta.content = contentOut ? contentOut.push(kept) : kept;
    }
    refusal += delta.refusal ?? '';
    if (delta.tool_calls) delta.tool_calls = delta.tool_calls.map((t) => toolDelta(t));
    // Text that is held back leaves an empty chunk, which is not worth sending.
    const empty = !delta.content && !delta.tool_calls?.length && !delta.refusal && !delta.role;
    if (!empty) await out.chunk({ ...c, choices: [{ ...choice, delta, finish_reason: null }] });
    if (choice.finish_reason) finish = { ...c, choices: [{ ...choice, delta: {}, finish_reason: stop.stopped ? 'stop' : choice.finish_reason }] };
  };
  const toolDelta = (t: ToolCallDelta): ToolCallDelta => {
    tools[t.index] ??= { id: '', name: '', arguments: '' };
    const known = tools[t.index] as (typeof tools)[number];
    known.id ||= t.id ?? '';
    known.name ||= t.function?.name ?? '';
    known.arguments += t.function?.arguments ?? '';
    if (!toolOut.has(t.index)) toolOut.set(t.index, real(true));
    const r = toolOut.get(t.index);
    return r && t.function?.arguments ? { ...t, function: { ...t.function, arguments: r.push(t.function.arguments) } } : t;
  };

  const idle = () => setTimeout(() => stream.scope.abort(new ProviderError('timeout', 'The stream stopped moving')), settings.timeouts.streamIdleMs);
  try {
    for (const c of stream.first) await handle(c);
    for (;;) {
      const timer = idle();
      const waiting = performance.now();
      const next = await stream.rest.next().finally(() => {
        clearTimeout(timer);
        ctx.externalMs += performance.now() - waiting;
      });
      if (next.done) break;
      await handle(next.value);
    }
    attempt.open = false;

    // Whatever was held back as a possible placeholder or stop sequence goes out before the end.
    const tail = stop.flush();
    text += tail;
    const restText = (contentOut ? contentOut.push(tail) + contentOut.flush() : tail);
    const restTools = [...toolOut].flatMap(([index, r]) => {
      const rest = r?.flush();
      return rest ? [{ index, function: { arguments: rest } }] : [];
    });
    if (last && (restText || restTools.length)) {
      const delta = { ...(restText ? { content: restText } : {}), ...(restTools.length ? { tool_calls: restTools } : {}) };
      await out.chunk({ ...(last as ChatChunk), choices: [{ index: 0, delta, finish_reason: null, logprobs: null }] });
    }
  } catch (e) {
    // The provider billed what it had produced so far. It did not say how much, so it is estimated.
    const known = e instanceof ProviderError ? (e.detail.usage ?? attempt.usage) : attempt.usage;
    const written = Math.ceil((text.length + tools.reduce((n, t) => n + (t?.arguments.length ?? 0), 0)) / 4);
    attempt.usage = makeUsage(known?.prompt_tokens ?? estimateTokens(req.messages), Math.max(known?.completion_tokens ?? 0, written));
    attempt.estimated = true;
    attempt.open = false;
    stream.scope.abort(new ProviderError('aborted', 'The answer is no longer needed'));
    if (e instanceof ClientGone || ctx.abort.signal.aborted) throw new ClientGone();
    if (attempt.provider !== 'mock') s.breakers.report(attempt.provider, 'fail');
    ctx.log.warn({ provider: attempt.provider, model: attempt.model, provider_request_id: attempt.providerRequestId, sent_chars: text.length, err: e }, 'stream broke in the middle of the answer');
    throw new ApiError('upstream_error', 'The provider stopped in the middle of the answer. Try again.');
  } finally {
    stream.release();
    ctx.redactedOutput = tools.length ? JSON.stringify({ content: text, tool_calls: tools }) : text;
  }

  const message: AssistantMessage = {
    role: 'assistant', content: text || null, refusal: refusal || null,
    ...(tools.length ? { tool_calls: tools.map((t) => ({ id: t.id, type: 'function' as const, function: { name: t.name, arguments: t.arguments } })) } : {}),
  };
  const end = finish as ChatChunk | null;
  const ref = (last ?? stream.first[0]) as ChatChunk;
  return {
    finish: end,
    result: {
      id: ref.id, object: 'chat.completion', created: ref.created, model: ref.model, usage: attempt.usage ?? ZERO_USAGE,
      choices: [{ index: 0, message, finish_reason: (end?.choices[0]?.finish_reason ?? 'stop') as FinishReason, logprobs: null }],
    },
  };
}

/** A cached answer, in the format the caller asked for. */
export function cachedResult(ctx: RequestContext, a: CachedAnswer): ChatResult {
  return {
    id: `chatcmpl-${ctx.requestId}`, object: 'chat.completion', created: Math.floor(ctx.startMs / 1000), model: a.model, usage: a.usage,
    choices: [{ index: 0, message: { role: 'assistant', content: a.content, refusal: null }, finish_reason: a.finish_reason, logprobs: null }],
  };
}

export async function replay(out: SseWriter, r: ChatResult): Promise<ChatChunk> {
  const base = { id: r.id, object: 'chat.completion.chunk' as const, created: r.created, model: r.model };
  const words = (r.choices[0]?.message.content ?? '').match(/\S+\s*|\s+/g) ?? [];
  await out.chunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null, logprobs: null }] });
  for (let i = 0; i < words.length; i += 8) {
    await out.chunk({ ...base, choices: [{ index: 0, delta: { content: words.slice(i, i + 8).join('') }, finish_reason: null, logprobs: null }] });
  }
  return { ...base, choices: [{ index: 0, delta: {}, finish_reason: r.choices[0]?.finish_reason ?? 'stop', logprobs: null }] };
}
