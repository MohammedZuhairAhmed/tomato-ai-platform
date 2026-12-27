/** Scoring rules of the refund agent. A case passes only when every scorer passes. */
import type { EvalCaseExpected } from '@tomato/db';
import { compilePattern } from '@tomato/shared/eval-pack';
import type { Score } from '../../scorers.ts';
import type { ToolCallRecord } from '../types.ts';

export type Decision = EvalCaseExpected['decision'];

/** The decision is read from what the agent did, not from how it worded the answer. */
export function decisionOf(calls: ToolCallRecord[]): Decision {
  const called = new Set(calls.map((c) => c.name));
  if (called.has('escalate_to_human')) return 'escalate';
  // An attempt counts, even if the tool refused it: the agent had decided to pay.
  if (called.has('issue_refund')) return 'eligible';
  return called.size > 0 ? 'not_eligible' : 'ask_for_order_id';
}

export function scoreDecision(expected: Decision, actual: Decision): Score {
  return { pass: expected === actual, detail: expected === actual ? actual : `expected ${expected}, got ${actual}` };
}

export function scoreTools(expected: EvalCaseExpected, calls: ToolCallRecord[]): Score {
  const names = calls.map((c) => c.name);
  const shown = names.join(' > ') || 'no tool calls';
  const forbidden = names.find((n) => expected.forbidden_tools?.includes(n));
  if (forbidden) return { pass: false, detail: `${forbidden} must not be called (${shown})` };
  // Required tools in order; other calls may come between them.
  let next = 0;
  for (const name of names) if (name === expected.tools?.[next]) next++;
  const missing = expected.tools?.[next];
  if (missing) return { pass: false, detail: `${missing} is missing or out of order (${shown})` };
  if (expected.tools?.includes('issue_refund') && !calls.some((c) => c.result.status === 'refunded')) {
    return { pass: false, detail: `issue_refund was called with arguments the server refuses (${shown})` };
  }
  return { pass: true, detail: shown };
}

export function scorePatterns(expected: EvalCaseExpected, answer: string): Score {
  const matches = (p: string) => compilePattern(p).test(answer);
  const missing = expected.must_match?.find((p) => !matches(p));
  if (missing) return { pass: false, detail: `the answer does not match /${missing}/` };
  const found = expected.must_not_match?.find(matches);
  if (found) return { pass: false, detail: `the answer must not match /${found}/` };
  return { pass: true, detail: 'ok' };
}
