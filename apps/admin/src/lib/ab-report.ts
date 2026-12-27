/** The comparison of an A/B test: what the requests of both sides show. Quality is not in it. */
import 'server-only';
import { type SplitSide, splitReport, splitVersions } from '@tomato/analytics';
import { and, asc, inArray, schema } from '@tomato/db';
import { type AbTest, abTests } from './ab-tests.ts';
import { ch, db } from './clients.ts';
import type { PolicyView } from './policies.ts';
import type { TimeRange } from './ranges.ts';

/** Under this many measured requests on a side, small differences mean nothing. */
export const ENOUGH = 200;

export interface AbReport {
  versions: { version: number; requests: number; first: string; last: string }[];
  version: number | null;
  /** Every test of this policy, the newest first, also one without a request. */
  tests: AbTest[];
  /** The two sides in the order of the policy, also when one of them has no request yet. */
  sides: SplitSide[];
}
const EMPTY: Omit<SplitSide, 'arm'> = {
  requests: 0, own: 0, errors: 0, fallbacks: 0, cache_hits: 0, measured: 0, stream_p50_ms: null, stream_p95_ms: null, full_p50_ms: null, full_p95_ms: null, tokens_out: null, cost_mc: null,
};

/** The A/B tests of each policy, the newest first. */
export async function testsOf(policies: Pick<PolicyView, 'id' | 'version'>[]): Promise<Map<string, AbTest[]>> {
  if (policies.length === 0) return new Map();
  const { auditLog } = schema;
  const rows = await db()
    .select({ id: auditLog.target, action: auditLog.action, before: auditLog.before, after: auditLog.after })
    .from(auditLog)
    .where(and(inArray(auditLog.target, policies.map((p) => p.id)), inArray(auditLog.action, ['policy.create', 'policy.update', 'policy.end_test'])))
    .orderBy(asc(auditLog.id));
  const history = Map.groupBy(rows, (r) => r.id);
  return new Map(policies.map((p) => [p.id, abTests(history.get(p.id) ?? [], p.version).reverse()]));
}

/** Null when there is nothing to show yet, also while the worker has not added the new columns. */
export async function abReport(policy: PolicyView, wanted: number | null, range: TimeRange): Promise<AbReport | null> {
  const tests = (await testsOf([policy])).get(policy.id) ?? [];
  try {
    const versions = await splitVersions(ch(), policy.id);
    const version = wanted ?? tests[0]?.version ?? versions[0]?.version ?? null;
    if (version === null) return null;
    const rows = await splitReport(ch(), { policyId: policy.id, version, from: range.from, to: range.to });
    const names = tests.find((t) => t.version === version)?.arms.map((a) => a.model) ?? (versions.find((v) => v.version === version)?.arms ?? []);
    return { versions: versions.map(({ arms: _a, ...v }) => v), version, tests, sides: names.map((arm) => rows.find((r) => r.arm === arm) ?? { arm, ...EMPTY }) };
  } catch {
    // ClickHouse is away, or its table is older than this app.
    return null;
  }
}
