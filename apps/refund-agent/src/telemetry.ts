/**
 * Sends an app's own spans (a turn and its tool calls) to the gateway as OTLP/HTTP JSON. The
 * gateway redacts and stores them beside its own spans, so one chat turn opens as one tree.
 * Fire and forget: a trace that cannot be sent never changes an answer.
 */
import { newSpanId } from '@tomato/shared';
import { createLog, describeError, type Log } from '@tomato/shared/log';

export interface AgentSpan {
  spanId: string;
  parentSpanId: string | null;
  name: string;
  startMs: number;
  endMs: number;
  attributes: Record<string, string | number | boolean>;
  error?: string;
}

const attribute = (key: string, v: string | number | boolean) => ({
  key,
  value:
    typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: v } : { doubleValue: v },
});
const nanos = (ms: number): string => String(BigInt(Math.round(ms)) * 1_000_000n);

export function toOtlp(service: string, traceId: string, spans: AgentSpan[]): object {
  return {
    resourceSpans: [
      {
        resource: { attributes: [attribute('service.name', service)] },
        scopeSpans: [
          {
            scope: { name: service },
            spans: spans.map((s) => ({
              traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: 1,
              startTimeUnixNano: nanos(s.startMs),
              endTimeUnixNano: nanos(s.endMs),
              attributes: Object.entries(s.attributes).map(([k, v]) => attribute(k, v)),
              status: s.error ? { code: 2, message: s.error } : { code: 1 },
            })),
          },
        ],
      },
    ],
  };
}

export class TraceSender {
  private readonly pending = new Set<Promise<void>>();
  private readonly url: string;
  private readonly apiKey: string;
  private readonly service: string;
  private readonly log: Log;
  constructor(gatewayUrl: string, apiKey: string, service: string) {
    this.url = `${gatewayUrl}/v1/traces`;
    this.apiKey = apiKey;
    this.service = service;
    this.log = createLog(service);
  }

  send(traceId: string, spans: AgentSpan[]): void {
    const p = fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(toOtlp(this.service, traceId, spans)),
      signal: AbortSignal.timeout(5000),
    })
      .then(async (res) => {
        await res.body?.cancel();
        if (!res.ok) this.log('warn', 'spans not accepted by the gateway', { trace_id: traceId, status: res.status });
      })
      .catch((e: unknown) => this.log('warn', 'spans not sent', { trace_id: traceId, error: describeError(e) }))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  /** On shutdown, so that the last turn is not lost. */
  async flush(): Promise<void> {
    await Promise.all(this.pending);
  }
}

/** Runs one tool call and records it as a span, whether it succeeds or throws. */
export async function recordTool<T extends object>(
  spans: AgentSpan[],
  parentSpanId: string,
  name: string,
  args: unknown,
  run: () => Promise<T>,
): Promise<T> {
  const span: AgentSpan = {
    spanId: newSpanId(),
    parentSpanId,
    name,
    startMs: Date.now(),
    endMs: 0,
    attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': name, 'input.value': JSON.stringify(args) },
  };
  try {
    const result = await run();
    span.attributes['output.value'] = JSON.stringify(result);
    return result;
  } catch (e) {
    span.error = (e as Error).message;
    throw e;
  } finally {
    span.endMs = Date.now();
    spans.push(span);
  }
}
