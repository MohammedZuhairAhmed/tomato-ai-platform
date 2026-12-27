/**
 * The only place that knows this app talks to the Tomato gateway instead of a plain OpenAI server:
 * a `fetch` that adds the prompt reference and the trace header, and reads the x-tomato-* headers.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { newTraceId, newSpanId } from '@tomato/shared';

/** What the gateway told us about the last call of a turn. Shown under each answer. */
export interface ServedBy {
  provider: string | null;
  promptVersion: number | null;
  fallback: boolean;
  traceId: string;
}

export class GatewayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterS: number | null;
  constructor(status: number, code: string, message: string, retryAfterS: number | null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterS = retryAfterS;
  }
}

/** One per turn. All model calls of a turn share the trace and, after the first call, the version. */
export class GatewaySession {
  readonly traceId = newTraceId();
  readonly rootSpanId = newSpanId();
  readonly servedBy: ServedBy;
  /** The AI SDK wraps errors several times, so the original is kept here for the caller. */
  error: GatewayError | null = null;
  private readonly promptName: string;
  private readonly variables: Record<string, string>;
  private readonly conversationId: string;

  /** The conversation id keeps a customer on one side of an A/B test for the whole chat. */
  constructor(promptName: string, variables: Record<string, string>, pinnedVersion: number | null, conversationId = '') {
    this.conversationId = conversationId;
    this.promptName = promptName;
    this.variables = variables;
    this.servedBy = { provider: null, promptVersion: pinnedVersion, fallback: false, traceId: this.traceId };
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const version = this.servedBy.promptVersion;
    body.prompt_id = version === null ? this.promptName : `${this.promptName}@${version}`;
    body.variables = this.variables;
    const headers = new Headers(init?.headers);
    headers.set('traceparent', `00-${this.traceId}-${this.rootSpanId}-01`);
    if (this.conversationId) headers.set('x-tomato-user', this.conversationId);
    headers.delete('content-length');
    let res: Response;
    try {
      res = await fetch(input, { ...init, headers, body: JSON.stringify(body) });
      // Refused before any model was asked, so asking again costs nothing twice.
      for (let i = 0; i < BUSY_TRIES && (await isBusy(res)); i++) {
        await sleep(BUSY_WAIT_MS, undefined, { signal: init?.signal ?? undefined });
        res = await fetch(input, { ...init, headers, body: JSON.stringify(body) });
      }
    } catch (e) {
      if (!init?.signal?.aborted) this.error = new GatewayError(503, 'gateway_unreachable', (e as Error).message, null);
      throw e;
    }
    if (!res.ok) {
      this.error = await readError(res.clone());
      return res;
    }
    this.servedBy.provider = res.headers.get('x-tomato-provider');
    this.servedBy.traceId = res.headers.get('x-tomato-trace-id') ?? this.traceId;
    this.servedBy.fallback ||= res.headers.get('x-tomato-fallback') === 'true';
    const served = /(\d+)$/.exec(res.headers.get('x-tomato-prompt-version') ?? '');
    if (served) this.servedBy.promptVersion = Number(served[1]);
    return res;
  };
}

const BUSY_TRIES = 3;
const BUSY_WAIT_MS = 1000;
/** "Try again in a moment": this gateway has too much to do right now, or is just starting. */
const isBusy = async (res: Response): Promise<boolean> => res.status === 503 && (await readError(res.clone())).code === 'overloaded';

async function readError(res: Response): Promise<GatewayError> {
  const retryAfter = Number(res.headers.get('retry-after'));
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
  return new GatewayError(res.status, body.error?.code ?? 'unknown', body.error?.message ?? `HTTP ${res.status}`, retryAfter > 0 ? retryAfter : null);
}

/** What a customer may see. Gateway messages can name budgets and teams, so they are not shown. */
export function customerMessage(e: GatewayError): string {
  const wait = e.retryAfterS ? ` Please try again in ${formatWait(e.retryAfterS)}.` : ' Please try again in a moment.';
  if (e.code === 'budget_exceeded') return `The assistant has used up its budget for now.${wait}`;
  if (e.status === 429) return `The assistant is getting too many requests.${wait}`;
  if (e.code === 'blocked_topic') return 'I cannot talk about that topic. I can help with refunds for your order.';
  if (e.status >= 500) return `The AI service is not available right now.${wait}`;
  return 'The assistant could not answer that. Please try again.';
}

const formatWait = (s: number): string => (s < 90 ? `${s} seconds` : s < 5400 ? `${Math.ceil(s / 60)} minutes` : `${Math.ceil(s / 3600)} hours`);
