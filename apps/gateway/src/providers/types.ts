import type { ChatChunk, ChatRequest, ChatResult, ModelInfo, ProviderName, Usage } from '@tomato/shared';

/** What went wrong with one provider call, decided by cause rather than by status class. */
export type FaultKind =
  | 'caller' // the request itself is invalid: goes back to the caller
  | 'rate_limited' // 429 for the whole provider account
  | 'no_credit' // the platform's account is out of money or over its cap
  | 'bad_key' // the provider rejected the platform's key
  | 'model_missing' // the provider does not know this model any more
  | 'unavailable' // 5xx, overloaded, connection errors, broken answers
  | 'timeout'
  | 'aborted'; // the caller went away

export class ProviderError extends Error {
  constructor(
    readonly kind: FaultKind,
    message: string,
    readonly detail: { status?: number; retryAfterMs?: number; usage?: Usage; code?: string } = {},
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface CallOptions {
  signal: AbortSignal;
  /** The platform's key for this provider, chosen by providers/credentials.ts. */
  apiKey: string;
  /** Our id for this call. OpenAI logs it, so a call that timed out can still be found there. */
  clientRequestId?: string;
  /** Told the provider's own id for the call, also when the call fails. */
  onRequestId?: (id: string) => void;
}

/** One adapter per provider. Both directions use the OpenAI Chat Completions format. */
export interface ProviderAdapter {
  readonly name: ProviderName;
  chat(req: ChatRequest, model: ModelInfo, opts: CallOptions): Promise<ChatResult>;
  /** The last chunk always carries `usage` and has no choices. */
  chatStream(req: ChatRequest, model: ModelInfo, opts: CallOptions): AsyncIterable<ChatChunk>;
}
