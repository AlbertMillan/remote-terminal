import { createHash, timingSafeEqual } from 'crypto';
import http from 'http';
import { createLogger } from '../utils/logger.js';
import { EVENT } from './event.js';
import { RpcError, type Subscriptions } from './subscriptions.js';

const logger = createLogger('alerts');

const MAX_REQUEST_BYTES = 64 * 1024;
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const digest = (text: string) => createHash('sha256').update(text).digest();

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

/**
 * MCP over Streamable HTTP for the one event, answering in plain JSON on `POST /mcp` only.
 *
 * The internet reaches this through the tunnel, so it is a server of its own: it shares no
 * router with the main one, which trusts loopback callers, and nothing here reads or writes a
 * session. Keep it that way: no tool, no other route.
 */
export function createMcpListener({ subscriptions, token }: { subscriptions: Subscriptions; token: string }): http.Server {
  const expected = digest(token);
  const authenticated = (request: http.IncomingMessage): boolean => {
    const given = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1];
    return given !== undefined && timingSafeEqual(digest(given), expected);
  };

  async function dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const asked = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        return {
          protocolVersion: VERSIONS.find((v) => v === asked) ?? VERSIONS[0],
          capabilities: { tools: {}, events: {} },
          serverInfo: { name: 'claude-remote-alerts', version: '1.0.0' },
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: [] };
      case 'events/list':
        return { events: [EVENT] };
      case 'events/subscribe':
        return subscriptions.subscribe(params);
      case 'events/unsubscribe':
        return subscriptions.unsubscribe(params);
      default:
        throw new RpcError(-32601, 'Method not found');
    }
  }

  async function handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const reply = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const rpcError = (status: number, id: unknown, code: number, message: string, data?: unknown) =>
      reply(status, { jsonrpc: '2.0', id, error: { code, message, data } });

    if (request.url !== '/mcp') return reply(404, { error: 'Not found' });
    // No browser is a client of this server, so a page's request is refused outright.
    if (request.headers.origin !== undefined) return reply(403, { error: 'Browser requests are refused' });
    if (!authenticated(request)) return reply(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    if (request.method !== 'POST') return reply(405, { error: 'Use POST' }, { Allow: 'POST' });

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) return reply(413, { error: 'Request too large' }, { Connection: 'close' });
      chunks.push(chunk);
    }
    let message: RpcMessage | null;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RpcMessage | null;
    } catch {
      return rpcError(400, null, -32700, 'Parse error');
    }
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return rpcError(400, null, -32600, 'Invalid request');
    }
    if (message.id === undefined) return reply(202);

    try {
      reply(200, { jsonrpc: '2.0', id: message.id, result: await dispatch(message.method, message.params) });
    } catch (error) {
      if (error instanceof RpcError) return rpcError(200, message.id, error.code, error.message, error.data);
      logger.error({ error: (error as Error).message, method: message.method }, 'Alert request failed');
      rpcError(200, message.id, -32603, 'Internal error');
    }
  }

  return http.createServer((request, response) => {
    handle(request, response).catch((error: Error) => {
      // The client went away mid-request.
      logger.debug({ error: error.message }, 'Alert request dropped');
      response.destroy();
    });
  });
}
