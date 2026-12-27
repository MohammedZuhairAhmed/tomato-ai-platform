import {
  type ChatChunk, type ChatRequest, type ChatResult, EMBEDDING_MODEL, type FinishReason, makeUsage, type ModelInfo, newUlid, type Usage,
} from '@tomato/shared';
import type { Agent } from 'undici';
import { asProviderError, baseUrl, post, type ProviderResponse, readJson, readSse } from './http.ts';
import { type CallOptions, type FaultKind, type ProviderAdapter, ProviderError } from './types.ts';

/**
 * Optional fields that are safe to forward. Anything else a caller sends stays in the gateway: GPT-6
 * models answer 400 to penalties and logit_bias, and an old client should not break because of them.
 */
const FORWARDED = ['tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'seed', 'reasoning_effort'] as const;

interface RawUsage {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
  /** DeepSeek's name for the cached part. */
  prompt_cache_hit_tokens?: number;
}
const cachedOf = (u: RawUsage): number | undefined => u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? undefined;
/** OpenAI's prompt_tokens already includes the cached part. */
export const fromOpenAiUsage = (u: RawUsage): Usage =>
  makeUsage(u.prompt_tokens, u.completion_tokens, cachedOf(u) ?? 0);

export function toOpenAiBody(req: ChatRequest, model: ModelInfo, stream: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = { model: model.id, messages: req.messages };
  for (const key of FORWARDED) if (req[key] !== undefined && req[key] !== null) body[key] = req[key];
  const maxTokens = req.max_completion_tokens ?? req.max_tokens;
  if (maxTokens) body.max_completion_tokens = maxTokens;
  if (model.caps.stop && req.stop) body.stop = req.stop;
  // GPT-6 models accept function tools and sampling settings in Chat Completions only with
  // reasoning switched off. Off is also the default here: it is faster and cheaper.
  const needsNone = Boolean(req.tools?.length) || req.temperature != null || req.top_p != null;
  if (needsNone || !req.reasoning_effort) body.reasoning_effort = 'none';
  if (req.temperature != null) body.temperature = req.temperature;
  if (req.top_p != null) body.top_p = req.top_p;
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  return body;
}

const CREDIT_CODES = /insufficient_quota|credit_balance|spend_limit|usage_limit|billing/;

export function classifyOpenAi(status: number, text: string, provider = 'OpenAI'): { kind: FaultKind; message: string; code?: string } {
  let err: { message?: string; type?: string; code?: string | null } = {};
  try {
    err = (JSON.parse(text) as { error?: typeof err }).error ?? {};
  } catch {
    // A proxy's HTML error page, for example.
  }
  const code = `${err.type ?? ''} ${err.code ?? ''}`.trim();
  const message = err.message ?? `${provider} answered ${status}`;
  const kind = ((): FaultKind => {
    if (status === 402 || CREDIT_CODES.test(code)) return 'no_credit';
    if (status === 401 || status === 403) return 'bad_key';
    if (status === 429) return 'rate_limited';
    if (err.code === 'model_not_found' || status === 404) return 'model_missing';
    if (status === 408 || status === 409 || status >= 500) return 'unavailable';
    return 'caller';
  })();
  // OpenAI repeats part of the key in this message, so it is not passed on to logs and traces.
  return { kind, message: kind === 'bad_key' ? `${provider} rejected the key (${status})` : message, code };
}

/** Counts that can be charged. A missing or broken one would become a wrong charge, so the answer counts as broken. */
const isUsage = (u: unknown): u is RawUsage => {
  const count = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
  const raw = (u ?? {}) as RawUsage;
  const cached = cachedOf(raw);
  return count(raw.prompt_tokens) && count(raw.completion_tokens) && (cached === undefined || (count(cached) && cached <= raw.prompt_tokens));
};

/** Everything that providers with the Chat Completions format have in common. */
export abstract class OpenAiFormatAdapter implements ProviderAdapter {
  constructor(
    readonly name: string,
    /** For error messages. */
    private readonly title: string,
    private readonly baseUrl: string,
    private readonly pool: Agent,
  ) {}

  protected abstract body(req: ChatRequest, model: ModelInfo, stream: boolean): Record<string, unknown>;
  protected classify(status: number, text: string): ReturnType<typeof classifyOpenAi> {
    return classifyOpenAi(status, text, this.title);
  }

  /** Without a body it is a GET. */
  protected send(path: string, body: unknown, opts: CallOptions): Promise<ProviderResponse> {
    const headers = { authorization: `Bearer ${opts.apiKey}`, ...(opts.clientRequestId ? { 'x-client-request-id': opts.clientRequestId } : {}) };
    return post(this.pool, `${this.baseUrl}${path}`, headers, body, opts, (status, text) => this.classify(status, text));
  }

  async chat(req: ChatRequest, model: ModelInfo, opts: CallOptions): Promise<ChatResult> {
    const res = await this.send('/chat/completions', this.body(req, model, false), opts);
    const raw = (await readJson(res).catch((e: unknown) => {
      throw asProviderError(e, opts.signal);
    })) as ChatResult & { usage?: RawUsage };
    const choice = raw?.choices?.[0];
    if (!choice?.message) throw new ProviderError('unavailable', `${this.title} returned an incomplete answer`);
    if (!isUsage(raw.usage)) throw new ProviderError('unavailable', `${this.title} did not report how many tokens the answer used`);
    const { content, refusal, tool_calls } = choice.message;
    return {
      id: raw.id ?? newAnswerId(),
      object: 'chat.completion',
      created: raw.created ?? nowS(),
      model: model.id,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: content ?? null, refusal: refusal ?? null, ...(tool_calls?.length ? { tool_calls } : {}) },
          finish_reason: choice.finish_reason ?? 'stop',
          logprobs: null,
        },
      ],
      usage: fromOpenAiUsage(raw.usage),
    };
  }

  async *chatStream(req: ChatRequest, model: ModelInfo, opts: CallOptions): AsyncGenerator<ChatChunk> {
    const res = await this.send('/chat/completions', this.body(req, model, true), opts);
    let sawUsage = false;
    let finished = false;
    const fallback = { id: newAnswerId(), created: nowS() };
    let base = { ...fallback, object: 'chat.completion.chunk' as const, model: model.id };
    try {
      for await (const { data } of readSse(res.body)) {
        if (data === '[DONE]') break;
        const raw = JSON.parse(data) as Omit<ChatChunk, 'usage'> & { usage?: RawUsage | null; error?: { message?: string } };
        if (raw.error) throw new ProviderError('unavailable', raw.error.message ?? `${this.title} ended the stream with an error`);
        base = { ...base, id: raw.id ?? fallback.id, created: raw.created ?? fallback.created };
        const c = raw.choices?.[0];
        if (c) {
          finished ||= Boolean(c.finish_reason);
          // Some servers leave out the position of a tool call when there is only one.
          const delta = c.delta?.tool_calls ? { ...c.delta, tool_calls: c.delta.tool_calls.map((t, i) => ({ ...t, index: t.index ?? i })) } : (c.delta ?? {});
          yield { ...base, choices: [{ index: 0, delta, finish_reason: (c.finish_reason as FinishReason | null) || null, logprobs: null }] };
        }
        // Some servers repeat a running total in every chunk. Whoever reads this keeps the last one.
        if (isUsage(raw.usage)) {
          sawUsage = true;
          yield { ...base, choices: [], usage: fromOpenAiUsage(raw.usage) };
        }
      }
    } catch (e) {
      throw asProviderError(e, opts.signal);
    } finally {
      res.body.destroy();
    }
    if (!sawUsage) throw new ProviderError('unavailable', finished ? `${this.title} did not report how many tokens the stream used` : `The ${this.title} stream ended early`);
  }

  /** The names of the provider's models. Free, so a key can be tested before there is a model. */
  async listModels(opts: CallOptions): Promise<void> {
    await readJson(await this.send('/models', undefined, opts)).catch((e: unknown) => {
      throw asProviderError(e, opts.signal);
    });
  }
}

const newAnswerId = (): string => `chatcmpl-${newUlid()}`;
const nowS = (): number => Math.floor(Date.now() / 1000);

export class OpenAiAdapter extends OpenAiFormatAdapter {
  constructor(pool: Agent) {
    super('openai', 'OpenAI', baseUrl('OPENAI_BASE_URL', 'https://api.openai.com/v1', '/openai/v1'), pool);
  }
  protected body = toOpenAiBody;

  /**
   * The vector comes back as text in the form Postgres reads. Base64 instead of a JSON list, and
   * formatting it once, takes a quarter of the time, which counts when 50 requests arrive together.
   */
  async embed(text: string, opts: CallOptions): Promise<{ vector: string; tokens: number }> {
    const res = await this.send('/embeddings', { model: EMBEDDING_MODEL.id, input: text, encoding_format: 'base64' }, opts);
    const raw = (await readJson(res)) as { data: { embedding: string }[]; usage: { total_tokens: number } };
    const bytes = new Uint8Array(Buffer.from(raw.data[0]?.embedding ?? '', 'base64'));
    if (bytes.length !== EMBEDDING_MODEL.dims * 4) throw new ProviderError('unavailable', 'Unexpected embedding size');
    return { vector: vectorText(new Float32Array(bytes.buffer)), tokens: raw.usage.total_tokens };
  }
}

/** Seven decimals are as exact as the four bytes per number that Postgres stores. */
export const vectorText = (v: Float32Array): string => `[${Array.from(v, (x) => Math.round(x * 1e7) / 1e7).join(',')}]`;
