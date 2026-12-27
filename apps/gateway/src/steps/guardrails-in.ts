import { ApiError, type ChatMessage, contentText, matchBlockedTopic, placeholderNote, RedactionSession } from '@tomato/shared';
import type { RequestContext } from '../context.ts';
import type { Services } from '../services.ts';

/** Checks blocked topics, then replaces personal data. After this step nothing holds the raw text but the caller's answer map. */
export function guardrailsIn(ctx: RequestContext, s: Services): void {
  const { req, team } = ctx;
  const span = ctx.tracer.start('guardrails.in');
  try {
    // Prompt variables often carry what a user typed, so they are checked too.
    const userText = [...req.messages.filter((m) => m.role === 'user').map((m) => contentText(m.content)), ...Object.values(req.variables ?? {}).map(String)];
    const redaction = new RedactionSession(s.config.detector(team));
    const topic = matchBlockedTopic(userText.join('\n'), team.blocked_topics);

    for (const m of req.messages) redaction.reserveLiterals(JSON.stringify([m.content, m.tool_calls]));
    ctx.req = {
      ...req,
      messages: req.messages.map((m) => redactMessage(m, redaction)),
      ...(req.tools ? { tools: redactDescriptions(req.tools, redaction) } : {}),
      ...(req.response_format ? { response_format: redactDescriptions(req.response_format, redaction) } : {}),
    };
    // Set last: a trace only stores messages when this exists, so raw text can never get there.
    ctx.redaction = redaction;
    // Redaction runs first, so that the trace of a refused request is clean as well.
    if (topic) throw new ApiError('blocked_topic', `This team does not allow requests about "${topic}".`, { extra: { topic } });
    if (redaction.size > 0) ctx.req = { ...ctx.req, messages: withNote(ctx.req.messages, placeholderNote(redaction.placeholders)) };
    span.end('ok', Object.fromEntries(Object.entries(redaction.counts).map(([k, n]) => [`tomato.redactions.${k}`, n])));
  } finally {
    span.end('error');
  }
}

/** After the instructions of the caller, which stay first and unchanged. */
function withNote(messages: ChatMessage[], note: string): ChatMessage[] {
  const first = messages.findIndex((m) => m.role !== 'system' && m.role !== 'developer');
  const at = first === -1 ? messages.length : first;
  return [...messages.slice(0, at), { role: 'system', content: note }, ...messages.slice(at)];
}

/** Only fields that are known here are passed on. An unknown one could carry anything. */
function redactMessage(m: ChatMessage, r: RedactionSession): ChatMessage {
  // Tool results and arguments are usually JSON and have to stay valid JSON.
  const clean = (t: string) => (m.role === 'tool' ? r.redactMaybeJson(t) : r.redact(t));
  const out: ChatMessage = { role: m.role, content: Array.isArray(m.content) ? m.content.map((p) => redactPart(p, clean)) : m.content && clean(m.content) };
  if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  if (typeof m.refusal === 'string') out.refusal = clean(m.refusal);
  if (m.name) out.name = r.redact(m.name);
  if (m.tool_calls) {
    out.tool_calls = m.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: r.redactMaybeJson(c.function.arguments) } }));
  }
  return out;
}

type Part = Exclude<ChatMessage['content'], string | null | undefined>[number];
function redactPart(p: Part, clean: (t: string) => string): Part {
  if (typeof p.text === 'string') return { ...p, text: clean(p.text) };
  // Encoded pictures are long and hold no readable text. Links can carry a phone number in the query.
  const url = (p.image_url as { url?: unknown } | undefined)?.url;
  if (typeof url === 'string' && !url.startsWith('data:')) return { ...p, image_url: { ...(p.image_url as object), url: clean(url) } };
  return p;
}

const FREE_TEXT = new Set(['description', 'enum', 'const', 'default', 'examples', 'example']);
/** Tool and schema definitions: free text and listed values are changed, never names or patterns. */
function redactDescriptions<T>(value: T, r: RedactionSession): T {
  if (Array.isArray(value)) return value.map((v) => redactDescriptions(v, r)) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, FREE_TEXT.has(k) ? redactStrings(v, r) : redactDescriptions(v, r)]),
  ) as T;
}

function redactStrings(value: unknown, r: RedactionSession): unknown {
  if (typeof value === 'string') return r.redact(value);
  // `properties: { description: { type: ... } }` is a schema again, not free text.
  return Array.isArray(value) ? value.map((v) => redactStrings(v, r)) : redactDescriptions(value, r);
}
