/**
 * How one kind of eval pack is played. `play-case.ts` does what is the same for all of them: the calls
 * through the gateway, the loop over tool calls, latency, cost, the trace and the judge.
 */
import type { EvalCaseExpected, EvalCaseInput, EvalToolCall } from '@tomato/db';
import type { PackExpect, PackTool } from '@tomato/shared/eval-pack';
import type { JudgePrompt } from '../judge.ts';
import type { Score } from '../scorers.ts';

export interface ToolCallRecord extends EvalToolCall {
  result: Record<string, unknown>;
}

export interface CaseToPlay {
  name: string;
  input: EvalCaseInput;
  expected: EvalCaseExpected | PackExpect;
}

/** One case being played once. Tool calls may change what later ones return, so nothing is shared. */
export interface Play {
  /** The tool list of the request, in the OpenAI format. Empty for a prompt without tools. */
  tools: object[];
  readonly calls: ToolCallRecord[];
  /** Mistakes of the model are answered, as a real app would do. */
  run(name: string, rawArgs: string): Record<string, unknown>;
  score(answer: string): { scores: Record<string, Score>; decision: string | null };
}

export interface CasePlayer {
  kind: string;
  judge: JudgePrompt;
  start(c: CaseToPlay, tools: PackTool[]): Play;
}
