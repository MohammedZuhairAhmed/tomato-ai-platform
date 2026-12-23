/** Pure scoring rules. A case passes only when every scorer passes. */
import type { EvalCaseExpected, EvalSummaryRow } from '@tomato/db';
import type { ToolCallRecord } from './simulated-tools.ts';

export interface Score {
  pass: boolean;
  detail: string;
}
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
  const matches = (p: string) => new RegExp(p, 'iu').test(answer);
  const missing = expected.must_match?.find((p) => !matches(p));
  if (missing) return { pass: false, detail: `the answer does not match /${missing}/` };
  const found = expected.must_not_match?.find(matches);
  if (found) return { pass: false, detail: `the answer must not match /${found}/` };
  return { pass: true, detail: 'ok' };
}

/** Nearest rank: always a value that was really measured, which matters with 24 cases. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number;
}

export interface ResultForSummary {
  version: number;
  model: string;
  critical: boolean;
  passed: boolean;
  latencyMs: number;
  costMc: number;
  error: string | null;
}

export function summarise(results: ResultForSummary[], versions: number[], models: string[]): EvalSummaryRow[] {
  return versions.flatMap((version) =>
    models.map((model) => {
      const rows = results.filter((r) => r.version === version && r.model === model);
      // A failed call says nothing about speed or price, but it does count against accuracy.
      const measured = rows.filter((r) => r.error === null);
      const passed = rows.filter((r) => r.passed).length;
      const critical = rows.filter((r) => r.critical);
      const latencies = measured.map((r) => r.latencyMs);
      return {
        version,
        model,
        passed,
        total: rows.length,
        accuracy: rows.length ? passed / rows.length : 0,
        critical_passed: critical.filter((r) => r.passed).length,
        critical_total: critical.length,
        p50_ms: percentile(latencies, 0.5),
        p95_ms: percentile(latencies, 0.95),
        mean_cost_mc: measured.length ? Math.round(measured.reduce((sum, r) => sum + r.costMc, 0) / measured.length) : 0,
        errors: rows.length - measured.length,
      };
    }),
  );
}
