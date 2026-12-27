/** The one thing the admin app asks a gateway for: a test call to a provider, because only gateways have the keys. */
import 'server-only';
import { ApiError, envStr } from '@tomato/shared';
import { describeError, log } from './log.ts';

/** A little more than the 15 seconds the gateway takes at most. */
const TIMEOUT_MS = 20_000;

export async function askGateway<T>(path: string, body: unknown): Promise<T> {
  const token = process.env.INTERNAL_TOKEN;
  if (!token) throw new ApiError('service_unavailable', 'INTERNAL_TOKEN is not set on this server, so nothing can be checked');
  let res: Response;
  let data: (T & { error?: { message?: string } }) | null;
  try {
    res = await fetch(`${envStr('GATEWAY_URL', 'http://127.0.0.1:8080')}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-token': token }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    data = (await res.json().catch(() => null)) as typeof data;
  } catch (e) {
    log('error', 'the gateway did not answer a check', { error: describeError(e) });
    throw new ApiError('service_unavailable', 'No gateway answered, so the check could not run. Nothing was saved');
  }
  if (res.ok && data) return data;
  const message = data?.error?.message ?? `The gateway answered with status ${res.status}`;
  if (res.status === 429) throw new ApiError('rate_limit_exceeded', message, { retryAfterS: Number(res.headers.get('retry-after')) || 60 });
  // A 403 here means that the two services have different tokens. That is ours to fix, not the user's.
  throw new ApiError(res.status === 404 ? 'not_found' : 'service_unavailable', res.status === 403 ? 'The gateway did not accept the token of this admin app. INTERNAL_TOKEN must be the same for both' : message);
}
