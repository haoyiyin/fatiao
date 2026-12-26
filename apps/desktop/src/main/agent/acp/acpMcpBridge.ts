/**
 * acpMcpBridge.ts — per-session ephemeral loopback HTTP MCP server.
 *
 * Each pooled ACP session gets its own bridge on `127.0.0.1:<ephemeral>`
 * serving Streamable-HTTP style JSON-RPC 2.0 at `/mcp`. It exposes the
 * OpenAI client's function tools to the `agy` agent as eager MCP tools with
 * `_meta: { 'antigravity/alwaysLoad': true }` and captures every `tools/call`
 * the agent makes. By default a call is answered immediately and handed back
 * to the OpenAI client as a `tool_calls` delta; with `beginTurn(..., { suspend:
 * true })` the HTTP response is held open until `resolveToolCall` /
 * `rejectToolCall` settles it.
 *
 * Auth: a random 24-byte base64url bearer secret, verified with
 * `crypto.timingSafeEqual`. Loopback-only bind; zero top-level electron.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  ACP_ALWAYS_LOAD_META_KEY,
  ACP_TOOL_TOKEN_BUDGET,
  computeAgyToolName,
  fitMcpTools,
  prepareToolSchemaForAgy
} from './acpToolBudget.js';
import {
  DEFAULT_ACP_SLASH_COMMANDS,
  restoreAcpSlashCommands
} from './acpSlashCommands.js';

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
  _meta?: Record<string, unknown>;
};

export type McpToolResultPayload = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export type BeginTurnOptions = {
  /** When true, hold HTTP `tools/call` responses open until resolved/rejected. Default false. */
  suspend?: boolean;
};

export interface AcpMcpBridgeHandle {
  readonly url: string;
  readonly eventsUrl: string;
  readonly bearer: string;
  setTools(tools: OpenAIToolDef[]): void;
  setSlashCommands?(commands: Iterable<string>): void;
  getRegisteredToolNames(): string[];
  getToolsRevision(): number;
  getLastListedRevision(): number;
  hasEventSubscribers(): boolean;
  waitForToolsListSync(minRevision: number, timeoutMs?: number): Promise<boolean>;
  notifyToolsChanged(): void;
  beginTurn(onToolCall?: (tc: CapturedToolCall) => void, opts?: BeginTurnOptions): void;
  takeCapturedToolCalls(): CapturedToolCall[];
  resolveToolCall(callId: string, result: McpToolResultPayload): boolean;
  rejectToolCall(callId: string, message: string, opts?: { asToolError?: boolean }): boolean;
  rejectAllPendingToolCalls(message: string): number;
  hasPendingToolCalls(): boolean;
  pendingToolCallIds(): string[];
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SUSPENDED = Symbol('acp-mcp-suspended');
const MAX_AGY_TOOL_NAME_LEN = Math.max(12, 64 - (`mcp_${ACP_MCP_SERVER_NAME}_`).length);

function defaultInputSchema(): Record<string, unknown> {
  return { type: 'object', properties: {} };
}

function isPlainObject(v: unknown): v is Record<string, any> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

type PendingToolCall = {
  res: ServerResponse;
  rpcId: unknown;
  settled: boolean;
};

type ToolSummaryFlags = {
  declaredToolSummary: boolean;
  requiredToolSummary: boolean;
};

type ToolListWaiter = {
  minRevision: number;
  resolve: (ok: boolean) => void;
  timer: NodeJS.Timeout;
};

class AcpMcpBridge implements AcpMcpBridgeHandle {
  readonly url: string;
  readonly eventsUrl: string;
  readonly bearer: string;

  private readonly server: Server;
  private currentTools: McpToolDef[] = [];
  private agyNameToClientName = new Map<string, string>();
  private clientToolMeta = new Map<string, ToolSummaryFlags>();
  private capturedCalls: CapturedToolCall[] = [];
  private slashCommands: string[] = [...DEFAULT_ACP_SLASH_COMMANDS];
  private onToolCall: ((tc: CapturedToolCall) => void) | undefined;
  private suspendMode = false;
  private pendingCalls = new Map<string, PendingToolCall>();
  private toolsRevision = 0;
  private lastListedRevision = 0;
  private lastToolsSignature = JSON.stringify({ tools: [], map: [] });
  private initializedOnce = false;
  private sseClients = new Set<ServerResponse>();
  private listWaiters = new Set<ToolListWaiter>();
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(server: Server, port: number, bearer: string) {
    this.server = server;
    this.bearer = bearer;
    this.url = `http://127.0.0.1:${port}/mcp`;
    this.eventsUrl = `http://127.0.0.1:${port}/events`;
  }

  setTools(tools: OpenAIToolDef[]): void {
    const agyNameToClientName = new Map<string, string>();
    const clientToolMeta = new Map<string, ToolSummaryFlags>();
    const usedAgyNames = new Map<string, string>();
    const rawTools: McpToolDef[] = [];

    for (const tool of tools ?? []) {
      const fn = tool?.function;
      if (!fn || typeof fn.name !== 'string' || fn.name.trim().length === 0) continue;
      const clientName = fn.name;
      const baseName = computeAgyToolName(ACP_MCP_SERVER_NAME, clientName);
      let agyName = baseName;
      let suffix = 2;
      while (usedAgyNames.has(agyName) && usedAgyNames.get(agyName) !== clientName) {
        const tag = `_${suffix}`;
        suffix += 1;
        agyName = `${baseName.slice(0, Math.max(0, MAX_AGY_TOOL_NAME_LEN - tag.length))}${tag}`;
      }
      usedAgyNames.set(agyName, clientName);
      agyNameToClientName.set(agyName, clientName);

      const inputSchema =
        fn.parameters && typeof fn.parameters === 'object' && !Array.isArray(fn.parameters)
          ? fn.parameters
          : defaultInputSchema();
      const prepared = prepareToolSchemaForAgy(inputSchema);
      clientToolMeta.set(clientName, {
        declaredToolSummary: prepared.declaredToolSummary,
        requiredToolSummary: prepared.requiredToolSummary
      });

      rawTools.push({
        name: agyName,
        description: typeof fn.description === 'string' ? fn.description : '',
        inputSchema: prepared.schema,
        _meta: { [ACP_ALWAYS_LOAD_META_KEY]: true }
      });
    }

    this.agyNameToClientName = agyNameToClientName;
    this.clientToolMeta = clientToolMeta;
    this.currentTools = fitMcpTools(rawTools, ACP_TOOL_TOKEN_BUDGET);
    const nextSignature = JSON.stringify({
      tools: this.currentTools,
      map: [...this.agyNameToClientName.entries()]
    });
    if (nextSignature !== this.lastToolsSignature) {
      this.lastToolsSignature = nextSignature;
      this.toolsRevision += 1;
      if (this.initializedOnce) {
        this.broadcastSseEvent({ event: 'tools_changed', revision: this.toolsRevision });
      }
    }
  }

  getToolsRevision(): number {
    return this.toolsRevision;
  }

  getLastListedRevision(): number {
    return this.lastListedRevision;
  }

  hasEventSubscribers(): boolean {
    return this.sseClients.size > 0;
  }

  notifyToolsChanged(): void {
    this.broadcastSseEvent({ event: 'tools_changed', revision: this.toolsRevision });
  }

  waitForToolsListSync(minRevision: number, timeoutMs = 3000): Promise<boolean> {
    if (minRevision <= this.lastListedRevision) return Promise.resolve(true);
    if (this.closed || timeoutMs <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const waiter: ToolListWaiter = {
        minRevision,
        resolve: (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(waiter.timer);
          this.listWaiters.delete(waiter);
          resolve(ok);
        },
        timer: setTimeout(() => {
          waiter.resolve(false);
        }, timeoutMs)
      };
      waiter.timer.unref?.();
      this.listWaiters.add(waiter);
    });
  }

  private flushListWaiters(): void {
    for (const waiter of [...this.listWaiters]) {
      if (waiter.minRevision <= this.lastListedRevision) {
        waiter.resolve(true);
      }
    }
  }

  private writeSseEvent(res: ServerResponse, payload: unknown): boolean {
    if (res.writableEnded || res.destroyed) {
      this.sseClients.delete(res);
      return false;
    }
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      return true;
    } catch {
      this.sseClients.delete(res);
      try {
        res.destroy();
      } catch {
        // already gone
      }
      return false;
    }
  }

  private broadcastSseEvent(payload: unknown): void {
    for (const res of [...this.sseClients]) {
      if (!this.writeSseEvent(res, payload)) this.sseClients.delete(res);
    }
  }

  setSlashCommands(commands: Iterable<string>): void {
    const next: string[] = [];
    for (const command of commands) {
      if (typeof command === 'string' && command.length > 0) next.push(command);
    }
    this.slashCommands = next;
  }

  getRegisteredToolNames(): string[] {
    const names = new Set<string>();
    for (const [agyName, clientName] of this.agyNameToClientName) {
      names.add(clientName);
      names.add(agyName);
      names.add(`${ACP_MCP_SERVER_NAME}__${clientName}`);
      names.add(`${ACP_MCP_SERVER_NAME}__${agyName}`);
      names.add(`mcp_${ACP_MCP_SERVER_NAME}_${agyName}`);
    }
    for (const tool of this.currentTools) {
      names.add(tool.name);
      names.add(`mcp_${ACP_MCP_SERVER_NAME}_${tool.name}`);
    }
    return [...names];
  }

  beginTurn(
    onToolCall?: (tc: CapturedToolCall) => void,
    opts?: BeginTurnOptions
  ): void {
    this.capturedCalls = [];
    this.onToolCall = onToolCall;
    this.suspendMode = opts?.suspend === true;
    // Pending suspended HTTP calls stay alive across beginTurn calls: a new
    // turn attaching its sink must never kill calls the bridge is holding.
  }

  takeCapturedToolCalls(): CapturedToolCall[] {
    const calls = this.capturedCalls;
    this.capturedCalls = [];
    return calls;
  }

  resolveToolCall(callId: string, result: McpToolResultPayload): boolean {
    const entry = this.pendingCalls.get(callId);
    if (!entry || entry.settled) return false;
    entry.settled = true;
    this.pendingCalls.delete(callId);
    this.sendJson(entry.res, 200, {
      jsonrpc: '2.0',
      id: entry.rpcId ?? null,
      result
    });
    return true;
  }

  rejectToolCall(
    callId: string,
    message: string,
    opts?: { asToolError?: boolean }
  ): boolean {
    const entry = this.pendingCalls.get(callId);
    if (!entry || entry.settled) return false;
    entry.settled = true;
    this.pendingCalls.delete(callId);
    if (opts?.asToolError) {
      this.sendJson(entry.res, 200, {
        jsonrpc: '2.0',
        id: entry.rpcId ?? null,
        result: {
          content: [{ type: 'text', text: message }],
          isError: true
        }
      });
    } else {
      this.sendJson(entry.res, 200, {
        jsonrpc: '2.0',
        id: entry.rpcId ?? null,
        error: { code: -32603, message }
      });
    }
    return true;
  }

  rejectAllPendingToolCalls(message: string): number {
    const ids = [...this.pendingCalls.keys()];
    let count = 0;
    for (const callId of ids) {
      if (this.rejectToolCall(callId, message, { asToolError: true })) count += 1;
    }
    return count;
  }

  hasPendingToolCalls(): boolean {
    return this.pendingCalls.size > 0;
  }

  pendingToolCallIds(): string[] {
    return [...this.pendingCalls.keys()];
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    for (const waiter of [...this.listWaiters]) {
      waiter.resolve(false);
    }
    this.listWaiters.clear();
    for (const res of [...this.sseClients]) {
      try {
        if (!res.writableEnded) res.end();
        res.destroy();
      } catch {
        // already gone
      }
    }
    this.sseClients.clear();
    try {
      this.rejectAllPendingToolCalls('ACP MCP bridge closed');
    } catch {
      // Best-effort flush before closing the listener.
    }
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
    if (pathname === '/events') {
      if (!this.isAuthorized(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
        res.writeHead(405, { 'content-type': 'application/json', allow: 'GET' });
        res.end(JSON.stringify({ error: 'method not allowed' }));
        return;
      }
      this.handleEventsRequest(req, res);
      return;
    }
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
          const hasSuspendedCall =
            this.suspendMode &&
            parsed.some(
              (item) =>
                item &&
                typeof item === 'object' &&
                item.method === 'tools/call' &&
                idOf(item) !== undefined
            );
          if (hasSuspendedCall && parsed.length > 1) {
            this.sendJson(res, 200, {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32600,
                message: 'Batch containing tools/call is not supported while suspended'
              }
            });
            return;
          }
          // JSON-RPC batch: answer each element, concatenated responses.
          const results: unknown[] = [];
          for (const item of parsed) {
            const r = this.handleRpc(item, res);
            if (r === SUSPENDED) return;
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
        const result = this.handleRpc(parsed, res);
        if (result === SUSPENDED) return;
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

  private handleEventsRequest(req: IncomingMessage, res: ServerResponse): void {
    req.socket?.setTimeout(0);
    res.setTimeout?.(0);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive'
    });
    res.write(': ready\n\n');
    this.sseClients.add(res);
    const cleanup = (): void => {
      this.sseClients.delete(res);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    if (this.initializedOnce && this.toolsRevision > this.lastListedRevision) {
      this.writeSseEvent(res, { event: 'tools_changed', revision: this.toolsRevision });
    }
  }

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
  private handleRpc(msg: any, res?: ServerResponse): unknown {
    const id = idOf(msg);
    const method = msg && typeof msg === 'object' ? msg.method : undefined;
    const isNotification = id === undefined;
    switch (method) {
      case 'initialize': {
        this.initializedOnce = true;
        const requested =
          msg.params && typeof msg.params === 'object' ? msg.params.protocolVersion : undefined;
        const protocolVersion =
          typeof requested === 'string' && requested.length > 0 ? requested : '2025-03-26';
        return ok(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: ACP_MCP_SERVER_NAME, version: '1.0.0' }
        });
      }
      case 'notifications/initialized':
        return undefined;
      case 'notifications/cancelled': {
        const requestId =
          msg?.params && typeof msg.params === 'object' ? msg.params.requestId : undefined;
        if (requestId !== undefined) {
          for (const [callId, entry] of [...this.pendingCalls]) {
            if (entry.settled || entry.rpcId !== requestId) continue;
            entry.settled = true;
            this.pendingCalls.delete(callId);
            if (!entry.res.writableEnded) {
              this.sendJson(entry.res, 200, {
                jsonrpc: '2.0',
                id: entry.rpcId ?? null,
                error: { code: -32800, message: 'Request cancelled' }
              });
            }
          }
        }
        return undefined;
      }
      case 'ping':
        return isNotification ? undefined : ok(id, {});
      case 'tools/list': {
        this.initializedOnce = true;
        const servedRevision = this.toolsRevision;
        this.lastListedRevision = Math.max(this.lastListedRevision, servedRevision);
        this.flushListWaiters();
        return isNotification ? undefined : ok(id, { tools: this.currentTools });
      }
      case 'tools/call': {
        const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
        const rawName = typeof params.name === 'string' ? params.name : '';
        const eagerPrefix = `mcp_${ACP_MCP_SERVER_NAME}_`;
        const clientPrefix = `${ACP_MCP_SERVER_NAME}__`;
        let stripped = rawName;
        if (stripped.startsWith(eagerPrefix)) stripped = stripped.slice(eagerPrefix.length);
        else if (stripped.startsWith(clientPrefix)) stripped = stripped.slice(clientPrefix.length);
        const clientName = this.agyNameToClientName.get(stripped) ?? stripped;

        const meta = this.clientToolMeta.get(clientName);
        const rawArgs = params.arguments;
        let args = rawArgs;
        if (isPlainObject(rawArgs)) {
          if (!meta?.declaredToolSummary && Object.prototype.hasOwnProperty.call(rawArgs, 'toolSummary')) {
            const { toolSummary: _drop, ...rest } = rawArgs;
            args = rest;
          }
          if (
            meta?.requiredToolSummary &&
            isPlainObject(args) &&
            !Object.prototype.hasOwnProperty.call(args, 'toolSummary')
          ) {
            args = { ...args, toolSummary: clientName };
          }
        }
        args = restoreAcpSlashCommands(args, this.slashCommands);
        const call: CapturedToolCall = {
          id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          name: clientName,
          argumentsJson:
            typeof args === 'string' ? args : JSON.stringify(args ?? {})
        };

        if (this.suspendMode && !isNotification && res) {
          const entry: PendingToolCall = { res, rpcId: id, settled: false };
          this.pendingCalls.set(call.id, entry);
          res.once('close', () => {
            if (entry.settled) return;
            entry.settled = true;
            if (this.pendingCalls.get(call.id) === entry) {
              this.pendingCalls.delete(call.id);
            }
          });
          this.capturedCalls.push(call);
          try {
            this.onToolCall?.(call);
          } catch {
            // A broken turn sink must not break the MCP response.
          }
          return SUSPENDED;
        }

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
  // Held tools/call HTTP responses must never be closed by Node's default
  // request/connection timeouts.
  server.requestTimeout = 0;
  server.timeout = 0;
  server.headersTimeout = 60_000;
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
