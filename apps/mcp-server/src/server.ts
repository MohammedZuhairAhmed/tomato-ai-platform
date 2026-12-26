import { timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ApiError, sha256 } from '@tomato/shared';
import { z } from 'zod';
import { describeError, log } from './log.ts';
import { promptVersions, providerHealth, type Stores, teamUsage, topSpendingTeams } from './queries.ts';

const day = z.string().default('today').describe('today, yesterday or YYYY-MM-DD. Indian calendar days.');
const readOnly = { annotations: { readOnlyHint: true, openWorldHint: false } };

/** Four read-only tools. There is no tool that changes anything. */
function buildMcp(stores: Stores): McpServer {
  const mcp = new McpServer({ name: 'tomato-ai-platform', version: '0.1.0' });
  const reply = async (tool: string, work: Promise<object>) => {
    const started = Date.now();
    try {
      const result = await work;
      log('info', 'tool call', { tool, ms: Date.now() - started });
      return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
    } catch (e) {
      // Only our own messages are passed on. Anything else could contain addresses or queries.
      const text = e instanceof ApiError ? e.message : 'The platform data could not be read right now.';
      log(e instanceof ApiError ? 'warn' : 'error', 'tool call failed', { tool, ms: Date.now() - started, error: describeError(e) });
      return { isError: true, content: [{ type: 'text' as const, text }] };
    }
  };
  mcp.registerTool(
    'top_spending_teams',
    { ...readOnly, description: 'Which teams spent the most on a day, from the billing ledger. Answers "which team spent the most yesterday?"', inputSchema: { day, limit: z.number().int().min(1).max(50).default(5) } },
    (a) => reply('top_spending_teams', topSpendingTeams(stores, a.day, a.limit)),
  );
  mcp.registerTool(
    'team_usage',
    { ...readOnly, description: 'Requests, tokens, rupees, latency, errors and budgets of one team on a day. A budget with open: true is still running, so its spend is the amount so far.', inputSchema: { team: z.string().describe('Team name, e.g. refund-agent'), day } },
    (a) => reply('team_usage', teamUsage(stores, a.team, a.day)),
  );
  mcp.registerTool('provider_health', { ...readOnly, description: 'Circuit breaker state per provider, and open alerts.', inputSchema: {} }, () => reply('provider_health', providerHealth(stores)));
  mcp.registerTool(
    'prompt_versions',
    { ...readOnly, description: 'Which prompt version is live, what was revoked, and who changed what lately.', inputSchema: { prompt: z.string().optional().describe('Prompt name. Leave out for all.') } },
    (a) => reply('prompt_versions', promptVersions(stores, a.prompt)),
  );
  return mcp;
}

const sameToken = (a: string, b: string): boolean => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));

/** Stateless Streamable HTTP on /mcp: every request brings the token and stands alone. */
export function buildServer(stores: Stores, token: string): Server {
  return createServer(async (req, res) => {
    const json = (status: number, body: object, headers: Record<string, string> = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    const path = req.url?.split('?')[0];
    if (path === '/healthz') return json(200, { ok: true });
    if (path !== '/mcp') return json(404, { error: 'not found' });
    const given = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
    if (!sameToken(given, token)) return json(401, { error: 'Send the MCP token as "Authorization: Bearer <token>"' }, { 'www-authenticate': 'Bearer' });
    if (req.method !== 'POST') return json(405, { error: 'Use POST' }, { allow: 'POST' });

    const mcp = buildMcp(stores);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on('close', () => void mcp.close());
    try {
      await mcp.connect(transport as Parameters<typeof mcp.connect>[0]);
      await transport.handleRequest(req, res);
    } catch (e) {
      log('error', 'request failed', { error: describeError(e) });
      if (!res.headersSent) json(500, { error: 'internal error' });
    }
  });
}
