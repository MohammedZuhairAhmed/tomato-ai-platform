import {
  type ChatChunk, type ChatRequest, type ChatResult, EMBEDDING_MODEL, type FinishReason, makeUsage, type ModelInfo, type Usage,
} from '@tomato/shared';
import type { Agent } from 'undici';
import { asProviderError, baseUrl, post, type ProviderResponse, readSse } from './http.ts';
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
}
/** OpenAI's prompt_tokens already includes the cached part. */
export const fromOpenAiUsage = (u: RawUsage): Usage =>
  makeUsage(u.prompt_tokens, u.completion_tokens, u.prompt_tokens_details?.cached_tokens ?? 0);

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

export function classifyOpenAi(status: number, text: string): { kind: FaultKind; message: string; code?: string } {
  let err: { message?: string; type?: string; code?: string | null } = {};
  try {
    err = (JSON.parse(text) as { error?: typeof err }).error ?? {};
  } catch {
    // A proxy's HTML error page, for example.
  }
  const code = `${err.type ?? ''} ${err.code ?? ''}`.trim();
  const message = err.message ?? `OpenAI answered ${status}`;
  const kind = ((): FaultKind => {
    if (status === 402 || CREDIT_CODES.test(code)) return 'no_credit';
    if (status === 401 || status === 403) return 'bad_key';
    if (status === 429) return 'rate_limited';
    if (err.code === 'model_not_found' || status === 404) return 'model_missing';
    if (status === 408 || status === 409 || status >= 500) return 'unavailable';
    return 'caller';
  })();
  // OpenAI repeats part of the key in this message, so it is not passed on to logs and traces.
  return { kind, message: kind === 'bad_key' ? `OpenAI rejected the key (${status})` : message, code };
}

export class OpenAiAdapter implements ProviderAdapter {
  readonly name = 'openai';
  private readonly baseUrl = baseUrl('OPENAI_BASE_URL', 'https://api.openai.com/v1', '/openai/v1');
  private readonly pool: Agent;
  constructor(pool: Agent) {
    this.pool = pool;
  }

  private send(path: string, body: unknown, opts: CallOptions): Promise<ProviderResponse> {
    const headers = { authorization: `Bearer ${opts.apiKey}`, ...(opts.clientRequestId ? { 'x-client-request-id': opts.clientRequestId } : {}) };
    return post(this.pool, `${this.baseUrl}${path}`, headers, body, opts, classifyOpenAi);
  }

  async chat(req: ChatRequest, model: ModelInfo, opts: CallOptions): Promise<ChatResult> {
    const res = await this.send('/chat/completions', toOpenAiBody(req, model, false), opts);
    const raw = (await res.body.json().catch((e: unknown) => {
      throw asProviderError(e, opts.signal);
    })) as ChatResult & { usage?: RawUsage };
    const choice = raw.choices?.[0];
    if (!choice?.message || !raw.usage) throw new ProviderError('unavailable', 'OpenAI returned an incomplete answer');
    const { content, refusal, tool_calls } = choice.message;
    return {
      id: raw.id,
      object: 'chat.completion',
      created: raw.created,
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
    const res = await this.send('/chat/completions', toOpenAiBody(req, model, true), opts);
    let sawUsage = false;
    try {
      for await (const { data } of readSse(res.body)) {
        if (data === '[DONE]') break;
        const raw = JSON.parse(data) as Omit<ChatChunk, 'usage'> & { usage?: RawUsage | null; error?: { message?: string } };
        if (raw.error) throw new ProviderError('unavailable', raw.error.message ?? 'OpenAI ended the stream with an error');
        const base = { id: raw.id, object: 'chat.completion.chunk' as const, created: raw.created, model: model.id };
        const c = raw.choices?.[0];
        if (c) {
          yield {
            ...base,
            choices: [{ index: 0, delta: c.delta ?? {}, finish_reason: (c.finish_reason as FinishReason | null) ?? null, logprobs: null }],
          };
        }
        if (raw.usage) {
          sawUsage = true;
          yield { ...base, choices: [], usage: fromOpenAiUsage(raw.usage) };
        }
      }
    } catch (e) {
      throw asProviderError(e, opts.signal);
    } finally {
      res.body.destroy();
    }
    if (!sawUsage) throw new ProviderError('unavailable', 'The OpenAI stream ended early');
  }

  /**
   * The vector comes back as text in the form Postgres reads. Base64 instead of a JSON list, and
   * formatting it once, takes a quarter of the time, which counts when 50 requests arrive together.
   */
  async embed(text: string, opts: CallOptions): Promise<{ vector: string; tokens: number }> {
    const res = await this.send('/embeddings', { model: EMBEDDING_MODEL.id, input: text, encoding_format: 'base64' }, opts);
    const raw = (await res.body.json()) as { data: { embedding: string }[]; usage: { total_tokens: number } };
    const bytes = new Uint8Array(Buffer.from(raw.data[0]?.embedding ?? '', 'base64'));
    if (bytes.length !== EMBEDDING_MODEL.dims * 4) throw new ProviderError('unavailable', 'Unexpected embedding size');
    return { vector: vectorText(new Float32Array(bytes.buffer)), tokens: raw.usage.total_tokens };
  }
}

/** Seven decimals are as exact as the four bytes per number that Postgres stores. */
export const vectorText = (v: Float32Array): string => `[${Array.from(v, (x) => Math.round(x * 1e7) / 1e7).join(',')}]`;
