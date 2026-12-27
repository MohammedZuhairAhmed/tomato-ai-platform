import { createDb } from '@tomato/db';
import { refreshDemoOrders } from '@tomato/db/seed';
import { loadConfig } from './config.ts';
import { ConversationStore } from './conversations.ts';
import { describeError, log } from './log.ts';
import { buildServer } from './server.ts';
import { TraceSender } from '@tomato/shared/telemetry';
import { createToolImpls } from './tools.ts';

// Mastra reports usage to its makers unless told not to. An internal service should not.
process.env.MASTRA_TELEMETRY_DISABLED ??= '1';

const config = loadConfig();
const { db, pool } = createDb({ max: 5, name: 'refund-agent' });
const traces = new TraceSender(config.gatewayUrl, config.apiKey, 'refund-agent');
const app = buildServer({ config, db, traces, tools: createToolImpls(db, config.policy), store: new ConversationStore() });

// Demo dates are relative to "now". Without this, every order would be outside the refund window a
// week after the last deploy. It also gives back the orders that visitors refunded a day ago.
const refresh = () => refreshDemoOrders(db).catch((e: unknown) => log('warn', 'demo dates not refreshed', { error: describeError(e) }));
await refresh();
const refreshTimer = setInterval(refresh, 3_600_000);

await app.listen({ port: config.port, host: '0.0.0.0' });
log('info', 'refund-agent listening', { port: config.port, gateway: config.gatewayUrl });

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearInterval(refreshTimer);
  await app.close(); // waits for open answers
  await traces.flush();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
