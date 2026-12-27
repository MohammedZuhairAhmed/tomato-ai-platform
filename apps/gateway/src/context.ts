import {
  type ChatRequest, type ErrorCode, type KeyConfig, type ModelInfo, newSpanId, newUlid, incomingTrace, type RedactionSession, type Span,
  type TeamConfig, type Usage,
} from '@tomato/shared';
import type { CacheSkip } from './cache/keys.ts';
import { type Logger, log } from './logger.ts';

type Attributes = Span['attributes'];

/** An unfinished span. `end` may be called once; later calls are ignored. */
export interface OpenSpan {
  readonly id: string;
  end(status?: 'ok' | 'error', attributes?: Attributes): void;
}

/** Collects the spans of one request. Plain objects in memory, sent as one event at the end. */
export class Tracer {
  readonly spans: Omit<Span, 'team_id' | 'trace_id' | 'service'>[] = [];
  constructor(
    private readonly rootId: string,
    /** Added to performance.now(), this gives the time of day with microseconds. */
    private readonly clockOffset = Date.now() - performance.now(),
  ) {}

  start(name: string, attributes: Attributes = {}): OpenSpan {
    const id = newSpanId();
    const start = performance.now();
    let open = true;
    return {
      id,
      end: (status = 'ok', more = {}) => {
        if (!open) return;
        open = false;
        this.spans.push({
          span_id: id, parent_span_id: this.rootId, name, start_ms: this.clockOffset + start, duration_ms: performance.now() - start, status, attributes: { ...attributes, ...more },
        });
      },
    };
  }
}

/** One call to a provider. Calls that used tokens are billed, whether or not they succeeded. */
export interface Attempt {
  provider: string;
  model: string;
  usage: Usage | null;
  /** Counted by us from the text, because the provider never got to report it. */
  estimated: boolean;
  /** Started and neither finished nor failed. If the caller hangs up now, it is billed on an estimate. */
  open: boolean;
  /** Of a call that worked: to the first content of a stream, or to the whole answer. */
  ms?: number;
  /** The provider's own id for this call. Their support asks for it. */
  providerRequestId?: string;
}

export interface Candidate {
  model: ModelInfo;
}

/** Everything known about one request. Each step reads what earlier steps set. */
export interface RequestContext {
  /** Made here for every request and used to dedupe billing. The trace id can come from the caller. */
  readonly requestId: string;
  readonly traceId: string;
  readonly parentSpanId: string | null;
  readonly rootSpanId: string;
  readonly tracer: Tracer;
  /** Every line written with it carries the trace id. */
  readonly log: Logger;
  readonly startedAt: number;
  readonly startMs: number;
  /** Aborted when the caller hangs up or the overall deadline passes. */
  readonly abort: AbortController;
  userTag: string;
  /** Provider named in X-Tomato-Chaos, if any. */
  chaos: string | null;

  /** The caller. Rate limits, cache settings, redaction and the trace belong to it. */
  team: TeamConfig;
  /** Set when the caller names another team that pays. Only the eval runner may do that. */
  billTo: TeamConfig | null;
  /** Whose budget is checked and charged, and whose list of allowed providers counts. The caller, unless `billTo` is set. */
  readonly payer: TeamConfig;
  key: KeyConfig;
  req: ChatRequest;
  stream: boolean;
  redaction: RedactionSession;
  prompt: { id: string; version: number; redirected: boolean } | null;

  /** `<route>/<policy>` or `<model>/<policy>`. */
  route: string;
  /** `<id>@<revision>` of a custom policy, or empty. Part of the cache key, so an edited policy starts without old answers. */
  policyRef: string;
  /** The custom policy behind this request, for the comparison of an A/B test. */
  policy: { id: string; version: number; arm: string } | null;
  requestedModel: string;
  candidates: Candidate[];
  attempts: Attempt[];
  /** Number of provider calls that were started, including chaos ones. */
  tries: number;
  served: ModelInfo | null;
  fallback: boolean;

  cache: 'hit' | 'miss' | 'bypass';
  cacheLayer: '' | 'exact' | 'semantic';
  /** Why the cache was not used at all. Null when it was asked. */
  cacheSkip: CacheSkip | null;

  /** Time spent waiting for providers and for the embedding call. */
  externalMs: number;
  ttfbMs: number;
  status: number;
  errorCode: ErrorCode | '';
  /** Our own words for the caller. For the log line. */
  errorMessage: string;
  /** The answer before real values are put back. This is the only form that is ever stored. */
  redactedOutput: string | null;
  /** The spend of this request is in the shared counters. */
  settled: boolean;
  outputValid: boolean | null;
  repaired: boolean;
}

export function createContext(h: { traceparent?: string | undefined; requestId?: string | undefined; user?: string | undefined }): RequestContext {
  const { traceId, parentSpanId } = incomingTrace(h);
  const rootSpanId = newSpanId();
  const requestId = newUlid();
  return {
    requestId,
    traceId,
    parentSpanId,
    rootSpanId,
    tracer: new Tracer(rootSpanId),
    log: log.child({ trace_id: traceId }) as Logger,
    startedAt: performance.now(),
    startMs: Date.now(),
    abort: new AbortController(),
    userTag: (h.user ?? '').slice(0, 100),
    chaos: null,
    // Set by the first steps, before anything reads them.
    team: undefined as unknown as TeamConfig,
    billTo: null,
    get payer() {
      return this.billTo ?? this.team;
    },
    key: undefined as unknown as KeyConfig,
    req: undefined as unknown as ChatRequest,
    redaction: undefined as unknown as RedactionSession,
    stream: false,
    prompt: null,
    route: '',
    policyRef: '',
    policy: null,
    requestedModel: '',
    candidates: [],
    attempts: [],
    tries: 0,
    served: null,
    fallback: false,
    cache: 'bypass',
    cacheLayer: '',
    cacheSkip: null,
    externalMs: 0,
    ttfbMs: 0,
    status: 0,
    errorCode: '',
    errorMessage: '',
    redactedOutput: null,
    settled: false,
    outputValid: null,
    repaired: false,
  };
}
