import { createServer, type Server } from 'node:http';
import { registry } from './metrics.ts';

export interface RoleState {
  running: boolean;
  last_ok_at: string | null;
  last_error_at: string | null;
  last_error: string | null;
}

export class RoleStates {
  private readonly states = new Map<string, RoleState>();

  started(role: string): void {
    this.states.set(role, { running: true, last_ok_at: null, last_error_at: null, last_error: null });
  }
  ok(role: string): void {
    this.patch(role, { last_ok_at: new Date().toISOString(), last_error: null });
  }
  failed(role: string, error: string): void {
    this.patch(role, { last_error_at: new Date().toISOString(), last_error: error });
  }
  stopped(role: string): void {
    this.patch(role, { running: false });
  }
  private patch(role: string, p: Partial<RoleState>): void {
    const s = this.states.get(role);
    if (s) Object.assign(s, p);
  }

  /**
   * Healthy means every role is running. A role that is waiting for Kafka or Postgres is still
   * healthy ("degraded"): restarting the worker would not bring the other service back.
   */
  report(): { healthy: boolean; status: 'ok' | 'degraded' | 'stopped'; roles: Record<string, RoleState> } {
    const all = [...this.states.values()];
    const healthy = all.length > 0 && all.every((s) => s.running);
    const status = !healthy ? 'stopped' : all.some((s) => s.last_error) ? 'degraded' : 'ok';
    return { healthy, status, roles: Object.fromEntries(this.states) };
  }
}

export function startHealthServer(states: RoleStates, port: number): Server {
  return createServer((req, res) => {
    if (req.url === '/healthz') {
      const r = states.report();
      res.writeHead(r.healthy ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(r));
    } else if (req.url === '/metrics') {
      registry.metrics().then(
        (text) => res.writeHead(200, { 'content-type': registry.contentType }).end(text),
        () => res.writeHead(500).end(),
      );
    } else {
      res.writeHead(404).end();
    }
  }).listen(port);
}
