/** What a run adds up to. The rules for one case belong to its player, see players/. */
import type { EvalSummaryRow } from '@tomato/db';

export interface Score {
  pass: boolean;
  detail: string;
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
