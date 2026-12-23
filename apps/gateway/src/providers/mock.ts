import { type ChatChunk, type ChatRequest, type ChatResult, contentText, envNum, makeUsage, type ModelInfo } from '@tomato/shared';
import { type CallOptions, type ProviderAdapter, ProviderError } from './types.ts';

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

/**
 * In-process provider for load tests: no network, so the time it adds is known exactly. Reached only
 * by asking for the model `mock-small` with MOCK_PROVIDER_ENABLED=true; never part of a policy.
 */
export class MockAdapter implements ProviderAdapter {
  readonly name = 'mock';
  readonly ttfbMs = envNum('MOCK_TTFB_MS', 200);
  readonly chunkMs = envNum('MOCK_CHUNK_MS', 20);
  readonly chunks = envNum('MOCK_CHUNKS', 50);
  readonly failureRate = envNum('MOCK_FAILURE_RATE', 0);

  private words(req: ChatRequest): string[] {
    const last = contentText(req.messages.at(-1)?.content).slice(0, 80);
    return [`Mock answer to: ${last}`, ...Array.from({ length: this.chunks - 1 }, (_, i) => ` word${i + 1}`)];
  }
  private usage = (req: ChatRequest) =>
    makeUsage(Math.ceil(JSON.stringify(req.messages).length / 4), this.chunks);

  private async start({ signal }: CallOptions): Promise<void> {
    await sleep(this.ttfbMs, signal);
    if (Math.random() < this.failureRate) throw new ProviderError('unavailable', 'Mock failure', { status: 503 });
  }

  async chat(req: ChatRequest, model: ModelInfo, opts: CallOptions): Promise<ChatResult> {
    await this.start(opts);
    return {
      id: `chatcmpl-mock-${Date.now()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: model.id,
      choices: [{ index: 0, message: { role: 'assistant', content: this.words(req).join('') }, finish_reason: 'stop', logprobs: null }],
      usage: this.usage(req),
    };
  }

  async *chatStream(req: ChatRequest, model: ModelInfo, opts: CallOptions): AsyncGenerator<ChatChunk> {
    await this.start(opts);
    const base = { id: `chatcmpl-mock-${Date.now()}`, object: 'chat.completion.chunk' as const, created: Math.floor(Date.now() / 1000), model: model.id };
    let role: { role: 'assistant' } | object = { role: 'assistant' };
    for (const content of this.words(req)) {
      yield { ...base, choices: [{ index: 0, delta: { ...role, content }, finish_reason: null }] };
      role = {};
      if (this.chunkMs) await sleep(this.chunkMs, opts.signal);
    }
    yield { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
    yield { ...base, choices: [], usage: this.usage(req) };
  }
}
