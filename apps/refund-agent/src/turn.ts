/** One chat turn: a Mastra agent whose model is the gateway, with the four refund tools. */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Agent } from '@mastra/core/agent';
import { StreamErrorRetryProcessor } from '@mastra/core/processors';
import { createTool } from '@mastra/core/tools';
import type { Config } from './config.ts';
import { GatewayError, GatewaySession, type ServedBy } from './gateway.ts';
import { describeError, log } from './log.ts';
import { type AgentSpan, recordTool, type TraceSender } from './telemetry.ts';
import { TOOL_NAMES, TOOL_SPECS, type ToolName } from './tool-specs.ts';
import type { createToolImpls } from './tools.ts';

export const MAX_STEPS = 6;

export interface ChatTurnMessage {
  role: 'user' | 'assistant';
  content: string;
}
export type TurnEvent = { type: 'delta'; text: string } | { type: 'tool'; name: ToolName; outcome: string };
export interface TurnDeps {
  config: Config;
  tools: ReturnType<typeof createToolImpls>;
  traces: TraceSender;
}
export interface TurnResult {
  answer: string;
  servedBy: ServedBy;
}

/**
 * The agent and its model are built per turn. They are plain objects without connections, and this
 * way a turn's trace id, prompt version and tool spans can never leak into another turn.
 */
export async function runTurn(
  deps: TurnDeps,
  input: { messages: ChatTurnMessage[]; promptVersion: number | null; conversationId: string },
  emit: (e: TurnEvent) => void,
  signal: AbortSignal,
): Promise<TurnResult> {
  const { config, tools, traces } = deps;
  const session = new GatewaySession(config.promptName, config.variables, input.promptVersion);
  const spans: AgentSpan[] = [];
  const startMs = Date.now();
  let answer = '';
  let failure: Error | null = null;

  const provider = createOpenAICompatible({
    name: 'tomato',
    baseURL: `${config.gatewayUrl}/v1`,
    apiKey: config.apiKey,
    fetch: session.fetch,
  });
  const agent = new Agent({
    id: 'refund-agent',
    name: 'Refund agent',
    // The system prompt lives in the prompt registry and is added by the gateway (prompt_id).
    instructions: '',
    model: provider.chatModel('auto'),
    // Mastra adds a retry step by default that sleeps for the Retry-After of a 429, up to 30 s, while
    // the customer waits. The gateway already retries and falls back, so an error is final here.
    errorProcessors: [new StreamErrorRetryProcessor({ maxRetries: 0 })],
    tools: Object.fromEntries(
      TOOL_NAMES.map((name) => [
        name,
        createTool({
          id: name,
          description: TOOL_SPECS[name].description,
          inputSchema: TOOL_SPECS[name].parameters,
          execute: async (args) => {
            // `args` was validated against the schema of exactly this tool.
            const run = tools[name] as (a: unknown) => Promise<object>;
            const result = await recordTool(spans, session.rootSpanId, name, args, () => run(args));
            emit({ type: 'tool', name, outcome: outcomeOf(result) });
            return result;
          },
        }),
      ]),
    ),
  });

  try {
    const stream = await agent.stream(input.messages, {
      maxSteps: MAX_STEPS,
      abortSignal: signal,
      modelSettings: { maxRetries: 0 },
    });
    for await (const chunk of stream.fullStream) {
      if (chunk.type === 'text-delta') {
        answer += chunk.payload.text;
        emit({ type: 'delta', text: chunk.payload.text });
      } else if (chunk.type === 'step-start' && answer) {
        // Text before a tool call and text after it are separate paragraphs.
        answer += '\n\n';
        emit({ type: 'delta', text: '\n\n' });
      } else if (chunk.type === 'error') {
        throw chunk.payload.error instanceof Error ? chunk.payload.error : new Error('The model stream failed');
      }
    }
    if (session.error) throw session.error;
    signal.throwIfAborted();
    if (!answer.trim()) throw new Error(`No answer after ${MAX_STEPS} steps`);
  } catch (e) {
    failure = session.error ?? (e as Error);
  }

  spans.push({
    spanId: session.rootSpanId,
    parentSpanId: null,
    name: 'agent.turn',
    startMs,
    endMs: Date.now(),
    attributes: {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'refund-agent',
      'gen_ai.conversation.id': input.conversationId,
      'input.value': input.messages.at(-1)?.content ?? '',
      'output.value': answer,
    },
    ...(failure ? { error: failure instanceof GatewayError ? failure.code : failure.message } : {}),
  });
  traces.send(session.traceId, spans);

  const { provider: servedBy, promptVersion, fallback } = session.servedBy;
  log(failure && !signal.aborted ? 'error' : 'info', failure ? (signal.aborted ? 'chat turn ended by the visitor' : 'chat turn failed') : 'chat turn', {
    trace_id: session.traceId, conversation_id: input.conversationId, ms: Date.now() - startMs, tools: spans.filter((s) => s.parentSpanId).map((s) => s.name),
    provider: servedBy, prompt_version: promptVersion, fallback,
    ...(failure ? { code: failure instanceof GatewayError ? failure.code : 'internal_error', error: describeError(failure) } : {}),
  });

  if (failure) throw Object.assign(failure, { traceId: session.traceId });
  return { answer: answer.trim(), servedBy: session.servedBy };
}

/** One word for the chat page, e.g. "eligible" or "refunded". */
function outcomeOf(result: object): string {
  const r = result as { error?: string; decision?: string; status?: string };
  return r.error ?? r.decision ?? r.status ?? 'ok';
}
