import { type ChatRequest, envBool, envStr, type ModelInfo } from '@tomato/shared';
import { publicLookup } from '@tomato/shared/address';
import type { LookupFunction } from 'node:net';
import { Agent, request } from 'undici';
import { type CallOptions, type FaultKind, type ProviderAdapter, ProviderError } from './types.ts';

/** The real provider, unless USE_STANDIN=true sends everything to the local stand-in. */
export const baseUrl = (envName: string, official: string, standinPath: string): string =>
  envBool('USE_STANDIN') ? `${envStr('STANDIN_URL', 'http://127.0.0.1:9100')}${standinPath}` : envStr(envName, official);

/** One keep-alive pool per provider, so a request never pays for a TLS handshake. `publicOnly` refuses private addresses at every new connection. */
export function createPool(connections: number, publicOnly = false): Agent {
  return new Agent({
    connections, keepAliveTimeout: 60_000, keepAliveMaxTimeout: 300_000, headersTimeout: 0, bodyTimeout: 0,
    connect: { timeout: 5000, ...(publicOnly ? { lookup: publicLookup as LookupFunction } : {}) },
  });
}

/** What a provider can make the gateway keep in memory: an error, a full answer, one line of a stream. */
const MAX_ERROR_BYTES = 20_000;
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;
const MAX_LINE_CHARS = 4 * 1024 * 1024;

/** Stops reading, and closes the connection, at the limit. */
async function readUpTo(body: AsyncIterable<Uint8Array>, max: number): Promise<{ text: string; cut: boolean }> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of body) {
    parts.push(part);
    size += part.length;
    if (size > max) return { text: Buffer.concat(parts).subarray(0, max).toString('utf8'), cut: true };
  }
  return { text: Buffer.concat(parts).toString('utf8'), cut: false };
}

/** The body of a full answer. */
export async function readJson(res: ProviderResponse): Promise<unknown> {
  const { text, cut } = await readUpTo(res.body, MAX_ANSWER_BYTES);
  if (cut) throw new ProviderError('unavailable', `The answer is larger than ${MAX_ANSWER_BYTES / 1024 / 1024} MB`);
  return JSON.parse(text);
}

export interface ProviderResponse {
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array> & { text(): Promise<string>; json(): Promise<unknown>; destroy(e?: Error): unknown };
}

/** POSTs JSON, or GETs when there is no body. Anything but a 2xx, and any connection problem, becomes a classified ProviderError. Redirects are not followed. */
export async function post(
  dispatcher: Agent,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  { signal, onRequestId }: CallOptions,
  classify: (status: number, body: string, headers: ProviderResponse['headers']) => { kind: FaultKind; message: string; code?: string },
): Promise<ProviderResponse> {
  const res = await request(url, {
    method: body === undefined ? 'GET' : 'POST',
    dispatcher,
    signal,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch((e: unknown) => {
    throw asProviderError(e, signal);
  });
  // OpenAI and Anthropic use different names for it.
  const id = res.headers['x-request-id'] ?? res.headers['request-id'];
  if (typeof id === 'string') onRequestId?.(id.slice(0, 128));
  if (res.statusCode >= 200 && res.statusCode < 300) return res as unknown as ProviderResponse;
  const { text } = await readUpTo(res.body, MAX_ERROR_BYTES).catch(() => ({ text: '' }));
  const { kind, message, code } = classify(res.statusCode, text, res.headers);
  const retryAfterMs = parseRetryAfter(res.headers);
  throw new ProviderError(kind, message, {
    status: res.statusCode,
    ...(code ? { code } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}

/** `retry-after-ms`, or `retry-after` in seconds or as a date. */
export function parseRetryAfter(headers: ProviderResponse['headers']): number | undefined {
  const ms = Number(headers['retry-after-ms']);
  if (Number.isFinite(ms) && ms > 0) return ms;
  const raw = headers['retry-after'];
  if (typeof raw !== 'string') return undefined;
  const s = Number(raw);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** The abort reason tells a timeout from a caller who hung up (see steps/execute.ts). */
export function asProviderError(e: unknown, signal: AbortSignal): ProviderError {
  if (e instanceof ProviderError) return e;
  if (signal.aborted) {
    return signal.reason instanceof ProviderError ? signal.reason : new ProviderError('aborted', 'The caller closed the connection');
  }
  return new ProviderError('unavailable', `Connection to the provider failed: ${(e as Error).message}`);
}

const SHORTEST_PART = 8;

/** Some providers repeat the key, or part of it, in an error. Every run of 8 or more of its characters is taken out. */
export function withoutKey(text: string, key: string): string {
  if (key.length < SHORTEST_PART) return key ? text.replaceAll(key, '[key]') : text;
  let out = '';
  for (let i = 0; i < text.length; ) {
    let n = 0;
    if (key.includes(text.slice(i, i + SHORTEST_PART)) && i + SHORTEST_PART <= text.length) {
      n = SHORTEST_PART;
      while (i + n < text.length && key.includes(text.slice(i, i + n + 1))) n++;
    }
    out += n ? '[key]' : text[i];
    i += n || 1;
  }
  return out;
}

/** The same error without the key. A new one, because the stack of the old one repeats its message. */
function clean(e: unknown, key: string): unknown {
  if (!(e instanceof Error)) return e;
  const message = withoutKey(e.message, key);
  if (message === e.message) return e;
  if (e instanceof ProviderError) return new ProviderError(e.kind, message, { ...e.detail, ...(e.detail.code ? { code: withoutKey(e.detail.code, key) } : {}) });
  return new Error(message);
}

/** Wraps an adapter, so that no error that leaves it can hold the key it was called with. */
export function keepKeysOut<A extends ProviderAdapter>(a: A): A {
  const { embed, listModels } = a as { embed?: (text: string, opts: CallOptions) => Promise<unknown>; listModels?: (opts: CallOptions) => Promise<unknown> };
  const safely = <T>(call: Promise<T>, opts: CallOptions): Promise<T> =>
    call.catch((e: unknown) => {
      throw clean(e, opts.apiKey);
    });
  return Object.assign(Object.create(a) as A, {
    chat: (req: ChatRequest, model: ModelInfo, opts: CallOptions) => safely(a.chat(req, model, opts), opts),
    async *chatStream(req: ChatRequest, model: ModelInfo, opts: CallOptions) {
      try {
        yield* a.chatStream(req, model, opts);
      } catch (e) {
        throw clean(e, opts.apiKey);
      }
    },
    ...(embed ? { embed: (text: string, opts: CallOptions) => safely(embed.call(a, text, opts), opts) } : {}),
    ...(listModels ? { listModels: (opts: CallOptions) => safely(listModels.call(a, opts), opts) } : {}),
  });
}

export interface SseEvent {
  event: string;
  data: string;
}

/** Server-sent events from a byte stream. Handles CRLF, split UTF-8 characters and split lines. */
export async function* readSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let data: string[] = [];
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf('\n');
    let from = 0;
    while (nl !== -1) {
      const line = buffer.slice(from, buffer[nl - 1] === '\r' ? nl - 1 : nl);
      from = nl + 1;
      nl = buffer.indexOf('\n', from);
      if (line === '') {
        if (data.length) yield { event, data: data.join('\n') };
        event = '';
        data = [];
      } else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
      else if (line.startsWith('event:')) event = line.slice(6).trim();
    }
    buffer = buffer.slice(from);
    if (buffer.length > MAX_LINE_CHARS) throw new ProviderError('unavailable', 'The provider sent a line that is too long');
  }
  if (data.length) yield { event, data: data.join('\n') };
}
