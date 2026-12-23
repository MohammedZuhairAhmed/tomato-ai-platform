import type { EvalSummaryRow } from '@tomato/db';

/**
 * The version to suggest: every critical case first, then accuracy over all models, then lower cost.
 * It is only a suggestion. The eval gate in control.ts decides whether it may go live.
 */
export function bestVersion(summary: EvalSummaryRow[]): number | null {
  const score = [...Map.groupBy(summary, (s) => s.version)].map(([version, rows]) => {
    const sum = (f: (r: EvalSummaryRow) => number) => rows.reduce((n, r) => n + f(r), 0);
    return {
      version,
      criticalFailed: sum((r) => r.critical_total - r.critical_passed),
      accuracy: sum((r) => r.passed) / Math.max(1, sum((r) => r.total)),
      cost: sum((r) => r.mean_cost_mc),
    };
  });
  score.sort((a, b) => a.criticalFailed - b.criticalFailed || b.accuracy - a.accuracy || a.cost - b.cost);
  return score[0]?.version ?? null;
}
