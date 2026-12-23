import { ApiError, type PiiDetector, scrub, type Span, type TeamConfig } from '@tomato/shared';
import { z } from 'zod';
import { settings } from './settings.ts';

/** The part of OTLP/HTTP JSON that an app needs to send its own spans next to the gateway's. */
const attribute = z.object({
  key: z.string(),
  value: z.object({ stringValue: z.string(), intValue: z.union([z.string(), z.number()]), doubleValue: z.number(), boolValue: z.boolean() }).partial(),
});
const nano = z.union([z.string(), z.number()]);
const body = z.object({
  resourceSpans: z.array(
    z.object({
      resource: z.object({ attributes: z.array(attribute).default([]) }).optional(),
      scopeSpans: z.array(
        z.object({
          spans: z.array(
            z.object({
              traceId: z.string().regex(/^[0-9a-f]{32}$/i),
              spanId: z.string().regex(/^[0-9a-f]{16}$/i),
              parentSpanId: z.string().optional(),
              name: z.string().max(200),
              startTimeUnixNano: nano,
              endTimeUnixNano: nano,
              attributes: z.array(attribute).max(64).default([]),
              status: z.object({ code: z.number().optional() }).optional(),
            }),
          ),
        }),
      ),
    }),
  ),
});
type Attribute = z.infer<typeof attribute>;

const MAX_SPANS = 500;
const plainValue = (a: Attribute): string | number | boolean | null => {
  const v = a.value;
  return v.stringValue ?? v.boolValue ?? v.doubleValue ?? (v.intValue === undefined ? null : Number(v.intValue));
};

/** Agent spans carry tool inputs and results, so they are cleaned with the team's own detectors. */
export function spansFromOtlp(input: unknown, team: TeamConfig, detector: PiiDetector): Span[] {
  const parsed = body.safeParse(input);
  if (!parsed.success) throw new ApiError('invalid_request', `Not a valid OTLP trace: ${parsed.error.issues[0]?.message}`);
  const clean = (t: string) => scrub(t, detector);
  const cut = (t: string) => (t.length > settings.payloadPartBytes ? `${t.slice(0, settings.payloadPartBytes)}… [truncated]` : t);
  const spans: Span[] = [];
  for (const rs of parsed.data.resourceSpans) {
    const service = String(rs.resource?.attributes.map((a) => (a.key === 'service.name' ? plainValue(a) : null)).find(Boolean) ?? 'unknown').slice(0, 100);
    for (const sp of rs.scopeSpans.flatMap((x) => x.spans)) {
      const start = Number(sp.startTimeUnixNano) / 1e6;
      const attrs = Object.fromEntries(sp.attributes.map((a) => [a.key, plainValue(a)]));
      const text = (key: string) => (typeof attrs[key] === 'string' ? clean(attrs[key]) : null);
      const inText = text('input.value');
      const outText = text('output.value');
      const { 'input.value': _i, 'output.value': _o, ...rest } = attrs;
      spans.push({
        trace_id: sp.traceId.toLowerCase(), span_id: sp.spanId.toLowerCase(), parent_span_id: sp.parentSpanId?.toLowerCase() || null,
        name: clean(sp.name), service, team_id: team.id, start_ms: start, duration_ms: Math.max(0, Number(sp.endTimeUnixNano) / 1e6 - start),
        status: sp.status?.code === 2 ? 'error' : 'ok',
        attributes: Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, typeof v === 'string' ? clean(v).slice(0, 2000) : v])),
        payload: team.payload_logging && (inText !== null || outText !== null)
          ? { input: inText && cut(inText), output: outText && cut(outText), truncated: Math.max(inText?.length ?? 0, outText?.length ?? 0) > settings.payloadPartBytes }
          : null,
      });
    }
  }
  if (spans.length > MAX_SPANS) throw new ApiError('invalid_request', `At most ${MAX_SPANS} spans per request`);
  return spans;
}

