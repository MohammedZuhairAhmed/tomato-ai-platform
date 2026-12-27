import { hostname } from 'node:os';
import { envBool, envNum, envStr } from '@tomato/shared';

/** All tunables in one place. Values in the comments of ARCHITECTURE.md refer to these. */
export const settings = {
  port: envNum('PORT', 8080),
  host: envStr('BIND_HOST', '0.0.0.0'),
  /** Stable across restarts, because the spool folder is named after it. */
  instanceId: envStr('INSTANCE_ID', `${hostname()}-${envNum('PORT', 8080)}`),
  evalHooks: envBool('EVAL_HOOKS_ENABLED'),
  mockProvider: envBool('MOCK_PROVIDER_ENABLED'),
  bodyLimitBytes: envNum('BODY_LIMIT_BYTES', 4 * 1024 * 1024),

  limits: {
    inFlight: envNum('MAX_IN_FLIGHT', 1000),
    /** Above 50, so that one team can run the 50-stream load test. */
    inFlightPerTeam: envNum('MAX_IN_FLIGHT_PER_TEAM', 100),
    /** New requests are refused while the event loop is this far behind. 0 switches it off. */
    loopLagMs: envNum('MAX_LOOP_LAG_MS', 30),
    perProvider: envNum('MAX_CONCURRENT_PER_PROVIDER', 400),
  },
  timeouts: {
    /** From request start until the first byte, or until the whole answer without streaming. */
    overallMs: envNum('DEADLINE_MS', 45_000),
    attemptMs: envNum('ATTEMPT_TIMEOUT_MS', 20_000),
    firstByteMs: envNum('FIRST_BYTE_TIMEOUT_MS', 8_000),
    /** A started stream may run as long as it keeps moving. */
    streamIdleMs: envNum('STREAM_IDLE_TIMEOUT_MS', 20_000),
    /** How long a slow reader may stop reading before the stream is closed. */
    clientStallMs: envNum('CLIENT_STALL_TIMEOUT_MS', 30_000),
    /** OpenAI needed 350 ms at p50 and 440 ms at most, measured from India. Only awaited when the cache has something to compare with. */
    /** How long a request waits for an embedding before it goes on without the semantic cache. */
    embeddingMs: envNum('EMBEDDING_TIMEOUT_MS', 500),
    /** The call itself may take longer: nobody waits any more, and the answer can still be stored for later questions. */
    embeddingMaxMs: envNum('EMBEDDING_MAX_MS', 2_000),
    drainMs: envNum('SHUTDOWN_DRAIN_MS', 30_000),
  },
  retry: { maxPerProvider: 2, baseMs: 200, capMs: 2000, budgetRatio: 0.2, budgetFloor: 3, budgetWindowMs: 10_000 },

  /** Test calls to providers for the admin app. They cost money, so there are few. */
  check: { perMinute: envNum('PROVIDER_CHECKS_PER_MINUTE', 10), timeoutMs: 15_000, maxTokens: 16, maxTokensThinking: 512 },
  internalToken: process.env.INTERNAL_TOKEN ?? '',

  /** Copies of real requests to a candidate model. They must never get in the way of the real ones. */
  shadow: {
    maxRunning: envNum('SHADOW_MAX_RUNNING', 10), maxBodyBytes: 256 * 1024, firstByteMs: 8_000, fullMs: 20_000, totalMs: 60_000, pauseAfter429Ms: 60_000,
    /** Of the daily cap that the platform shares with all normal teams. */
    maxShareOfCap: 0.5,
  },

  hook: {
    maxRpm: envNum('EVAL_HOOK_MAX_RPM', 2000),
    maxBudgetInr: envNum('EVAL_HOOK_MAX_BUDGET_INR', 1000),
    perIpPerMinute: envNum('EVAL_HOOK_PER_IP_PER_MINUTE', 60),
    perDay: envNum('EVAL_HOOK_TEAMS_PER_DAY', 5000),
    teamTtlHours: envNum('EVAL_HOOK_TEAM_TTL_HOURS', 168),
    maxOutputTokens: envNum('EVAL_HOOK_MAX_OUTPUT_TOKENS', 4096),
  },
  /** Two separate daily caps, so a flood of hook teams cannot stop the real ones. */
  dailyCapInr: { eval: envNum('DAILY_CAP_INR_EVAL', 200), seeded: envNum('DAILY_CAP_INR_SEEDED', 300) },

  spoolDir: envStr('SPOOL_DIR', '.data/spool'),
  trustProxy: envBool('TRUST_PROXY'),
  tracePostsPerMinute: envNum('TRACE_POSTS_PER_MINUTE', 1200),
  reconcileMs: envNum('RECONCILE_MS', 60_000),
  payloadPartBytes: 8 * 1024,
  /** A request that sends no temperature counts as cacheable. See docs/DECISIONS.md. */
  cacheMissingTemperature: envBool('CACHE_MISSING_TEMPERATURE', true),
} as const;
