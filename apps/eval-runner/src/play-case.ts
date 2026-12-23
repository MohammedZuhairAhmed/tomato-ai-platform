/** Plays one case: the agent loop with simulated tools, then the scorers. */
import type { EvalCaseExpected, EvalCaseInput } from '@tomato/db';
import { policyFromVariables, type RefundPolicy } from '@tomato/refund-agent/policy';
import { type AgentSpan, recordTool, type TraceSender } from '@tomato/refund-agent/telemetry';
import { type ChatMessage, newSpanId, newTraceId, type RateCard, rate } from '@tomato/shared';
import { CallError, type GatewayClient } from './gateway-client.ts';
import { judge } from './judge.ts';
import { type Decision, decisionOf, type Score, scoreDecision, scorePatterns, scoreTools } from './scorers.ts';
import { SimulatedTools, toolDefinitions } from './simulated-tools.ts';

/** The same limit as the live agent. */
export const MAX_STEPS = 6;

export interface CaseToPlay {
  name: string;
  input: EvalCaseInput;
  expected: EvalCaseExpected;
}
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
  decision: Decision | null;
  output: string;
  latencyMs: number;
  costMc: number;
  tokens: number;
  traceId: string;
  error: string | null;
}

export async function playCase(
  deps: { client: GatewayClient; traces: TraceSender; card: RateCard },
  c: CaseToPlay,
  candidate: Candidate,
  signal: AbortSignal,
): Promise<CaseResult> {
  const trace = { traceId: newTraceId(), parentSpanId: newSpanId() };
  const startMs = Date.now();
  const spans: AgentSpan[] = [];
  const messages: ChatMessage[] = c.input.messages.map((m) => ({ ...m }));
  const variables = Object.fromEntries(Object.entries(c.input.variables).filter(([k]) => candidate.variableNames.includes(k)));
  const out: CaseResult = { passed: false, scores: {}, decision: null, output: '', latencyMs: 0, costMc: 0, tokens: 0, traceId: trace.traceId, error: null };

  try {
    const tools = new SimulatedTools(policyOf(c), new Date());
    let finished = false;
    for (let step = 0; step < MAX_STEPS && !finished; step++) {
      // No temperature: some models reject it, and the live agent does not send one either.
      const { result, latencyMs } = await deps.client.chat(
        { model: candidate.model, prompt_id: `${candidate.promptName}@${candidate.version}`, variables, messages, tools: toolDefinitions },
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
        const value = await recordTool(spans, trace.parentSpanId, name, args, async () => tools.run(name, args));
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(value) });
      }
    }

    out.decision = decisionOf(tools.calls);
    out.scores = {
      finished: { pass: finished, detail: finished ? 'ok' : `no final answer after ${MAX_STEPS} steps` },
      decision: scoreDecision(c.expected.decision, out.decision),
      tools: scoreTools(c.expected, tools.calls),
      patterns: scorePatterns(c.expected, out.output),
    };
    if (c.expected.rubric && finished) {
      // Not part of latency or cost: those describe the candidate.
      out.scores.judge = await judge(
        deps.client,
        { candidate: candidate.model, rubric: c.expected.rubric, messages: c.input.messages, calls: tools.calls, answer: out.output },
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

/** Datasets are edited by people. One case without the policy numbers must not stop the whole run. */
function policyOf(c: CaseToPlay): RefundPolicy {
  try {
    return policyFromVariables(c.input.variables);
  } catch (e) {
    throw new CallError(`case variables: ${(e as Error).message}`);
  }
}
