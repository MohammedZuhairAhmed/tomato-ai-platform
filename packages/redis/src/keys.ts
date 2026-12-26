/** Every Redis key in one place. `{t:<team>}` is a hash tag: a team's keys share one cluster slot. */
export const keys = {
  rateLimit: (team: string, keyId: string) => `rl:{t:${team}}:k:${keyId}`,
  tokenRate: (team: string) => `rl:{t:${team}}:tpm`,
  spend: (team: string, periodKey: string) => `bg:{t:${team}}:${periodKey}`,
  poolSpend: (pool: string, day: string) => `bg:pool:${pool}:${day}`,
  exactCache: (team: string, hash: string) => `cache:x:{t:${team}}:${hash}`,
  breaker: (scope: string) => `cb:${scope}`,
  latency: (provider: string, model: string) => `lat:${provider}:${model}`,
  fault: (provider: string) => `fault:${provider}`,
  providerKeys: (provider: string) => `pk:${provider}`,
  /** What each gateway got from its own settings: labels and organisations, never a key. */
  envKeys: 'pk:env',
  alerts: 'alerts',
  /** What the copies of a shadow test cost today. */
  shadowSpend: (test: string, day: string) => `shadow:${test}:${day}`,
  providerChecks: (minute: number) => `check:${minute}`,
  gatewayInstances: 'gw:instances',
  hookIp: (ip: string, minute: number) => `hook:ip:${ip}:${minute}`,
  hookDay: (day: string) => `hook:day:${day}`,
} as const;
