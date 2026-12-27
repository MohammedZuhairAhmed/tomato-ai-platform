/** Plays one case: the loop with made-up tools, then the checks. What is special about a kind of pack is in players/. */
import type { EvalToolCall } from '@tomato/db';
import { PACK_LIMITS, type PackTool } from '@tomato/shared/eval-pack';
import { type AgentSpan, recordTool, type TraceSender } from '@tomato/shared/telemetry';
import { type ChatMessage, newSpanId, newTraceId, type RateCard, rate } from '@tomato/shared';
import { CallError, type GatewayClient } from './gateway-client.ts';
import { judge } from './judge.ts';
import type { CasePlayer, CaseToPlay } from './players/types.ts';
import type { Score } from './scorers.ts';

const MAX_STEPS = PACK_LIMITS.steps;

export interface Candidate {
  promptName: string;
  version: number;
  /** Variables this version uses. The gateway rejects unknown ones, and versions may differ. */
  variableNames: string[];
  model: string;
}
export interface CaseResult {
  passed: boolean;
  scores: Record<string, Score>;
  decision: string | null;
  toolCalls: EvalToolCall[];
  output: string;
  latencyMs: number;
  costMc: number;
  tokens: number;
  traceId: string;
  error: string | null;
}

export async function playCase(
  deps: { client: GatewayClient; traces: TraceSender; card: RateCard; player: CasePlayer; tools: PackTool[] },
  c: CaseToPlay,
  candidate: Candidate,
  signal: AbortSignal,
): Promise<CaseResult> {
  const trace = { traceId: newTraceId(), parentSpanId: newSpanId() };
  const startMs = Date.now();
  const spans: AgentSpan[] = [];
  const messages: ChatMessage[] = c.input.messages.map((m) => ({ ...m }));
  const variables = Object.fromEntries(Object.entries(c.input.variables).filter(([k]) => candidate.variableNames.includes(k)));
  const out: CaseResult = { passed: false, scores: {}, decision: null, toolCalls: [], output: '', latencyMs: 0, costMc: 0, tokens: 0, traceId: trace.traceId, error: null };

  try {
    const play = deps.player.start(c, deps.tools);
    out.toolCalls = play.calls;
    let finished = false;
    for (let step = 0; step < MAX_STEPS && !finished; step++) {
      // No temperature: some models reject it, and the live agent does not send one either.
      const { result, latencyMs } = await deps.client.chat(
        { model: candidate.model, prompt_id: `${candidate.promptName}@${candidate.version}`, variables, messages, ...(play.tools.length > 0 && { tools: play.tools }) },
        trace,
        signal,
      );
      out.latencyMs += latencyMs;
      out.costMc += rate(result.usage, candidate.model, deps.card);
      out.tokens += result.usage.total_tokens;
      const message = result.choices[0]?.message;
      if (!message) throw new CallError('the answer has no choices');
      const calls = message.tool_calls ?? [];
      if (calls.length === 0) {
        out.output = message.content ?? '';
        finished = true;
        break;
      }
      messages.push({ role: 'assistant', content: message.content, tool_calls: calls });
      for (const call of calls) {
        const { name, arguments: args } = call.function;
        const value = await recordTool(spans, trace.parentSpanId, name, args, async () => play.run(name, args));
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(value) });
      }
    }

    const { scores, decision } = play.score(out.output);
    out.decision = decision;
    out.scores = { finished: { pass: finished, detail: finished ? 'ok' : `no final answer after ${MAX_STEPS} steps` }, ...scores };
    if (c.expected.rubric && finished) {
      // Not part of latency or cost: those describe the candidate.
      out.scores.judge = await judge(
        deps.client,
        { prompt: deps.player.judge, candidate: candidate.model, rubric: c.expected.rubric, messages: c.input.messages, calls: play.calls, answer: out.output },
        trace,
        signal,
      );
    }
    out.passed = Object.values(out.scores).every((s) => s.pass);
  } catch (e) {
    if (!(e instanceof CallError)) throw e;
    out.error = e.message;
  }
  out.latencyMs = Math.round(out.latencyMs);

  spans.push({
    spanId: trace.parentSpanId,
    parentSpanId: null,
    name: 'eval.case',
    startMs,
    endMs: Date.now(),
    attributes: {
      'eval.case': c.name,
      'eval.passed': out.passed,
      'eval.prompt_version': candidate.version,
      'gen_ai.request.model': candidate.model,
      'input.value': c.input.messages.at(-1)?.content ?? '',
      'output.value': out.output,
    },
    ...(out.error ? { error: out.error } : {}),
  });
  deps.traces.send(trace.traceId, spans);
  return out;
}
