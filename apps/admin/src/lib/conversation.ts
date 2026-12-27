import type { ShadowCopy, TraceSpan } from '@tomato/analytics';
import { PLACEHOLDER_NOTE } from '@tomato/shared';
import { formatInr } from '@tomato/shared/money';

export type Turn =
  | { kind: 'text'; role: string; text: string }
  | { kind: 'call'; tool: string; args: string }
  | { kind: 'result'; tool: string; text: string };

interface Message {
  role: string;
  content?: string | null;
  tool_calls?: { name: string; arguments: string }[];
}

/** A span of the tree. `note` says what is special about a tool that only the gateway saw. */
export type TreeSpan = TraceSpan & { tool?: boolean; note?: string; pending?: boolean; copy?: { href: string } };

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
const messagesOf = (s: TraceSpan): Message[] | null => {
  const v = s.service === 'gateway' && s.input ? parse(s.input) : null;
  return Array.isArray(v) ? (v as Message[]) : null;
};
/** Without the note about hidden details: the gateway adds it once the first detail turns up, maybe in the middle of a conversation. */
const said = (s: TraceSpan): Message[] => (messagesOf(s) ?? []).filter((m) => !(m.role === 'system' && m.content?.startsWith(PLACEHOLDER_NOTE)));
const key = (m: Message): string => JSON.stringify([m.role, m.content || '', (m.tool_calls ?? []).map((c) => [c.name, c.arguments])]);

/** The messages of one model call and its answer. Null for a span that is no model call or has no text. */
export function turnsOf(s: TraceSpan): Turn[] | null {
  const messages = messagesOf(s);
  if (!messages) return null;
  const answer = answerOf(s.output);
  // Results come in the order of the calls. The stored calls have no id to match them by.
  let waiting: string[] = [];
  return [...messages, ...(answer ? [answer] : [])].flatMap((m): Turn[] => {
    if (m.role === 'tool') return [{ kind: 'result', tool: waiting.shift() ?? '', text: m.content ?? '' }];
    const calls = m.tool_calls ?? [];
    waiting = calls.map((c) => c.name);
    return [...(m.content ? [{ kind: 'text' as const, role: m.role, text: m.content }] : []), ...calls.map((c) => ({ kind: 'call' as const, tool: c.name, args: c.arguments }))];
  });
}

/** Two machines never have quite the same time. */
const SKEW_MS = 50;

/**
 * Gives every tool call its place in the tree. An app that sends its own spans has it there already, and that
 * one is only marked. For any other app the gateway knows when the model asked and when the result came back.
 */
export function withTools(spans: TraceSpan[]): TreeSpan[] {
  const calls = spans.filter((s) => messagesOf(s));
  const own = new Set<string>();
  const added: TreeSpan[] = [];
  for (const s of calls) {
    const answer = answerOf(s.output);
    if (!answer?.tool_calls?.length) continue;
    const end = s.start_ms + s.duration_ms;
    const so_far = [...said(s), answer].map(key);
    const next = calls.find((c) => {
      const m = said(c);
      return c.start_ms >= end - SKEW_MS && m.length > so_far.length && so_far.every((k, i) => k === key(m[i] as Message));
    });
    const until = next ? next.start_ms : Number.POSITIVE_INFINITY;
    for (const [i, call] of answer.tool_calls.entries()) {
      const sent = spans.find((x) => x.service !== 'gateway' && !own.has(x.span_id) && x.name.endsWith(call.name) && x.start_ms >= end - SKEW_MS && x.start_ms <= until + SKEW_MS);
      if (sent) {
        own.add(sent.span_id);
        continue;
      }
      const result = next && said(next)[so_far.length + i];
      const back = next && result?.role === 'tool';
      added.push({
        span_id: `${s.span_id}/tool/${i}`,
        parent_span_id: back ? s.parent_span_id : s.span_id,
        name: call.name,
        service: 'app',
        team_id: s.team_id,
        start_ms: end,
        duration_ms: back ? Math.max(0, next.start_ms - end) : 0,
        status: 'ok',
        attributes: {},
        input: call.arguments,
        output: back ? (result.content ?? '') : '',
        truncated: false,
        tool: true,
        pending: !back,
        note: back
          ? 'The app ran this tool and did not report it. The time is from the answer of the model to the next request.'
          : 'The model asked for this tool. No result came back in this trace.',
      });
    }
  }
  return [...spans.map((s) => (own.has(s.span_id) ? { ...s, tool: true } : s)), ...added].sort((a, b) => a.start_ms - b.start_ms || b.duration_ms - a.duration_ms);
}

/** Puts each shadow copy after the request it was made from. It is nobody's answer, so it is a row beside it and not a part of it. */
export function withCopies(spans: TreeSpan[], copies: ShadowCopy[]): TreeSpan[] {
  const rows = copies.map((c): TreeSpan => {
    const of = spans.find((s) => s.span_id === c.span_id);
    return {
      span_id: `${c.span_id}/copy/${c.test_id}`,
      parent_span_id: of?.parent_span_id ?? '',
      name: 'shadow copy',
      service: 'gateway',
      team_id: of?.team_id ?? '',
      start_ms: Number(c.start_ms),
      duration_ms: c.shadow_ms,
      status: c.outcome === 'ok' ? 'ok' : 'error',
      attributes: {
        'Sent to': `${c.shadow_model} (${c.shadow_provider})`, Tokens: `${c.shadow_tokens_in} in, ${c.shadow_tokens_out} out`, 'Cost, paid by the platform': formatInr(Number(c.shadow_cost_mc)),
        ...(c.outcome === 'ok' ? {} : { Failed: c.reason }),
      },
      input: '',
      output: c.answer,
      truncated: false,
      pending: c.outcome !== 'ok',
      note: 'A copy of this request, sent after the caller had the real answer. The caller never saw this one.',
      copy: { href: `/policies/shadow/${c.test_id}` },
    };
  });
  return [...spans, ...rows].sort((a, b) => a.start_ms - b.start_ms || b.duration_ms - a.duration_ms);
}

/** `{"order_id":"A"}` as `order_id: A`. Text that is no plain object stays as it is. */
export function readable(json: string): string {
  const v = parse(json);
  if (typeof v === 'string') return readable(v);
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return json;
  return Object.entries(v).map(([k, x]) => `${k}: ${typeof x === 'string' ? x : JSON.stringify(x)}`).join('\n') || 'nothing';
}
