import { createClickHouse } from '@tomato/analytics';
import { createDb } from '@tomato/db';
import { createRedis } from '@tomato/redis';
import { envNum, envStr } from '@tomato/shared';
import { log } from './log.ts';
import { buildServer } from './server.ts';

const { db, pool } = createDb({ name: 'mcp-server', max: 4 });
const ch = createClickHouse();
const redis = createRedis({ timeoutMs: 1000 });
const port = envNum('MCP_PORT', 3002);
const server = buildServer({ db, ch, redis }, envStr('MCP_TOKEN')).listen(port, envStr('BIND_HOST', '0.0.0.0'));
log('info', 'mcp-server listening', { port });

const stop = () =>
  server.close(async () => {
    redis.disconnect();
    await Promise.allSettled([ch.close(), pool.end()]);
    process.exit(0);
  });
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
