import { envNum, envStr } from '@tomato/shared';
import { closeDeps, createDeps } from './deps.ts';
import { startHealthServer } from './health.ts';
import { describeError, log } from './log.ts';
import { parseRoles, ROLES, startWorker } from './worker.ts';

const roles = parseRoles(envStr('WORKER_ROLES', ROLES.join(',')));
const port = envNum('WORKER_HEALTH_PORT', 9201);
const deps = createDeps();
const worker = startWorker(deps, roles);
const health = startHealthServer(worker.states, port);
log('info', 'worker started', { roles, port });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log('info', 'stopping', { signal });
  // Whatever is cut off here is delivered again after the restart, so a hard limit is safe.
  setTimeout(() => process.exit(1), 20_000).unref();
  await worker.stop();
  await closeDeps(deps);
  health.close();
  log('info', 'stopped');
  process.exit(0);
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    shutdown(signal).catch((e: unknown) => {
      log('error', 'shutdown failed', { error: describeError(e) });
      process.exit(1);
    });
  });
}
