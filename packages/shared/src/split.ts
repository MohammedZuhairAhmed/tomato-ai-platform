import { createHash } from 'node:crypto';

export interface SplitArm {
  model: string;
  /** Whole number. The two together are 100. */
  percent: number;
}

/** 0 to 9999, always the same for the same policy and unit, on every gateway. */
export const bucket = (policyId: string, unit: string): number => createHash('sha256').update(`${policyId}\n${unit}`).digest().readUInt32BE(0) % 10_000;

/**
 * Which side of an A/B test this caller is on. Buckets are given out from the bottom, so a new share only
 * moves the difference to the other side. `unit` can be personal data: it is used here and never kept.
 */
export const armOf = (arms: readonly [SplitArm, SplitArm], policyId: string, unit: string): 0 | 1 => (bucket(policyId, unit) < arms[0].percent * 100 ? 0 : 1);
