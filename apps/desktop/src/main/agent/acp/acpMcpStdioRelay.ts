/**
 * acpMcpStdioRelay.ts — generates a self-contained CommonJS stdio-to-HTTP MCP
 * relay (`.agents/mcp-stdio-relay.cjs`) and the ACP stdio `mcpServers`
 * descriptor that launches it via `process.execPath` under
 * `ELECTRON_RUN_AS_NODE=1`.
 *
 * The ACP server speaks NDJSON JSON-RPC on the relay's stdin/stdout and listens
 * for server-initiated `notifications/tools/list_changed` on stdout. The relay
 * forwards each stdin JSON line concurrently to the per-session loopback HTTP
 * MCP bridge (`/mcp`) and subscribes to its SSE `/events` stream so catalog
 * changes can be re-emitted as JSON-RPC notifications.
 *
 * No electron imports: this module is transitively bundled into agentWorker.js.
 * The generated script reads all URLs and the bearer secret exclusively from
 * env vars and never writes secrets to disk.
 */
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const ACP_MCP_STDIO_RELAY_FILENAME = 'mcp-stdio-relay.cjs';

export type AcpMcpStdioEnvEntry = {
  name: string;
  value: string;
};

export type AcpMcpStdioServerConfig = {
  name: string;
  command: string;
  args: string[];
  env: AcpMcpStdioEnvEntry[];
};

export type WriteAcpMcpStdioRelayOptions = {
  platform?: NodeJS.Platform;
};

export type BuildAcpMcpStdioServerConfigOptions = {
  serverName?: string; // defaults to 'fatiao_client_tools'
  relayPath: string;
  mcpUrl: string;
  eventsUrl: string;
  bearer: string;
  execPath?: string; // defaults to process.execPath
};

export function buildAcpMcpStdioRelayScript(): string {
  return String.raw`'use strict';

const http = require('node:http');
const readline = require('node:readline');

const MCP_URL = process.env.FATIAO_MCP_URL || '';
const EVENTS_URL = process.env.FATIAO_MCP_EVENTS_URL || '';
const BEARER = process.env.FATIAO_MCP_BEARER || '';

const SSE_BACKOFF_MS = [100, 200, 500, 1000];

let closing = false;
let sseReq = null;
let sseReconnectTimer = null;
let sseBackoffIndex = 0;
const activePosts = new Set();

const stdoutQueue = [];
let stdoutWriting = false;

function shutdown() {
  if (closing) return;
  closing = true;
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (sseReq) {
    try { sseReq.destroy(); } catch (_) { /* ignore */ }
    sseReq = null;
  }
  for (const req of activePosts) {
    try { req.destroy(); } catch (_) { /* ignore */ }
  }
  activePosts.clear();
  process.exit(0);
}

process.stdout.on('error', function () {
  shutdown();
});

function flushStdout() {
  if (stdoutWriting || closing) return;
  while (stdoutQueue.length > 0) {
    const line = stdoutQueue.shift();
    let ok = true;
    try {
      ok = process.stdout.write(line);
    } catch (_) {
      shutdown();
      return;
    }
    if (!ok) {
      stdoutWriting = true;
      process.stdout.once('drain', function () {
        stdoutWriting = false;
        flushStdout();
      });
      return;
    }
  }
}

function writeLine(line) {
  if (closing) return;
  stdoutQueue.push(line);
  flushStdout();
}

function handleSseFrame(frame) {
  const lines = frame.split(/\r?\n/);
  const dataLines = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length === 0) continue;
    if (line.charAt(0) === ':') continue;
    const colon = line.indexOf(':');
    let field = line;
    let value = '';
    if (colon >= 0) {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.charAt(0) === ' ') value = value.slice(1);
    }
    if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0) return;
  const data = dataLines.join('\n');
  let ev;
  try {
    ev = JSON.parse(data);
  } catch (_) {
    return;
  }
  if (ev && ev.event === 'tools_changed') {
    writeLine(JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed'
    }) + '\n');
  }
}

function scheduleSseReconnect() {
  if (closing || sseReconnectTimer) return;
  const delay = SSE_BACKOFF_MS[Math.min(sseBackoffIndex, SSE_BACKOFF_MS.length - 1)];
  sseBackoffIndex = Math.min(sseBackoffIndex + 1, SSE_BACKOFF_MS.length - 1);
  sseReconnectTimer = setTimeout(function () {
    sseReconnectTimer = null;
    if (!closing) connectSse();
  }, delay);
}

function connectSse() {
  if (closing) return;
  let req;
  try {
    req = http.request(EVENTS_URL, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + BEARER,
        Accept: 'text/event-stream'
      },
      timeout: 0
    });
  } catch (_) {
    scheduleSseReconnect();
    return;
  }
  sseReq = req;
  if (typeof req.setTimeout === 'function') req.setTimeout(0);
  req.on('socket', function (s) {
    if (s && typeof s.setTimeout === 'function') s.setTimeout(0);
  });
  req.on('error', function () {
    if (sseReq === req) sseReq = null;
    scheduleSseReconnect();
  });
  req.on('response', function (res) {
    if (closing) {
      try { res.destroy(); } catch (_) { /* ignore */ }
      return;
    }
    if (res.statusCode !== 200) {
      res.on('error', function () {});
      try { res.resume(); } catch (_) { /* ignore */ }
      if (sseReq === req) sseReq = null;
      scheduleSseReconnect();
      return;
    }
    sseBackoffIndex = 0;
    if (typeof res.setTimeout === 'function') res.setTimeout(0);
    res.setEncoding('utf8');
    let buf = '';
    let ended = false;
    function onEnd() {
      if (ended) return;
      ended = true;
      if (sseReq === req) sseReq = null;
      scheduleSseReconnect();
    }
    res.on('data', function (chunk) {
      buf += chunk;
      for (;;) {
        const lf = buf.indexOf('\n\n');
        const crlf = buf.indexOf('\r\n\r\n');
        let idx = -1;
        let sepLen = 0;
        if (lf >= 0 && (crlf < 0 || lf < crlf)) {
          idx = lf;
          sepLen = 2;
        } else if (crlf >= 0) {
          idx = crlf;
          sepLen = 4;
        }
        if (idx < 0) break;
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + sepLen);
        handleSseFrame(frame);
      }
    });
    res.on('end', onEnd);
    res.on('close', onEnd);
    res.on('error', onEnd);
  });
  req.end();
}

function hasRequestId(parsed) {
  return (
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    Object.prototype.hasOwnProperty.call(parsed, 'id') &&
    parsed.id !== undefined &&
    parsed.id !== null
  );
}

function emitRpcError(parsed, message) {
  if (!hasRequestId(parsed)) return;
  writeLine(JSON.stringify({
    jsonrpc: '2.0',
    id: parsed.id,
    error: {
      code: -32603,
      message: message || 'MCP relay error'
    }
  }) + '\n');
}

function forwardToMcp(parsed) {
  let body;
  try {
    body = Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch (_) {
    return;
  }
  let req;
  try {
    req = http.request(MCP_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + BEARER,
        'Content-Type': 'application/json',
        'Content-Length': String(body.length)
      },
      timeout: 0
    });
  } catch (err) {
    emitRpcError(parsed, 'MCP relay request failed: ' + (err && err.message ? err.message : String(err)));
    return;
  }
  activePosts.add(req);
  if (typeof req.setTimeout === 'function') req.setTimeout(0);
  req.on('socket', function (s) {
    if (s && typeof s.setTimeout === 'function') s.setTimeout(0);
  });

  let settled = false;
  function cleanup() {
    if (settled) return;
    settled = true;
    activePosts.delete(req);
  }

  req.on('error', function (err) {
    if (settled) return;
    cleanup();
    if (closing) return;
    emitRpcError(parsed, 'MCP relay request error: ' + (err && err.message ? err.message : String(err)));
  });

  req.on('response', function (res) {
    if (typeof res.setTimeout === 'function') res.setTimeout(0);
    res.setEncoding('utf8');
    let responseBody = '';

    res.on('data', function (chunk) {
      responseBody += chunk;
    });
    res.on('error', function (err) {
      if (settled) return;
      cleanup();
      if (!closing) {
        emitRpcError(parsed, 'MCP relay response error: ' + (err && err.message ? err.message : String(err)));
      }
    });
    res.on('end', function () {
      if (settled) return;
      cleanup();
      if (closing) return;
      const status = res.statusCode || 0;
      const trimmed = responseBody.trim();
      if (status < 200 || status >= 300) {
        emitRpcError(parsed, 'MCP bridge returned HTTP ' + status + (trimmed ? ': ' + trimmed : ''));
        return;
      }
      if (status === 202 || trimmed.length === 0) return;
      writeLine(trimmed + '\n');
    });
    res.on('close', function () {
      if (settled) return;
      if (res.complete) return;
      cleanup();
      if (!closing) emitRpcError(parsed, 'MCP bridge connection closed');
    });
  });

  req.end(body);
}

let rl;
try {
  rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });
} catch (_) {
  shutdown();
}

if (rl) {
  rl.on('line', function (line) {
    if (closing) return;
    const trimmed = String(line).trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (_) {
      return;
    }
    if (parsed === null || typeof parsed !== 'object') return;
    forwardToMcp(parsed);
  });
  rl.on('close', function () {
    shutdown();
  });
}

process.stdin.on('end', function () {
  shutdown();
});
process.on('SIGTERM', function () {
  shutdown();
});
process.on('SIGINT', function () {
  shutdown();
});

connectSse();
`;
}

async function writeFileAtomicIfChanged(
  filePath: string,
  content: string,
  mode: number,
  platform: NodeJS.Platform
): Promise<void> {
  try {
    const existing = await readFile(filePath, 'utf8');
    if (existing === content) return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') throw error;
  }

  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', mode, flag: 'wx' });
    if (platform !== 'win32') {
      await chmod(tempPath, mode);
    }
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

export async function writeAcpMcpStdioRelayScript(
  cwd: string,
  opts?: WriteAcpMcpStdioRelayOptions
): Promise<string> {
  const platform = opts?.platform ?? process.platform;
  const agentsDir = join(resolve(cwd), '.agents');
  await mkdir(agentsDir, { recursive: true, mode: 0o700 });
  const relayPath = join(agentsDir, ACP_MCP_STDIO_RELAY_FILENAME);
  const mode = platform === 'win32' ? 0o600 : 0o700;
  await writeFileAtomicIfChanged(relayPath, buildAcpMcpStdioRelayScript(), mode, platform);
  return relayPath;
}

function requireNonEmptyString(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`buildAcpMcpStdioServerConfig: ${field} must be a non-empty string`);
  }
  return value;
}

export function buildAcpMcpStdioServerConfig(
  opts: BuildAcpMcpStdioServerConfigOptions
): AcpMcpStdioServerConfig {
  if (!opts || typeof opts !== 'object') {
    throw new Error('buildAcpMcpStdioServerConfig: options are required');
  }
  const relayPath = requireNonEmptyString('relayPath', opts.relayPath);
  const mcpUrl = requireNonEmptyString('mcpUrl', opts.mcpUrl);
  const eventsUrl = requireNonEmptyString('eventsUrl', opts.eventsUrl);
  const bearer = requireNonEmptyString('bearer', opts.bearer);
  return {
    name: opts.serverName || 'fatiao_client_tools',
    command: opts.execPath || process.execPath,
    args: [relayPath],
    env: [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'FATIAO_MCP_URL', value: mcpUrl },
      { name: 'FATIAO_MCP_EVENTS_URL', value: eventsUrl },
      { name: 'FATIAO_MCP_BEARER', value: bearer }
    ]
  };
}
