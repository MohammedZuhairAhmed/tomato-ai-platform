/** Circuit breaker thresholds, shared by the Redis scripts and the in-process fallback. */
export const BREAKER = {
  windowS: 30,
  minFailures: 5,
  minCalls: 8,
  errorRate: 0.5,
  cooldownS: 20,
  probes: 2,
} as const;
export type BreakerState = 'closed' | 'open' | 'half_open';
