/** The comparison of an A/B test: what the requests of both sides show. Quality is not in it. */
import 'server-only';
import { type SplitSide, splitReport, splitVersions } from '@tomato/analytics';
import { ch } from './clients.ts';
import type { PolicyView } from './policies.ts';
import type { TimeRange } from './ranges.ts';

/** Under this many measured requests on a side, small differences mean nothing. */
export const ENOUGH = 200;

export interface AbReport {
  versions: { version: number; requests: number; first: string; last: string }[];
  version: number | null;
  /** The two sides in the order of the policy, also when one of them has no request yet. */
  sides: SplitSide[];
}
const EMPTY: Omit<SplitSide, 'arm'> = {
  requests: 0, own: 0, errors: 0, fallbacks: 0, cache_hits: 0, measured: 0, stream_p50_ms: null, stream_p95_ms: null, full_p50_ms: null, full_p95_ms: null, tokens_out: null, cost_mc: null,
};

/** Null when there is nothing to show yet, also while the worker has not added the new columns. */
export async function abReport(policy: PolicyView, wanted: number | null, range: TimeRange): Promise<AbReport | null> {
  const d = policy.definition;
  try {
    const versions = await splitVersions(ch(), policy.id);
    const version = wanted ?? (d.kind === 'split' ? policy.version : (versions[0]?.version ?? null));
    if (version === null) return null;
    const rows = await splitReport(ch(), { policyId: policy.id, version, from: range.from, to: range.to });
    const names = d.kind === 'split' && version === policy.version ? d.arms.map((a) => a.model) : (versions.find((v) => v.version === version)?.arms ?? []);
    const listed = versions.map(({ arms: _a, ...v }) => v);
    // A test that has just begun is on the list before its first request.
    if (d.kind === 'split' && !listed.some((v) => v.version === policy.version)) listed.unshift({ version: policy.version, requests: 0, first: '', last: '' });
    return { versions: listed, version, sides: names.map((arm) => rows.find((r) => r.arm === arm) ?? { arm, ...EMPTY }) };
  } catch {
    // ClickHouse is away, or its table is older than this app.
    return null;
  }
}
