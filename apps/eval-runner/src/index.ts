import { createServer } from 'node:http';
import { createDb } from '@tomato/db';
import { TraceSender } from '@tomato/shared/telemetry';
import { envNum, envStr } from '@tomato/shared';
import { GatewayClient } from './gateway-client.ts';
import { describeError, log } from './log.ts';
import { requeueUnfinished, startWorker } from './worker.ts';

const gatewayUrl = envStr('GATEWAY_URL', 'http://127.0.0.1:8080').replace(/\/+$/, '');
const apiKey = envStr('EVAL_RUNNER_API_KEY');
const { db, pool } = createDb({ max: 6, name: 'eval-runner' });
const traces = new TraceSender(gatewayUrl, apiKey, 'eval-runner');
const deps = { db, traces, client: new GatewayClient(gatewayUrl, apiKey), concurrency: envNum('EVAL_CONCURRENCY', 4) };

const { worker, stop } = startWorker(deps);
const health = createServer((req, res) => {
  const ok = worker.isRunning();
  res.writeHead(req.url === '/healthz' ? (ok ? 200 : 503) : 404, { 'content-type': 'application/json' }).end(JSON.stringify({ status: ok ? 'ok' : 'stopped' }));
}).listen(envNum('EVAL_RUNNER_HEALTH_PORT', 9202));

const requeue = (minAgeMs = 0) =>
  requeueUnfinished(deps, undefined, minAgeMs)
    .then((n) => n && log('info', 'unfinished runs found, continuing', { runs: n }))
    .catch((e: unknown) => log('error', 'could not look for unfinished runs', { error: describeError(e) }));
void requeue();
// A run is written before its job is queued. If the process that wrote it stops in between, this finds it.
const looking = setInterval(() => requeue(60_000), 60_000);
log('info', 'eval-runner ready', { gateway: gatewayUrl });

let stopped = false;
async function shutdown(): Promise<void> {
  if (stopped) return;
  stopped = true;
  clearInterval(looking);
  await stop();
  await traces.flush();
  health.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
