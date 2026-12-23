import { createStandin } from './server.ts';

const number = (name: string, fallback: number): number => {
  const value = Number(process.env[name] || fallback);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number`);
  return value;
};

const port = number('PORT', 9100);
// Local only by default: /_control has no password. In a container set HOST=0.0.0.0.
const host = process.env.HOST || '127.0.0.1';
const server = createStandin({ ttfbMs: number('STANDIN_TTFB_MS', 5), chunkMs: number('STANDIN_CHUNK_MS', 1) });

server.listen(port, host, () => console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', service: 'provider-standin', msg: 'listening. Its answers are synthetic, it is not a real provider', host, port })));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    // Calls held open by the "timeout" fault never end by themselves.
    setTimeout(() => server.closeAllConnections(), 2000).unref();
  });
}
