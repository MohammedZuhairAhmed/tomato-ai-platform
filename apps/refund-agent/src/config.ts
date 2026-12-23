import { DEFAULT_VARIABLES } from '@tomato/db/seed';
import { envNum, envStr } from '@tomato/shared';
import { policyFromVariables } from './policy.ts';

export function loadConfig() {
  const variables: Record<string, string> = {
    ...DEFAULT_VARIABLES,
    refund_window_days: String(envNum('REFUND_WINDOW_DAYS', Number(DEFAULT_VARIABLES.refund_window_days))),
    escalation_threshold: String(envNum('REFUND_ESCALATION_THRESHOLD_INR', Number(DEFAULT_VARIABLES.escalation_threshold))),
  };
  const stripSlash = (url: string) => url.replace(/\/+$/, '');
  return {
    port: envNum('REFUND_AGENT_PORT', 3001),
    gatewayUrl: stripSlash(envStr('GATEWAY_URL', 'http://127.0.0.1:8080')),
    apiKey: envStr('REFUND_AGENT_API_KEY'),
    adminUrl: stripSlash(envStr('ADMIN_PUBLIC_URL', envStr('ADMIN_URL', 'http://127.0.0.1:3000'))),
    promptName: 'refund-resolution',
    /** The prompt and the tools get the same numbers, so what the agent says is what it enforces. */
    variables,
    policy: policyFromVariables(variables),
  };
}
export type Config = ReturnType<typeof loadConfig>;
