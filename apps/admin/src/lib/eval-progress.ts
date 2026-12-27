export interface Tally {
  answered: number;
  total: number;
  passed: number;
  errors: number;
  must: { answered: number; total: number; passed: number };
  /** Of the answers that worked. Null when there is none. */
  meanCostMc: number | null;
}

/** Counts against every answer that the run will have, so a total never changes while the answers come in. */
export function tally(results: { case_id: string; passed: boolean; error: string | null; cost_mc: number }[], cases: { id: string; critical: boolean }[], answersPerCase: number): Tally {
  const critical = new Set(cases.filter((c) => c.critical).map((c) => c.id));
  const must = results.filter((r) => critical.has(r.case_id));
  const worked = results.filter((r) => r.error === null);
  return {
    answered: results.length,
    total: cases.length * answersPerCase,
    passed: results.filter((r) => r.passed).length,
    errors: results.length - worked.length,
    must: { answered: must.length, total: critical.size * answersPerCase, passed: must.filter((r) => r.passed).length },
    meanCostMc: worked.length ? Math.round(worked.reduce((n, r) => n + r.cost_mc, 0) / worked.length) : null,
  };
}
