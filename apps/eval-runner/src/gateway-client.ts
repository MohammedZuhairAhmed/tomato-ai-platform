/** Calls the gateway like any other team would, and waits when it says to wait. */
import { setTimeout as sleep } from 'node:timers/promises';
import { BUILT_IN, type Catalogue, type ChatMessage, type ChatResult, newSpanId } from '@tomato/shared';

export interface GatewayRequest {
  model: string;
  messages: ChatMessage[];
  tools?: object[];
  prompt_id?: string;
  variables?: Record<string, string>;
  response_format?: object;
}
export interface GatewayAnswer {
  result: ChatResult;
  latencyMs: number;
}

/** Something is wrong with this one call. The case is recorded as an error and the run goes on. */
export class CallError extends Error {}
/** Every further call would fail the same way (bad key, budget used up), so the whole run stops. */
export class RunError extends Error {}

const MAX_RATE_LIMIT_WAITS = 10;
const MAX_WAIT_S = 65;
const CALL_TIMEOUT_MS = 60_000;

export class GatewayClient {
  /** Refreshed at the start of a run, so that models from the admin app are known. */
  catalogue: Catalogue = BUILT_IN;
  /** The team that pays for the run, and its list of providers. Null in tests: then the caller pays. */
  payer: { id: string; name: string; allowed: string[] | null } | null = null;
  private readonly url: string;
  private readonly apiKey: string;
  private readonly backoffMs: number;
  constructor(gatewayUrl: string, apiKey: string, backoffMs = 1000) {
    this.url = `${gatewayUrl}/v1/chat/completions`;
    this.apiKey = apiKey;
    this.backoffMs = backoffMs;
  }

  async chat(request: GatewayRequest, trace: { traceId: string; parentSpanId: string }, signal: AbortSignal): Promise<GatewayAnswer> {
    let waits = 0;
    let failures = 0;
    for (;;) {
      signal.throwIfAborted();
      const outcome = await this.attempt(request, trace, signal);
      if ('result' in outcome) return outcome;
      if (outcome.waitS !== null) {
        if (++waits > MAX_RATE_LIMIT_WAITS) throw new CallError(`still rate limited after ${MAX_RATE_LIMIT_WAITS} waits`);
        // A little extra, different for each caller, so that all waiting cases do not return together.
        await sleep(outcome.waitS * 1000 + Math.random() * 500, undefined, { signal });
      } else {
        // The gateway has already retried and fallen back. Two more tries cover a short outage.
        if (++failures > 2) throw new CallError(outcome.error);
        await sleep(this.backoffMs * 2 ** (failures - 1), undefined, { signal });
      }
    }
  }

  private async attempt(
    request: GatewayRequest,
    trace: { traceId: string; parentSpanId: string },
    signal: AbortSignal,
  ): Promise<GatewayAnswer | { error: string; waitS: number | null }> {
    const start = performance.now();
    let res: Response;
    let body: unknown;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          ...(this.payer && { 'x-tomato-bill-team': this.payer.id }),
          traceparent: `00-${trace.traceId}-${trace.parentSpanId}-01`,
        },
        body: JSON.stringify(request),
        signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
      });
      body = await res.json();
    } catch (e) {
      signal.throwIfAborted();
      return { error: `no answer from the gateway: ${(e as Error).message}`, waitS: null };
    }
    const latencyMs = performance.now() - start;
    if (!res.ok) return this.explain(res, body);

    const result = body as ChatResult;
    // A fallback answer comes from another model. Scoring it would blame or praise the wrong one.
    const otherModel = this.catalogue.find(result.model) !== undefined && result.model !== request.model;
    if (res.headers.get('x-tomato-fallback') === 'true' || otherModel) {
      return { error: `answered by ${result.model} instead of ${request.model} (fallback)`, waitS: null };
    }
    return { result, latencyMs };
  }

  private explain(res: Response, body: unknown): { error: string; waitS: number | null } {
    const error = (body as { error?: { code?: string; message?: string } }).error;
    const text = `HTTP ${res.status} ${error?.code ?? ''}: ${error?.message ?? ''}`;
    // The gateway says "this team". Whoever reads the run has to know which one.
    if (error?.code === 'budget_exceeded' && this.payer) throw new RunError(`The team "${this.payer.name}" pays for this run. ${error.message}`);
    if (error?.code === 'budget_exceeded' || res.status === 401 || res.status === 403) throw new RunError(text);
    if (res.status === 429) return { error: text, waitS: Math.min(MAX_WAIT_S, Number(res.headers.get('retry-after')) || 1) };
    if (res.status < 500) throw new CallError(text);
    return { error: text, waitS: null };
  }
}

export const newTraceParent = (traceId: string) => ({ traceId, parentSpanId: newSpanId() });
