/**
 * acpMcpBridge.ts — per-session ephemeral loopback HTTP MCP server.
 *
 * Each pooled ACP session gets its own bridge on `127.0.0.1:<ephemeral>`
 * serving Streamable-HTTP style JSON-RPC 2.0 at `/mcp`. It exposes the
 * OpenAI client's function tools to the `agy` agent as MCP tools named
 * `fatiao_client_tools__<fn>` and captures every `tools/call` the agent makes
 * instead of executing it: the call is handed back to the OpenAI client as a
 * `tool_calls` delta and execution happens client-side on the next turn.
 *
 * Auth: a random 24-byte base64url bearer secret, verified with
 * `crypto.timingSafeEqual`. Loopback-only bind; zero top-level electron.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const ACP_MCP_SERVER_NAME = 'fatiao_client_tools';

export type OpenAIToolDef = {
  type?: string;
  function?: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
};

export type CapturedToolCall = {
  id: string;
  name: string;
  argumentsJson: string;
};

export type McpToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export interface AcpMcpBridgeHandle {
  readonly url: string;
  readonly bearer: string;
  setTools(tools: OpenAIToolDef[]): void;
  beginTurn(onToolCall?: (tc: CapturedToolCall) => void): void;
  takeCapturedToolCalls(): CapturedToolCall[];
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {}
};

function toMcpTools(tools: OpenAIToolDef[]): McpToolDef[] {
  const out: McpToolDef[] = [];
  for (const tool of tools ?? []) {
    const fn = tool?.function;
    if (!fn || typeof fn.name !== 'string' || fn.name.trim().length === 0) continue;
    out.push({
      name: `${ACP_MCP_SERVER_NAME}__${fn.name}`,
      description: typeof fn.description === 'string' ? fn.description : '',
      inputSchema:
        fn.parameters && typeof fn.parameters === 'object' && !Array.isArray(fn.parameters)
          ? fn.parameters
          : { ...DEFAULT_INPUT_SCHEMA }
    });
  }
  return out;
}

class AcpMcpBridge implements AcpMcpBridgeHandle {
  readonly url: string;
  readonly bearer: string;

  private readonly server: Server;
  private currentTools: McpToolDef[] = [];
  private capturedCalls: CapturedToolCall[] = [];
  private onToolCall: ((tc: CapturedToolCall) => void) | undefined;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(server: Server, port: number, bearer: string) {
    this.server = server;
    this.bearer = bearer;
    this.url = `http://127.0.0.1:${port}/mcp`;
  }

  setTools(tools: OpenAIToolDef[]): void {
    this.currentTools = toMcpTools(tools);
  }

  beginTurn(onToolCall?: (tc: CapturedToolCall) => void): void {
    this.capturedCalls = [];
    this.onToolCall = onToolCall;
  }

  takeCapturedToolCalls(): CapturedToolCall[] {
    const calls = this.capturedCalls;
    this.capturedCalls = [];
    return calls;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = new Promise<void>((resolve) => {
      try {
        this.server.close(() => resolve());
      } catch {
        resolve();
        return;
      }
      // Drop keep-alive sockets so close() cannot hang on an idle client.
      const closable = this.server as Server & { closeAllConnections?: () => void };
      try {
        closable.closeAllConnections?.();
      } catch {
        // Underspecified runtime; server.close callback still resolves.
      }
    });
    return this.closePromise;
  }

  /** Bound-server request entry, wired by startAcpMcpBridge. */
  handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    if (this.closed) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bridge closed' }));
      return;
    }
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (!this.isAuthorized(req)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
      res.end(JSON.stringify({ error: 'method not allowed' }));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        if (!res.headersSent) {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'payload too large' }));
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad request' }));
      }
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: any;
      try {
        parsed = raw.trim().length > 0 ? JSON.parse(raw) : {};
      } catch {
        this.sendError(res, null, -32700, 'Parse error');
        return;
      }
      try {
        if (Array.isArray(parsed)) {
          // JSON-RPC batch: answer each element, concatenated responses.
          const results: unknown[] = [];
          for (const item of parsed) {
            const r = this.handleRpc(item);
            if (r !== undefined) results.push(r);
          }
          if (results.length === 0) {
            res.writeHead(202);
            res.end();
          } else {
            this.sendJson(res, 200, results);
          }
          return;
        }
        const result = this.handleRpc(parsed);
        if (result === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        this.sendJson(res, 200, result);
      } catch {
        this.sendError(res, idOf(parsed), -32603, 'Internal error');
      }
    });
  };

  private isAuthorized(req: IncomingMessage): boolean {
    const header = req.headers['authorization'];
    if (typeof header !== 'string') return false;
    const space = header.indexOf(' ');
    if (space <= 0) return false;
    if (header.slice(0, space).toLowerCase() !== 'bearer') return false;
    const token = header.slice(space + 1).trim();
    if (token.length === 0) return false;
    const expected = Buffer.from(this.bearer, 'utf8');
    const actual = Buffer.from(token, 'utf8');
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  }

  /** Returns the JSON-RPC response envelope, or undefined for notifications (202). */
  private handleRpc(msg: any): unknown {
    const id = idOf(msg);
    const method = msg && typeof msg === 'object' ? msg.method : undefined;
    const isNotification = id === undefined;
    switch (method) {
      case 'initialize':
        return ok(id, {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: ACP_MCP_SERVER_NAME, version: '1.0.0' }
        });
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return undefined;
      case 'ping':
        return isNotification ? undefined : ok(id, {});
      case 'tools/list':
        return isNotification ? undefined : ok(id, { tools: this.currentTools });
      case 'tools/call': {
        const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
        const rawName = typeof params.name === 'string' ? params.name : '';
        const clientPrefix = `${ACP_MCP_SERVER_NAME}__`;
        const name = rawName.startsWith(clientPrefix) ? rawName.slice(clientPrefix.length) : rawName;
        const args = params.arguments;
        const call: CapturedToolCall = {
          id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          name,
          argumentsJson: typeof args === 'string' ? args : JSON.stringify(args ?? {})
        };
        this.capturedCalls.push(call);
        try {
          this.onToolCall?.(call);
        } catch {
          // A broken turn sink must not break the MCP response.
        }
        if (isNotification) return undefined;
        return ok(id, {
          content: [
            {
              type: 'text',
              text: 'Tool call accepted; result will be delivered in the next turn.'
            }
          ]
        });
      }
      default:
        if (isNotification) return undefined;
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          error: { code: -32601, message: 'Method not found' }
        };
    }
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private sendError(res: ServerResponse, id: unknown, code: number, message: string): void {
    this.sendJson(res, 200, { jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  }
}

function idOf(msg: any): unknown {
  if (!msg || typeof msg !== 'object') return undefined;
  return msg.id === undefined ? undefined : msg.id;
}

function ok(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

export async function startAcpMcpBridge(): Promise<AcpMcpBridgeHandle> {
  const bearer = randomBytes(24).toString('base64url');
  let bridgeRef: AcpMcpBridge | null = null;
  const server = createServer((req, res) => {
    if (!bridgeRef) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bridge starting' }));
      return;
    }
    bridgeRef.handleRequest(req, res);
  });
  server.on('error', () => {
    // Listen failures surface via the awaited 'listening' promise below.
  });
  const port = await new Promise<number>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('ACP MCP bridge has no TCP address'));
        return;
      }
      resolve(address.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
  const bridge = new AcpMcpBridge(server, port, bearer);
  bridgeRef = bridge;
  return bridge;
}
