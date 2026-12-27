import type { TraceSpan } from '@tomato/analytics';

export type Turn =
  | { kind: 'text'; role: string; text: string }
  | { kind: 'call'; tool: string; args: string }
  | { kind: 'result'; tool: string; text: string };

export interface Conversation {
  span_id: string;
  model: string;
  turns: Turn[];
  /** Why there is no answer. Empty when there is one. */
  error: string;
}

interface Message {
  role: string;
  content?: string | null;
  tool_calls?: { name: string; arguments: string }[];
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
/** An answer with tool calls is stored as an object, any other answer as its text. That text can be JSON too. */
const answerOf = (output: string): Message | null => {
  if (!output) return null;
  const v = parse(output) as Message | null;
  return Array.isArray(v?.tool_calls) ? { ...v, role: 'assistant' } : { role: 'assistant', content: output };
};
const same = (a: Message, b: Message): boolean => JSON.stringify([a.role, a.content || '', a.tool_calls]) === JSON.stringify([b.role, b.content || '', b.tool_calls]);

function turnsOf(messages: Message[]): Turn[] {
  // Results come in the order of the calls. The stored calls have no id to match them by.
  let waiting: string[] = [];
  return messages.flatMap((m): Turn[] => {
    if (m.role === 'tool') return [{ kind: 'result', tool: waiting.shift() ?? '', text: m.content ?? '' }];
    const calls = m.tool_calls ?? [];
    waiting = calls.map((c) => c.name);
    return [...(m.content ? [{ kind: 'text' as const, role: m.role, text: m.content }] : []), ...calls.map((c) => ({ kind: 'call' as const, tool: c.name, args: c.arguments }))];
  });
}

/**
 * What was said in a trace. An agent sends the whole conversation again with every call, so a request that
 * goes on from an earlier one replaces it. Others, such as the call to a judge, stand on their own.
 */
export function conversations(spans: TraceSpan[]): Conversation[] {
  const open: { span: TraceSpan; messages: Message[] }[] = [];
  for (const span of spans.filter((s) => s.service === 'gateway' && s.input).sort((a, b) => a.start_ms - b.start_ms)) {
    const messages = parse(span.input);
    if (!Array.isArray(messages)) continue;
    const next = { span, messages: messages as Message[] };
    const at = open.findIndex((o) => o.messages.length < next.messages.length && o.messages.every((m, i) => same(m, next.messages[i] as Message)));
    if (at === -1) open.push(next);
    else open[at] = next;
  }
  return open.map(({ span, messages }) => {
    const answer = answerOf(span.output);
    return {
      span_id: span.span_id,
      model: String(span.attributes['gen_ai.response.model'] ?? ''),
      turns: turnsOf(answer ? [...messages, answer] : messages),
      error: answer ? '' : String(span.attributes['error.type'] ?? 'no answer'),
    };
  });
}

/** `{"order_id":"A"}` as `order_id: A`. Text that is no plain object stays as it is. */
export function readable(json: string): string {
  const v = parse(json);
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return json;
  return Object.entries(v).map(([k, x]) => `${k}: ${typeof x === 'string' ? x : JSON.stringify(x)}`).join('\n') || 'nothing';
}
