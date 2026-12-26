#!/usr/bin/env node
/**
 * acpSessionPool.selfcheck — multi-session isolated Antigravity (`agy acp`) pool gate.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/acp/acpSessionPool.selfcheck.mjs
 *
 * Pure ESM JavaScript (zero TS syntax). Spawns a real temp Node fake-`agy`
 * through `process.execPath` + `argsOverride`, speaking line-delimited ACP
 * JSON-RPC 2.0 on stdio and real HTTP MCP `tools/list` + `tools/call` against
 * the per-session loopback bridge. Covers: env allowlist stripping, parallel
 * cross-session isolation (distinct pids/cwds, zero cross-talk), same-session
 * serialization with delta-sync, history-divergence full replay, MCP tool
 * calling behind the permission guard (built-in denied, client tool allowed,
 * `session/cancel` fired), non-streaming JSON, pool-cap LRU eviction +
 * busy-exhaustion 503, ephemeral auto-cleanup, and dispose teardown with a
 * clean process exit (zero hanging handles).
 */
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAcpSessionPool, extractFatiaoSessionKey, buildPromptText, inferModelWindowTokens, TOOL_HISTORY_REPLAY_INSTRUCTION, ACP_TOOL_CATALOG_REFRESH_PROMPT } from './acpSessionPool.ts';
import { AcpStdioClient, buildIsolatedAcpEnv } from './acpClient.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Fake `agy`: a real temp Node script speaking ACP JSON-RPC 2.0 on stdio.
// Behaviour switches on markers inside the prompt text it receives (the pool
// formats history into `session/prompt` prompt parts):
//   - contains "MCP_TOOL_MARK"   -> permission flow + tools/list + tools/call
//   - contains "SLOW_MARK"       -> ~600ms turn with one chunk every ~150ms
//   - contains "STREAM_DELAY_MARK" -> think-1, 350ms, part-1, 350ms, part-2
//   - contains "STREAM_ERR_MARK" -> immediate JSON-RPC 429 rate-limit error
//   - contains "TOKEN:A" / "TOKEN:B" -> echoes that token back (cross-talk probe)
// Every RPC the fake receives is appended to AGY_LOG file lines so the test
// can assert on session/new counts, delta-vs-full prompt text and the
// session/cancel notification without any test-only hooks in the pool.
// ---------------------------------------------------------------------------
const FAKE_AGY_SCRIPT = String.raw`
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import process from 'node:process';

const logPath = process.env.AGY_LOG || '';
function log(line) {
  if (!logPath) return;
  try { appendFileSync(logPath, line + '\n'); } catch { /* ignore */ }
}
const agyLogArgs = process.argv.slice(2);
const agyLogFileIdx = agyLogArgs.indexOf('--log-file');
const agyLogFilePath =
  agyLogFileIdx >= 0 && typeof agyLogArgs[agyLogFileIdx + 1] === 'string'
    ? agyLogArgs[agyLogFileIdx + 1]
    : '';
function appendAgyLogLine(line) {
  if (!agyLogFilePath) return;
  try { appendFileSync(agyLogFilePath, line + '\n'); } catch { /* ignore */ }
}
function rateLimitRetryLine(attempt) {
  return 'I1226 03:19:39.354574     395 machine_generate.go:599] Run: attempt ' + attempt +
    ' failed (transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).), retrying in ' + (attempt * 4) + 's';
}
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function respond(id, result) { send({ jsonrpc: '2.0', id, result }); }
function rpcError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
function update(sessionUpdate, content) {
  send({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: 'fake-session', update: { sessionUpdate, content: { type: 'text', text: content } } }
  });
}
function toolCallUpdate(sessionUpdate, toolCallId, extra) {
  send({
    jsonrpc: '2.0', method: 'session/update',
    params: {
      sessionId: currentSessionId || 'fake-session',
      update: { sessionUpdate, toolCallId, ...(extra && typeof extra === 'object' ? extra : {}) }
    }
  });
}
function requestPermission(id, toolCall) {
  send({
    jsonrpc: '2.0', id, method: 'session/request_permission',
    params: {
      toolCall,
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' }
      ]
    }
  });
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function httpPostJson(url, bearer, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = JSON.stringify(body);
    const req = createServer.Request || null;
    void req;
    import('node:http').then(({ request }) => {
      const r = request({
        hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bearer, 'content-length': Buffer.byteLength(payload) }
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve(data); } });
      });
      r.on('error', reject);
      r.end(payload);
    }).catch(reject);
  });
}

function usageUpdate(fields) {
  send({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: currentSessionId || 'fake-session', update: { sessionUpdate: 'usage_update', ...fields } }
  });
}
function toolTextFromResponse(res) {
  const content = res && res.result && Array.isArray(res.result.content) ? res.result.content : [];
  const text = content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('');
  const isError = Boolean(res && res.result && res.result.isError);
  const error = res && res.error ? String(res.error.message || '') : '';
  return { text, isError, error };
}
function envArrayToObject(envList) {
  const out = {};
  if (!Array.isArray(envList)) return out;
  for (const item of envList) {
    if (item && typeof item === 'object' && typeof item.name === 'string') {
      out[item.name] = typeof item.value === 'string' ? item.value : String(item.value ?? '');
    }
  }
  return out;
}

function mcpServerInfo() {
  const server = mcpServers[0];
  if (!server) return null;
  if (typeof server.command === 'string') {
    const env = envArrayToObject(server.env);
    return {
      kind: 'stdio',
      command: server.command,
      args: Array.isArray(server.args) ? server.args : [],
      env,
      url: env.FATIAO_MCP_URL || '',
      eventsUrl: env.FATIAO_MCP_EVENTS_URL || '',
      bearer: env.FATIAO_MCP_BEARER || ''
    };
  }
  const headers = server.headers && typeof server.headers === 'object' ? server.headers : {};
  const authHeader = headers.Authorization ?? headers.authorization ?? '';
  const bearer = typeof authHeader === 'string'
    ? authHeader.replace(/^Bearer\s+/i, '')
    : '';
  return { kind: 'http', url: server.url, bearer };
}

let mcpServers = [];
let relayChild = null;
let relayLineReader = null;
let relaySeq = 7000;
let relayPending = new Map();
let liveListedTools = [];
let liveRefreshInFlight = false;
let liveRefreshQueued = false;

function closeRelayChild() {
  const child = relayChild;
  relayChild = null;
  if (relayLineReader) {
    try { relayLineReader.close(); } catch { /* ignore */ }
    relayLineReader = null;
  }
  const pending = relayPending;
  relayPending = new Map();
  for (const [id, item] of pending) {
    try {
      item.resolve({ jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP relay closed' } });
    } catch { /* ignore */ }
  }
  if (child) {
    try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch { /* ignore */ }
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
}

function relayPost(body) {
  return new Promise((resolve) => {
    const child = relayChild;
    if (!child || child.killed || !child.stdin || child.stdin.destroyed) {
      resolve({
        jsonrpc: '2.0',
        id: body && body.id !== undefined ? body.id : null,
        error: { code: -32000, message: 'MCP relay not running' }
      });
      return;
    }
    let id = body && body.id !== undefined && body.id !== null ? body.id : ++relaySeq;
    if (relayPending.has(id)) id = ++relaySeq;
    let payload;
    try {
      payload = { ...(body && typeof body === 'object' ? body : {}), id };
    } catch {
      resolve({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
      return;
    }
    relayPending.set(id, { resolve, child });
    try {
      child.stdin.write(JSON.stringify(payload) + '\n');
    } catch (err) {
      relayPending.delete(id);
      resolve({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: String(err && err.message ? err.message : err) }
      });
    }
  });
}

function relayNotify(method, params) {
  const child = relayChild;
  if (!child || child.killed || !child.stdin || child.stdin.destroyed) return;
  try {
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\n'
    );
  } catch { /* ignore */ }
}

async function mcpRequest(body) {
  const mcp = mcpServerInfo();
  if (!mcp) throw new Error('No MCP server configured');
  if (mcp.kind === 'stdio') return relayPost(body);
  return httpPostJson(mcp.url, mcp.bearer, body);
}

async function refreshLiveTools() {
  if (liveRefreshInFlight) {
    liveRefreshQueued = true;
    return;
  }
  liveRefreshInFlight = true;
  try {
    const listRes = await mcpRequest({
      jsonrpc: '2.0', id: ++relaySeq, method: 'tools/list', params: {}
    });
    const tools = Array.isArray(listRes?.result?.tools) ? listRes.result.tools : [];
    liveListedTools = tools
      .map((t) => (t && typeof t.name === 'string' ? t.name : ''))
      .filter((n) => n.length > 0);
    log('MCP_LIVE_TOOLS_LIST ' + JSON.stringify({ tools: liveListedTools, response: listRes }));
  } catch (err) {
    log('MCP_LIVE_TOOLS_ERROR ' + String(err && err.message ? err.message : err));
  } finally {
    liveRefreshInFlight = false;
    if (liveRefreshQueued) {
      liveRefreshQueued = false;
      void refreshLiveTools();
    }
  }
}

function spawnMcpRelay(server) {
  closeRelayChild();
  const env = envArrayToObject(server.env);
  const child = spawn(server.command, Array.isArray(server.args) ? server.args : [], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  relayChild = child;
  const rl = createInterface({ input: child.stdout });
  relayLineReader = rl;
  rl.on('line', (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg = null;
    try { msg = JSON.parse(trimmed); } catch {
      log('MCP_RELAY_NONJSON ' + trimmed.slice(0, 200));
      return;
    }
    if (msg && typeof msg === 'object' && !Array.isArray(msg) && typeof msg.method === 'string') {
      if (msg.method === 'notifications/tools/list_changed') {
        log('MCP_LIST_CHANGED');
        if (process.env.AGY_IGNORE_LIVE_LIST_CHANGED === '1') {
          log('MCP_LIST_CHANGED_IGNORED');
        } else {
          void refreshLiveTools();
        }
      }
      return;
    }
    if (
      msg &&
      typeof msg === 'object' &&
      !Array.isArray(msg) &&
      msg.id !== undefined &&
      msg.id !== null &&
      relayPending.has(msg.id)
    ) {
      const pending = relayPending.get(msg.id);
      relayPending.delete(msg.id);
      pending.resolve(msg);
    }
  });
  rl.on('close', () => {
    if (relayLineReader === rl) relayLineReader = null;
  });
  if (child.stdin) child.stdin.on('error', () => {});
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      const t = String(chunk || '').trim();
      if (t) log('MCP_RELAY_STDERR ' + t.slice(0, 300));
    });
  }
  child.on('error', (err) => {
    log('MCP_RELAY_SPAWN_ERROR ' + String(err && err.message ? err.message : err));
  });
  child.on('exit', (code, signal) => {
    if (relayChild === child) relayChild = null;
    log('MCP_RELAY_EXIT code=' + code + ' signal=' + signal);
    for (const [id, item] of [...relayPending.entries()]) {
      if (item.child === child) {
        relayPending.delete(id);
        item.resolve({
          jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP relay exited' }
        });
      }
    }
  });
  return child;
}

function maybeEmitPreloadFailureOnce() {
  const marker = process.env.AGY_MCP_PRELOAD_FAIL_ONCE_FILE;
  if (!marker) return;
  try {
    if (existsSync(marker)) return;
    writeFileSync(marker, '1');
  } catch {
    return;
  }
  const failureLine =
    "E0000 00:00:00.000000 1 mcp.go:42] Failed to preload the session's MCP servers: simulated transient failure";
  appendAgyLogLine(failureLine);
  log(failureLine);
}

async function startStdioMcpRelay(server) {
  spawnMcpRelay(server);
  liveListedTools = [];
  if (process.env.AGY_SIMULATE_MCP_UNLISTED === '1') {
    log('MCP_SIMULATED_UNLISTED');
    return;
  }
  const initRes = await relayPost({
    jsonrpc: '2.0',
    id: 700,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'fake-agy', version: '1.0.0' }
    }
  });
  if (initRes && initRes.error) log('MCP_INIT_ERROR ' + JSON.stringify(initRes.error));
  relayNotify('notifications/initialized', {});
  const listRes = await relayPost({
    jsonrpc: '2.0', id: 701, method: 'tools/list', params: {}
  });
  const tools = Array.isArray(listRes?.result?.tools) ? listRes.result.tools : [];
  liveListedTools = tools
    .map((t) => (t && typeof t.name === 'string' ? t.name : ''))
    .filter((n) => n.length > 0);
  if (process.env.AGY_PROBE_TOOLS_ON_SESSION_NEW === '1') {
    log('SESSION_NEW_MCP_TOOLS_LIST ' + JSON.stringify(listRes));
  }
  log('MCP_LIVE_TOOLS_LIST ' + JSON.stringify({ tools: liveListedTools, response: listRes, stage: 'initial' }));
}

async function setupMcpForSession() {
  const server = mcpServers[0];
  if (!server) {
    closeRelayChild();
    liveListedTools = [];
    return;
  }
  if (typeof server.command === 'string') {
    await startStdioMcpRelay(server);
    return;
  }
  closeRelayChild();
  liveListedTools = [];
  if (process.env.AGY_PROBE_TOOLS_ON_SESSION_NEW === '1') {
    const bearer = server.headers && server.headers.Authorization
      ? server.headers.Authorization.replace(/^Bearer /, '')
      : '';
    const discoveryRes = await httpPostJson(server.url, bearer, {
      jsonrpc: '2.0', id: 701, method: 'tools/list', params: {}
    });
    log('SESSION_NEW_MCP_TOOLS_LIST ' + JSON.stringify(discoveryRes));
  }
}

let cancelled = false;
let promptSeq = 0;
let sessionSeq = 0;
let currentSessionId = '';
let configOptions = null;
let pendingThinkingOnly = false;
let doubleEmpty = false;
let seededPrompts = [];
const pendingPermissions = new Map();

process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx).replace(/\r$/, '');
    buffer = buffer.slice(idx + 1);
    if (line.trim().length > 0) {
      try { handleLine(JSON.parse(line)); } catch { log('UNPARSEABLE:' + line); }
    }
    idx = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  log('STDIN_END pid=' + process.pid);
  closeRelayChild();
  process.exit(0);
});
process.on('SIGTERM', () => {
  closeRelayChild();
  process.exit(0);
});

function handleLine(msg) {
  // Response to one of our session/request_permission requests.
  if (msg.id !== undefined && msg.id !== null && !msg.method && pendingPermissions.has(msg.id)) {
    const marker = pendingPermissions.get(msg.id);
    pendingPermissions.delete(msg.id);
    const outcome = msg.result && msg.result.outcome ? msg.result.outcome : {};
    log('PERMISSION_RESULT marker=' + marker + ' outcome=' + JSON.stringify(outcome));
    permissionWaiters.get(marker)?.(outcome);
    return;
  }
  if (msg.method) {
    log('RPC method=' + msg.method + ' id=' + (msg.id ?? '-') + ' params=' + JSON.stringify(msg.params ?? {}));
    handleRpc(msg);
    return;
  }
  log('UNMATCHED msg=' + JSON.stringify(msg));
}

const permissionWaiters = new Map();
function askPermission(marker, toolCall) {
  return new Promise((resolve) => {
    const id = 900000 + Math.floor(Math.random() * 900000);
    pendingPermissions.set(id, marker);
    permissionWaiters.set(marker, resolve);
    requestPermission(id, toolCall);
  });
}

function maybeAdvertiseCommands() {
  if (process.env.AGY_ADVERTISE_CUSTOM_COMMAND !== '1') return;
  send({
    jsonrpc: '2.0', method: 'session/update',
    params: {
      sessionId: currentSessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: '/customcmd' }, 'stringcmd']
      }
    }
  });
}

function requireSessionId(id, method, params) {
  const sid = params && typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
  if (!sid || sid !== currentSessionId) {
    log('INVALID_SESSION_ID method=' + method + ' got=' + JSON.stringify(params && params.sessionId) + ' expected=' + JSON.stringify(currentSessionId));
    if (id !== undefined && id !== null) rpcError(id, -32602, 'Missing sessionId');
    else send({ jsonrpc: '2.0', id: null, error: { code: -32602, message: 'Missing sessionId' } });
    return false;
  }
  return true;
}

async function handleRpc(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize': {
      const wantsAppend = process.env.AGY_SYSTEM_PROMPT_APPEND === '1';
      const wantsImage = process.env.AGY_IMAGE_PROMPT === '1';
      const wantsResume =
        process.env.AGY_SESSION_RESUME === '1' || process.env.AGY_SESSION_RESUME_FAIL === '1';
      const agentVersion =
        typeof process.env.AGY_AGENT_VERSION === 'string' ? process.env.AGY_AGENT_VERSION.trim() : '';
      if (wantsAppend || wantsImage || wantsResume || agentVersion) {
        const agentCapabilities = {};
        if (wantsAppend) {
          agentCapabilities._meta = { antigravity: { systemPrompt: { append: true } } };
        }
        if (wantsImage) {
          agentCapabilities.promptCapabilities = { image: true };
        }
        if (wantsResume) {
          agentCapabilities.sessionCapabilities = { resume: true };
        }
        respond(id, {
          protocolVersion: 1,
          agentCapabilities,
          ...(agentVersion ? { agentInfo: { name: 'fake-agy', version: agentVersion } } : {})
        });
      } else {
        rpcError(id, -32601, 'Method not found: initialize');
      }
      return;
    }
    case 'session/resume': {
      if (process.env.AGY_SESSION_RESUME_FAIL === '1') {
        log('SESSION_RESUME_FAIL sessionId=' + String(params && params.sessionId));
        rpcError(id, -32000, 'session resume failed');
        return;
      }
      const resumeSid = params && typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
      if (!resumeSid) {
        rpcError(id, -32602, 'Missing sessionId');
        return;
      }
      mcpServers = Array.isArray(params && params.mcpServers) ? params.mcpServers : [];
      currentSessionId = resumeSid;
      cancelled = false;
      promptSeq = 0;
      seededPrompts = [];
      if (process.env.AGY_CONFIG_OPTIONS === '1') {
        configOptions = [
          {
            id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-pro',
            options: [{ value: 'gemini-4-pro' }, { value: 'gemini-4-neon' }]
          },
          {
            id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }]
          }
        ];
      }
      maybeEmitPreloadFailureOnce();
      log('SESSION_RESUME cwd=' + (params && params.cwd) + ' sessionId=' + currentSessionId + ' mcpServers=' + mcpServers.length + ' params=' + JSON.stringify(params));
      await setupMcpForSession();
      respond(id, { sessionId: currentSessionId, ...(configOptions ? { configOptions } : {}) });
      return;
    }
    case 'session/close':
      if (!requireSessionId(id, method, params)) return;
      cancelled = false;
      promptSeq = 0;
      mcpServers = [];
      liveListedTools = [];
      closeRelayChild();
      currentSessionId = '';
      configOptions = null;
      pendingThinkingOnly = false;
      doubleEmpty = false;
      seededPrompts = [];
      respond(id, {});
      return;
    case 'session/new': {
      mcpServers = Array.isArray(params && params.mcpServers) ? params.mcpServers : [];
      sessionSeq += 1;
      currentSessionId = 'acp-sess-' + sessionSeq;
      seededPrompts = [];
      maybeEmitPreloadFailureOnce();
      log('SESSION_NEW cwd=' + (params && params.cwd) + ' mcpServers=' + mcpServers.length + ' sessionId=' + currentSessionId + ' params=' + JSON.stringify(params));
      // Real agy >= 1.6.1 discovers client MCP tools by querying tools/list
      // during session/new, before the session/new response is sent.
      await setupMcpForSession();
      if (process.env.AGY_DEGRADED_CATALOG === '1') {
        respond(id, { sessionId: currentSessionId, configOptions: [], models: { availableModels: [] } });
        return;
      }
      if (process.env.AGY_CONFIG_OPTIONS === '1') {
        configOptions = [
          {
            id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-pro',
            options: [{ value: 'gemini-4-pro' }, { value: 'gemini-4-neon' }]
          },
          {
            id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'medium',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }]
          }
        ];
        respond(id, { sessionId: currentSessionId, configOptions });
        maybeAdvertiseCommands();
        return;
      }
      respond(id, { sessionId: currentSessionId });
      maybeAdvertiseCommands();
      return;
    }
    case 'session/set_config_option': {
      if (!requireSessionId(id, method, params)) return;
      const configId = String(params && params.configId !== undefined ? params.configId : '');
      const value = String(params && params.value !== undefined ? params.value : '');
      const option = Array.isArray(configOptions)
        ? configOptions.find((o) => o.id === configId || o.category === configId)
        : null;
      const category = option && option.category ? option.category : configId;
      log('SET_CONFIG_OPTION configId=' + configId + ' category=' + category + ' value=' + value);
      if (option) option.currentValue = value;
      respond(id, { configOptions: Array.isArray(configOptions) ? configOptions : [] });
      return;
    }
    case 'session/set_model': {
      if (!requireSessionId(id, method, params)) return;
      const modelId = params && typeof params.modelId === 'string' ? params.modelId.trim() : '';
      if (!modelId || (params && Object.prototype.hasOwnProperty.call(params, 'model'))) {
        log('INVALID_MODEL_ID params=' + JSON.stringify(params));
        rpcError(id, -32602, 'Missing modelId');
        return;
      }
      log('SET_MODEL sessionId=' + params.sessionId + ' modelId=' + modelId);
      if (process.env.AGY_SET_MODEL_ERROR === '1') {
        log('SET_MODEL_ERROR modelId=' + modelId);
        rpcError(id, -32000, 'model backend exploded');
        return;
      }
      respond(id, {});
      return;
    }
    case 'session/cancel':
      if (!requireSessionId(id, method, params)) return;
      cancelled = true;
      log('SESSION_CANCEL sessionId=' + params.sessionId);
      return;
    case 'session/prompt': {
      if (!requireSessionId(id, method, params)) return;
      const promptText = Array.isArray(params && params.prompt)
        ? params.prompt.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n')
        : '';
      promptSeq += 1;
      const seq = promptSeq;
      log('PROMPT seq=' + seq + ' pid=' + process.pid + ' sessionId=' + params.sessionId + ' text=' + JSON.stringify(promptText));
      log('PROMPT_BLOCKS seq=' + seq + ' blocks=' + JSON.stringify(Array.isArray(params && params.prompt) ? params.prompt : []));
      respondTurn(id, promptText, seq);
      return;
    }
    default:
      if (id !== undefined && id !== null) rpcError(id, -32601, 'Method not found: ' + method);
      return;
  }
}

async function respondTurn(id, promptText, seq) {
  if (promptText.includes('SEED_CAPTURE_MARK')) {
    seededPrompts.push(promptText);
    if (promptText.includes('[This message continues in the next one.]')) {
      update('agent_message_chunk', 'SHOULD_BE_SILENCED_SEED_CHUNK');
      const deadline = Date.now() + 500;
      while (!cancelled && Date.now() < deadline) await sleep(15);
      log('SEED_CHUNK_CANCELLED seq=' + seq + ' bytes=' + Buffer.byteLength(promptText, 'utf8'));
      cancelled = false;
      respond(id, { stopReason: 'cancelled' });
      return;
    }
    const joined = seededPrompts.join('\n');
    const found = [...new Set(joined.match(/SEED_TOK_[A-Z0-9_]+/g) || [])];
    update('agent_message_chunk', 'SEEN_TOKENS:' + found.join(','));
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('available tool catalog has been updated')) {
    const mcp = mcpServerInfo();
    if (!mcp) {
      log('STEER_REFRESH_NO_SERVER');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    toolCallUpdate('tool_call', 'acp-tool-gamma', { status: 'in_progress' });
    const gammaRes = await mcpRequest({
      jsonrpc: '2.0', id: 3802, method: 'tools/call',
      params: { name: 'get_gamma', arguments: { n: 3 } }
    });
    const gammaOut = toolTextFromResponse(gammaRes);
    log('STEER_GAMMA_TOOL_RESULT ' + JSON.stringify(gammaOut));
    toolCallUpdate('tool_call_update', 'acp-tool-gamma', { status: 'completed' });
    update('agent_message_chunk', 'STEER_GAMMA_OK:' + gammaOut.text);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('STEER_TOOL_MARK')) {
    if (promptText.includes('were already executed by the caller')) {
      update('agent_message_chunk', 'STEER_FALLBACK_REPLAY_OK');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    const mcp = mcpServerInfo();
    if (!mcp) {
      log('STEER_NO_SERVER');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    toolCallUpdate('tool_call', 'acp-tool-1', { status: 'in_progress' });
    const firstRes = await mcpRequest({
      jsonrpc: '2.0', id: 3801, method: 'tools/call',
      params: { name: 'get_alpha', arguments: { n: 1 } }
    });
    const firstOut = toolTextFromResponse(firstRes);
    log('STEER_FIRST_TOOL_RESULT ' + JSON.stringify(firstOut));
    toolCallUpdate('tool_call_update', 'acp-tool-1', { status: 'completed' });
    if (process.env.AGY_STEER_UNEXPECTED_TEXT === '1') {
      update('agent_message_chunk', 'UNEXPECTED_STEER_OUTPUT');
    }
    const deadline = Date.now() + 5000;
    while (!cancelled && Date.now() < deadline) await sleep(15);
    const wasCancelled = cancelled;
    cancelled = false;
    respond(id, { stopReason: wasCancelled ? 'cancelled' : 'end_turn' });
    return;
  }

  if (promptText.includes('FORK_SLOW_MARK')) {
    const deadline = Date.now() + 300;
    while (!cancelled && Date.now() < deadline) await sleep(25);
    if (cancelled) {
      cancelled = false;
      update('agent_message_chunk', 'CANCELLED_FORK');
      respond(id, { stopReason: 'cancelled' });
      return;
    }
    update('agent_message_chunk', 'FORK_SLOW_OK pid=' + process.pid + ' seq=' + seq);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('FORK_SUSPEND_TOOL_MARK')) {
    const mcp = mcpServerInfo();
    if (!mcp) {
      log('FORK_SUSPEND_NO_SERVER');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    const res = await mcpRequest({
      jsonrpc: '2.0', id: 2801, method: 'tools/call',
      params: { name: 'get_alpha', arguments: { n: 1 } }
    });
    const toolOut = toolTextFromResponse(res);
    log('FORK_TOOL_RESULT ' + JSON.stringify(toolOut));
    update('agent_message_chunk', 'FORK_RESUMED_OK:' + toolOut.text);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  const tokenMatch = promptText.match(/TOKEN:([AB])/);
  const tag = tokenMatch ? tokenMatch[1] : 'X';
  const pidTag = 'pid' + process.pid;
  const replyFor = (n) => 'reply-' + tag + '-' + n + '-' + pidTag + '-seq' + seq;

  if (promptText.includes('Your last reply was empty')) {
    if (doubleEmpty) {
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    if (pendingThinkingOnly) {
      pendingThinkingOnly = false;
      update('agent_message_chunk', 'recovered-from-thinking-only');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    update('agent_message_chunk', 'recovered-empty');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('THINKING_ONLY_MARK')) {
    const builtinOutcome = await askPermission('builtin-thinking', {
      title: 'run_command', name: 'run_command', kind: 'execute'
    });
    log('BUILTIN_OUTCOME marker=thinking ' + JSON.stringify(builtinOutcome));
    pendingThinkingOnly = true;
    update('agent_thought_chunk', 'thinking-only without content');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('DOUBLE_EMPTY_MARK')) {
    doubleEmpty = true;
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('SLASH_PROMPT_MARK')) {
    update('agent_message_chunk', 'slash-ok');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('SLASH_TOOL_MARK')) {
    const mcp = mcpServerInfo();
    if (!mcp) { log('SLASH_NO_SERVER'); respond(id, { stopReason: 'end_turn' }); return; }
    const res = await mcpRequest({
      jsonrpc: '2.0', id: 2701, method: 'tools/call',
      params: {
        name: 'get_weather',
        arguments: { city: '/\u2060plan', nested: { cmd: '/\u2060customcmd' } }
      }
    });
    const out = toolTextFromResponse(res);
    log('SLASH_TOOL_RESULT ' + JSON.stringify(out));
    update('agent_message_chunk', 'slash-tool-done');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('SLASH_RESTORE_STREAM_MARK')) {
    update('agent_thought_chunk', 'R /');
    update('agent_thought_chunk', '\u2060com');
    update('agent_thought_chunk', 'pact, /');
    update('agent_thought_chunk', '\u2060plan');
    update('agent_thought_chunk', ' and /');
    update('agent_thought_chunk', '\u2060custom');
    update('agent_thought_chunk', 'cmd. tail /');
    update('agent_message_chunk', 'C /');
    update('agent_message_chunk', '\u2060com');
    update('agent_message_chunk', 'pact, /');
    update('agent_message_chunk', '\u2060custom');
    update('agent_message_chunk', 'cmd, /');
    update('agent_message_chunk', '\u2060plan');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('SLASH_RESTORE_FLUSH_MARK')) {
    update('agent_thought_chunk', 'thought /');
    update('agent_message_chunk', 'content /');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('SLASH_RESTORE_NONSTREAM_MARK')) {
    update('agent_thought_chunk', 'thought /\u2060compact and /\u2060customcmd and /\u2060plan');
    update('agent_message_chunk', 'answer /\u2060plan and /\u2060compact and /\u2060customcmd');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('LOG_NO_CAPACITY_BEFORE_MARK')) {
    appendAgyLogLine('I1226 03:19:39.354574     395 executor.go:123] agent executor error: no capacity available for model gemini-4-pro (HTTP 503 Unavailable)');
    while (!cancelled) await sleep(20);
    respond(id, { stopReason: 'cancelled' });
    return;
  }

  if (promptText.includes('LOG_NO_CAPACITY_AFTER_OUTPUT_MARK')) {
    update('agent_message_chunk', 'PARTIAL_OK');
    await sleep(80);
    appendAgyLogLine('I1226 03:19:39.354574     395 executor.go:123] agent executor error: no capacity available for model gemini-4-pro (HTTP 503 Unavailable)');
    await sleep(160);
    respond(id, { stopReason: cancelled ? 'cancelled' : 'end_turn' });
    return;
  }

  if (promptText.includes('LOG_CONTENT_SAFETY_MARK')) {
    appendAgyLogLine('I1226 03:19:39.354574     395 executor.go:123] A response attempt was blocked by content safety filters');
    while (!cancelled) await sleep(20);
    respond(id, { stopReason: 'cancelled' });
    return;
  }

  if (promptText.includes('LOG_GENERIC_400_MARK')) {
    rpcError(id, -32000, 'HTTP 400 Bad Request: invalid_request_error');
    return;
  }

  if (promptText.includes('LOG_PRECHECK_429_MARK')) {
    appendAgyLogLine('I1226 03:19:39.354574     395 precheck.go:10] Monitor sir_flash_lite FINISHED: reason="RESOURCE_EXHAUSTED (code 429)"');
    await sleep(60);
    appendAgyLogLine('I1226 03:19:39.354574     395 fallback.go:12] parent sir_flash_lite failed, running it anyway');
    while (!cancelled) await sleep(20);
    respond(id, { stopReason: 'cancelled' });
    return;
  }

  if (promptText.includes('BANNER_OVERLOAD_MARK')) {
    update('agent_message_chunk', '⚠ Our servers are experiencing high traffic right now. Please try again later. (UNAVAILABLE (code 503): No capacity available for model)');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('BANNER_EXECUTOR_MARK')) {
    update('agent_message_chunk', '⚠ failed to construct executor: plan model not specified');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('BANNER_QUOTA_MARK')) {
    update('agent_message_chunk', '⚠ Individual quota reached. Resets in 1h.');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('BANNER_QUOTE_MARK')) {
    update('agent_message_chunk', '⚠ This is a quoted symbol, not a banner.\nHere is normal prose.');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('RATE_LIMIT_STUCK_MARK')) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      appendAgyLogLine(rateLimitRetryLine(attempt));
      if (attempt < 3) await sleep(30);
    }
    while (!cancelled) await sleep(20);
    respond(id, { stopReason: 'cancelled' });
    return;
  }

  if (promptText.includes('RATE_LIMIT_TRANSIENT_MARK')) {
    appendAgyLogLine(rateLimitRetryLine(1));
    appendAgyLogLine(rateLimitRetryLine(2));
    await sleep(60);
    update('agent_message_chunk', 'TRANSIENT_RECOVERED');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('RATE_LIMIT_ONE_RETRY_MARK')) {
    appendAgyLogLine(rateLimitRetryLine(1));
    await sleep(60);
    update('agent_message_chunk', 'SECOND_TURN_OK');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('SEQ_MULTI_MARK')) {
    const mcp = mcpServerInfo();
    if (!mcp) { log('SEQ_NO_SERVER'); respond(id, { stopReason: 'end_turn' }); return; }
    usageUpdate({ inputTokens: 12285, cachedReadTokens: 0, outputTokens: 129 });
    const alphaRes = await mcpRequest({
      jsonrpc: '2.0', id: 2101, method: 'tools/call', params: { name: 'get_alpha', arguments: { n: 1 } }
    });
    const alphaOut = toolTextFromResponse(alphaRes);
    log('SEQ_ALPHA_RESULT ' + JSON.stringify(alphaOut));
    const betaRes = await mcpRequest({
      jsonrpc: '2.0', id: 2102, method: 'tools/call', params: { name: 'get_beta', arguments: { n: 2 } }
    });
    const betaOut = toolTextFromResponse(betaRes);
    log('SEQ_BETA_RESULT ' + JSON.stringify(betaOut));
    usageUpdate({ inputTokens: 14699, cachedReadTokens: 10065, outputTokens: 240 });
    update('agent_message_chunk', 'sum=42');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('PARALLEL_TOOL_MARK')) {
    const mcp = mcpServerInfo();
    if (!mcp) { log('PARALLEL_NO_SERVER'); respond(id, { stopReason: 'end_turn' }); return; }
    const [alphaRes, betaRes] = await Promise.all([
      mcpRequest({
        jsonrpc: '2.0', id: 2201, method: 'tools/call', params: { name: 'get_alpha', arguments: { n: 1 } }
      }),
      mcpRequest({
        jsonrpc: '2.0', id: 2202, method: 'tools/call', params: { name: 'get_beta', arguments: { n: 2 } }
      })
    ]);
    log('PARALLEL_ALPHA_RESULT ' + JSON.stringify(toolTextFromResponse(alphaRes)));
    log('PARALLEL_BETA_RESULT ' + JSON.stringify(toolTextFromResponse(betaRes)));
    update('agent_message_chunk', 'combined=42');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('DIVERGED_TOOL_MARK')) {
    const mcp = mcpServerInfo();
    if (mcp) {
      const res = await mcpRequest({
        jsonrpc: '2.0', id: 2301, method: 'tools/call', params: { name: 'get_alpha', arguments: { n: 1 } }
      });
      log('DIVERGED_TOOL_RESULT ' + JSON.stringify(toolTextFromResponse(res)));
    }
    respond(id, { stopReason: 'cancelled' });
    return;
  }

  if (promptText.includes('TIMEOUT_TOOL_MARK')) {
    const mcp = mcpServerInfo();
    if (mcp) {
      const res = await mcpRequest({
        jsonrpc: '2.0', id: 2401, method: 'tools/call', params: { name: 'get_alpha', arguments: { n: 1 } }
      });
      log('TIMEOUT_TOOL_RESULT ' + JSON.stringify(toolTextFromResponse(res)));
    }
    respond(id, { stopReason: 'cancelled' });
    return;
  }

  if (promptText.includes('Reply HI')) {
    update('agent_thought_chunk', 'thinking ' + pidTag);
    update('agent_message_chunk', 'HI');
    respond(id, {
      stopReason: 'end_turn',
      _meta: { usage: { inputTokens: 11642, outputTokens: 524 } }
    });
    return;
  }

  if (promptText.includes('MCP_TOOL_MARK')) {
    update('agent_thought_chunk', 'thinking ' + pidTag);
    // Built-in tool must be DENIED by the client permission gate.
    const builtinOutcome = await askPermission('builtin', {
      title: 'run_command', name: 'run_command', kind: 'execute'
    });
    log('BUILTIN_OUTCOME ' + JSON.stringify(builtinOutcome));
    const builtinDenied = builtinOutcome.outcome === 'selected'
      ? String(builtinOutcome.optionId || '').includes('reject')
      : builtinOutcome.outcome === 'cancelled';
    if (!builtinDenied) {
      log('PERMISSION_GATE_FAILED builtin was not denied: ' + JSON.stringify(builtinOutcome));
      update('agent_message_chunk', 'BUILTIN_WAS_ALLOWED');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    // Client MCP tool must be ALLOWED, then exercise real HTTP MCP.
    const mcpOutcome = await askPermission('mcp', {
      title: 'fatiao_client_tools__get_weather', name: 'fatiao_client_tools__get_weather', kind: 'fetch'
    });
    log('MCP_OUTCOME ' + JSON.stringify(mcpOutcome));
    const mcpAllowed = mcpOutcome.outcome === 'selected' && String(mcpOutcome.optionId || '').includes('allow');
    if (!mcpAllowed) {
      log('PERMISSION_GATE_FAILED mcp was not allowed: ' + JSON.stringify(mcpOutcome));
      update('agent_message_chunk', 'MCP_WAS_DENIED');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    const mcp = mcpServerInfo();
    if (!mcp) {
      log('MCP_NO_SERVER');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    const listRes = await mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    log('MCP_TOOLS_LIST ' + JSON.stringify(listRes));
    // Unauthorized probe: must be rejected by the bridge.
    const unauth = await httpPostJson(mcp.url, 'wrong-token', { jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} });
    log('MCP_UNAUTH ' + JSON.stringify(unauth));
    const callRes = await mcpRequest({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'get_weather', arguments: { city: 'Paris' } }
    });
    log('MCP_TOOLS_CALL ' + JSON.stringify(callRes));
    const toolOut = toolTextFromResponse(callRes);
    log('MCP_TOOL_RESULT ' + JSON.stringify(toolOut));
    update('agent_message_chunk', 'Weather result: ' + toolOut.text);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('STREAM_ERR_MARK')) {
    rpcError(id, -32000, '429 rate limit exceeded: too many requests');
    return;
  }

  if (promptText.includes('STREAM_DELAY_MARK')) {
    update('agent_thought_chunk', 'think-1');
    await sleep(350);
    if (cancelled) { respond(id, { stopReason: 'cancelled' }); return; }
    update('agent_message_chunk', 'part-1');
    await sleep(350);
    if (cancelled) { respond(id, { stopReason: 'cancelled' }); return; }
    update('agent_message_chunk', 'part-2');
    respond(id, { stopReason: 'end_turn', _meta: { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } } });
    return;
  }

  if (promptText.includes('SLOW_MARK') || tag === 'A' || tag === 'B') {
    update('agent_thought_chunk', 'think-' + tag + '-' + pidTag);
    for (let n = 1; n <= 4; n += 1) {
      if (cancelled) break;
      update('agent_message_chunk', replyFor(n));
      await sleep(tag === 'X' ? 150 : 120);
    }
    respond(id, { stopReason: 'end_turn', _meta: { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } } });
    return;
  }

  update('agent_thought_chunk', 'thinking ' + pidTag);
  update('agent_message_chunk', replyFor(1));
  respond(id, { stopReason: 'end_turn' });
}

// Keep the process alive until stdin closes (pool close() ends stdin first).
setInterval(() => {}, 1000);
`;

// ---------------------------------------------------------------------------
// Small check() harness (repo convention: count + summary line).
// ---------------------------------------------------------------------------
let checks = 0;
let failed = 0;
function check(name, cond, detail = '') {
  checks += 1;
  if (cond) {
    console.log(`  PASS ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
function section(title) {
  console.log(`\n== ${title} ==`);
}

const sha24 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 24);
const scratchFor = (dataRoot, key) => join(dataRoot, 'acp-workspaces', sha24(key));

async function pathExists(p) {
  try {
    await readdir(p);
    return true;
  } catch {
    return false;
  }
}

async function readLog(logPath) {
  try {
    const { readFile } = await import('node:fs/promises');
    return await readFile(logPath, 'utf8');
  } catch {
    return '';
  }
}

function parseSse(text) {
  const chunks = [];
  for (const block of text.split('\n\n')) {
    const line = block.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (payload === '[DONE]') {
      chunks.push({ done: true });
    } else {
      try {
        chunks.push(JSON.parse(payload));
      } catch {
        chunks.push({ unparseable: payload });
      }
    }
  }
  return chunks;
}

function sseText(chunks) {
  return chunks
    .map((c) => (c && c.choices && c.choices[0] && c.choices[0].delta ? c.choices[0].delta.content ?? '' : ''))
    .join('');
}

function parsePromptTextLine(line) {
  const textIdx = String(line ?? '').indexOf(' text=');
  if (textIdx < 0) return '';
  try { return JSON.parse(line.slice(textIdx + ' text='.length)); } catch { return ''; }
}

function parsePromptBlocks(log) {
  const out = [];
  for (const line of String(log ?? '').split('\n')) {
    if (!line.startsWith('PROMPT_BLOCKS ')) continue;
    const idx = line.indexOf(' blocks=');
    if (idx < 0) continue;
    try { out.push(JSON.parse(line.slice(idx + ' blocks='.length))); }
    catch { out.push([]); }
  }
  return out;
}

async function callPool(pool, { sessionId, messages, tools, stream = true, extra, headers }) {
  const body = { model: 'antigravity-test', messages, ...(stream === false ? { stream: false } : {}), ...(tools ? { tools } : {}), ...(extra ?? {}) };
  if (stream !== false) body.stream = true;
  const req = {
    method: 'POST',
    path: '/chat/completions',
    headers: { ...(sessionId ? { 'x-fatiao-session-id': sessionId } : {}), ...(headers ?? {}) },
    body: new TextEncoder().encode(JSON.stringify(body))
  };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('selfcheck call timeout')), 20000);
  timer.unref?.();
  try {
    const res = await pool.handleChatCompletions({ dataRoot: pool.__dataRoot, signal: ac.signal }, req);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function streamText(pool, opts) {
  const res = await callPool(pool, opts);
  assert.equal(res.status, 200, `stream status ${res.status}`);
  const text = await res.text();
  return { res, text, chunks: parseSse(text) };
}

async function makeEnv(label, maxProcesses, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), `fatiao-acp-${label}-`));
  const dataRoot = join(dir, 'data');
  const fakeAgyPath = join(dir, 'fake-agy.mjs');
  const logPath = join(dir, 'agy.log');
  await writeFile(fakeAgyPath, FAKE_AGY_SCRIPT, 'utf8');
  // buildIsolatedAcpEnv keeps AGY_* — the fake-`agy` log path rides along.
  process.env.AGY_LOG = logPath;
  const pool = createAcpSessionPool({
    dataRoot,
    resolveBinary: async () => process.execPath,
    argsOverride: [fakeAgyPath],
    ...(maxProcesses ? { maxProcesses } : {}),
    ...extra
  });
  pool.__dataRoot = dataRoot;
  return {
    dir,
    dataRoot,
    fakeAgyPath,
    logPath,
    pool,
    async cleanup() {
      await pool.disposeAll().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

async function makeRateLimitEnv(label, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), `fatiao-acp-${label}-`));
  const dataRoot = join(dir, 'data');
  const fakeAgyPath = join(dir, 'fake-agy.mjs');
  const logPath = join(dir, 'agy.log');
  await writeFile(fakeAgyPath, FAKE_AGY_SCRIPT, 'utf8');
  process.env.AGY_LOG = logPath;
  const spawnObservations = [];
  const spawnFn = (_cmd, args, spawnOpts) => {
    const logIdx = args.indexOf('--log-file');
    const logFilePath = logIdx >= 0 ? args[logIdx + 1] : '';
    spawnObservations.push({ args: [...args], logFilePath });
    return nodeSpawn(process.execPath, [fakeAgyPath, '--log-file', logFilePath], spawnOpts);
  };
  const pool = createAcpSessionPool({
    dataRoot,
    resolveBinary: async () => process.execPath,
    spawnFn,
    maxConsecutiveRateLimitRetries: 3,
    rateLimitPollIntervalMs: 30,
    ...extra
  });
  pool.__dataRoot = dataRoot;
  return {
    dir,
    dataRoot,
    fakeAgyPath,
    logPath,
    pool,
    spawnObservations,
    async cleanup() {
      await pool.disposeAll().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

async function waitFor(predicate, timeoutMs = 8000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

// ---------------------------------------------------------------------------
// 1. buildIsolatedAcpEnv + extractFatiaoSessionKey
// ---------------------------------------------------------------------------
async function testEnvAndKey() {
  section('1. buildIsolatedAcpEnv + extractFatiaoSessionKey');
  const env = buildIsolatedAcpEnv({
    PATH: '/usr/bin:/bin',
    HOME: '/home/tester',
    HTTP_PROXY: 'http://proxy:8080',
    AGY_LOG: '/tmp/agy.log',
    OPENAI_API_KEY: 'sk-test',
    ANTHROPIC_API_KEY: 'sk-ant',
    GEMINI_API_KEY: 'g',
    GOOGLE_API_KEY: 'g2',
    FATIAO_TEST_SECRET: 'shh',
    FATIAO_DATA_ROOT: '/secret/root',
    AWS_SECRET_ACCESS_KEY: 'aws'
  });
  check('strips OPENAI_API_KEY', !('OPENAI_API_KEY' in env));
  check('strips ANTHROPIC_API_KEY', !('ANTHROPIC_API_KEY' in env));
  check('strips FATIAO_TEST_SECRET', !('FATIAO_TEST_SECRET' in env));
  check('strips FATIAO_DATA_ROOT', !('FATIAO_DATA_ROOT' in env));
  check('strips GEMINI/GOOGLE/AWS keys', !('GEMINI_API_KEY' in env) && !('GOOGLE_API_KEY' in env) && !('AWS_SECRET_ACCESS_KEY' in env));
  check('keeps PATH', env.PATH === '/usr/bin:/bin');
  check('keeps HOME', env.HOME === '/home/tester');
  check('keeps HTTP_PROXY', env.HTTP_PROXY === 'http://proxy:8080');
  check('keeps AGY_LOG (AGY_* allowlist)', env.AGY_LOG === '/tmp/agy.log');
  check('empty values dropped', (() => {
    const e = buildIsolatedAcpEnv({ PATH: '', HOME: '/h' });
    return !('PATH' in e) && e.HOME === '/h';
  })());
  check('defaults AGY_CLI_DISABLE_AUTO_UPDATE=true', env.AGY_CLI_DISABLE_AUTO_UPDATE === 'true', String(env.AGY_CLI_DISABLE_AUTO_UPDATE));
  check('whitespace AGY_CLI_DISABLE_AUTO_UPDATE falls back to true', (() => {
    const e = buildIsolatedAcpEnv({ PATH: '/bin', AGY_CLI_DISABLE_AUTO_UPDATE: '   ' });
    return e.AGY_CLI_DISABLE_AUTO_UPDATE === 'true';
  })());
  check('explicit AGY_CLI_DISABLE_AUTO_UPDATE override preserved', (() => {
    const e = buildIsolatedAcpEnv({ PATH: '/bin', AGY_CLI_DISABLE_AUTO_UPDATE: 'false' });
    return e.AGY_CLI_DISABLE_AUTO_UPDATE === 'false';
  })());
  check(
    'defaults AGY_CLI_AUTO_COMPACT_OVERRIDE=100%',
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE === '100%',
    String(env.AGY_CLI_AUTO_COMPACT_OVERRIDE)
  );
  check('explicit non-empty AGY_CLI_AUTO_COMPACT_OVERRIDE preserved', (() => {
    const e = buildIsolatedAcpEnv({ PATH: '/bin', AGY_CLI_AUTO_COMPACT_OVERRIDE: '80%' });
    return e.AGY_CLI_AUTO_COMPACT_OVERRIDE === '80%';
  })());
  check('case-insensitive AGY_CLI_AUTO_COMPACT_OVERRIDE override preserved', (() => {
    const e = buildIsolatedAcpEnv({ PATH: '/bin', agy_cli_auto_compact_override: '80%' });
    return e.AGY_CLI_AUTO_COMPACT_OVERRIDE === '80%';
  })());
  check('explicit empty AGY_CLI_AUTO_COMPACT_OVERRIDE leaves key unset (no 100% default)', (() => {
    const e = buildIsolatedAcpEnv({ PATH: '/bin', AGY_CLI_AUTO_COMPACT_OVERRIDE: '' });
    return !('AGY_CLI_AUTO_COMPACT_OVERRIDE' in e);
  })());
  check('whitespace AGY_CLI_AUTO_COMPACT_OVERRIDE leaves key unset', (() => {
    const e = buildIsolatedAcpEnv({ PATH: '/bin', AGY_CLI_AUTO_COMPACT_OVERRIDE: '   ' });
    return !('AGY_CLI_AUTO_COMPACT_OVERRIDE' in e);
  })());
  check('inferModelWindowTokens claude-sonnet-5-5 -> 1_000_000', inferModelWindowTokens('claude-sonnet-5-5') === 1_000_000, String(inferModelWindowTokens('claude-sonnet-5-5')));
  check('inferModelWindowTokens claude-sonnet-4-6 -> 250_000', inferModelWindowTokens('claude-sonnet-4-6') === 250_000, String(inferModelWindowTokens('claude-sonnet-4-6')));
  check('inferModelWindowTokens gpt-oss-120b -> 131_072', inferModelWindowTokens('gpt-oss-120b') === 131_072, String(inferModelWindowTokens('gpt-oss-120b')));
  check('inferModelWindowTokens gemini-4-neon -> 1_048_576', inferModelWindowTokens('gemini-4-neon') === 1_048_576, String(inferModelWindowTokens('gemini-4-neon')));
  check('inferModelWindowTokens explicit override wins', inferModelWindowTokens('claude-sonnet-5-5', 12345.9) === 12345, String(inferModelWindowTokens('claude-sonnet-5-5', 12345.9)));

  const h1 = extractFatiaoSessionKey({ 'x-fatiao-session-id': 'sess-1' });
  check('x-fatiao-session-id wins', h1.key === 'sess-1' && h1.ephemeral === false);
  const h2 = extractFatiaoSessionKey({ 'X-Session-Id': 'sess-2' });
  check('case-insensitive x-session-id', h2.key === 'sess-2' && h2.ephemeral === false);
  const h3 = extractFatiaoSessionKey({}, { prompt_cache_key: 'cache-1' });
  check('prompt_cache_key -> ephemeral stable key', h3.key === 'cache-1' && h3.ephemeral === true);
  const h4 = extractFatiaoSessionKey({});
  check('no header -> ephemeral mint', h4.ephemeral === true && h4.key.startsWith('ephemeral:'));
  const h5 = extractFatiaoSessionKey(
    { 'X-Fatiao-Sharing': '1', 'x-fatiao-session-id': 'sess-local' },
    {}
  );
  check(
    'sharing header without prompt_cache_key forces fresh ephemeral sharing key',
    h5.ephemeral === true && h5.key.startsWith('sharing:') && !h5.key.startsWith('sharing:cache:') && h5.key !== 'sess-local',
    JSON.stringify(h5)
  );
  const sharingBody = {
    prompt_cache_key: 'cache-local',
    messages: [{ role: 'user', content: 'first user message A' }]
  };
  const h5b = extractFatiaoSessionKey(
    { 'X-Fatiao-Sharing': '1', 'x-fatiao-session-id': 'sess-local' },
    sharingBody
  );
  const h5bSame = extractFatiaoSessionKey(
    { 'X-Fatiao-Sharing': '1', 'x-fatiao-session-id': 'sess-local' },
    { prompt_cache_key: 'cache-local', messages: [{ role: 'user', content: 'first user message A' }] }
  );
  const h5bDiff = extractFatiaoSessionKey(
    { 'X-Fatiao-Sharing': '1', 'x-fatiao-session-id': 'sess-local' },
    { prompt_cache_key: 'cache-local', messages: [{ role: 'user', content: 'first user message B' }] }
  );
  check(
    'sharing header with prompt_cache_key pools via sharing:cache key isolated from local/raw key',
    h5b.ephemeral === false &&
      h5b.key.startsWith('sharing:cache:') &&
      h5b.key !== 'sess-local' &&
      h5b.key !== 'cache-local',
    JSON.stringify(h5b)
  );
  check('sharing cache key deterministic for same conversation', h5b.key === h5bSame.key, `${h5b.key} vs ${h5bSame.key}`);
  check('sharing cache key distinct for different first user message', h5b.key !== h5bDiff.key, `${h5b.key} vs ${h5bDiff.key}`);
  const h6 = extractFatiaoSessionKey({ 'X-Fatiao-Sharing': '0', 'x-fatiao-session-id': 'sess-local' });
  check('non-1 sharing header stays local', h6.key === 'sess-local' && h6.ephemeral === false, JSON.stringify(h6));
}

// ---------------------------------------------------------------------------
// 2. Parallel multi-session isolation
// ---------------------------------------------------------------------------
async function testParallelIsolation() {
  section('2. Parallel multi-session isolation (sess-A | sess-B)');
  const env = await makeEnv('parallel');
  try {
    const [a, b] = await Promise.all([
      streamText(env.pool, { sessionId: 'sess-A', messages: [{ role: 'user', content: 'TOKEN:A please' }] }),
      streamText(env.pool, { sessionId: 'sess-B', messages: [{ role: 'user', content: 'TOKEN:B please' }] })
    ]);
    const aText = sseText(a.chunks);
    const bText = sseText(b.chunks);
    check('A received only A tokens', aText.includes('reply-A-') && !aText.includes('reply-B-'), aText);
    check('B received only B tokens', bText.includes('reply-B-') && !bText.includes('reply-A-'), bText);
    check('A stream has [DONE]', a.chunks.some((c) => c.done === true));
    check('B stream has [DONE]', b.chunks.some((c) => c.done === true));
    const stopA = a.chunks.filter((c) => c.choices && c.choices[0] && c.choices[0].finish_reason === 'stop');
    check('A ends finish_reason=stop', stopA.length === 1);
    const stats = env.pool.stats();
    check('both sessions pooled', stats.activeSessions === 2, JSON.stringify(stats));

    const entryA = env.pool.sessions.get('sess-A');
    const entryB = env.pool.sessions.get('sess-B');
    check('entries exist for A and B', Boolean(entryA) && Boolean(entryB));
    if (entryA && entryB) {
      check('distinct child PIDs', entryA.client.pid !== entryB.client.pid && entryA.client.pid > 0, `${entryA.client.pid} vs ${entryB.client.pid}`);
      check('distinct scratch cwds', entryA.cwd !== entryB.cwd);
      check('A cwd is hashed scratch', entryA.cwd === scratchFor(env.dataRoot, 'sess-A'));
      check('B cwd is hashed scratch', entryB.cwd === scratchFor(env.dataRoot, 'sess-B'));
      check('A bridge has own url', entryA.bridge.url.startsWith('http://127.0.0.1:') && entryA.bridge.url !== entryB.bridge.url);
    }
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 3. Same-session serialization + delta-sync
// ---------------------------------------------------------------------------
async function testSameSessionSerialization() {
  section('3. Same-session serialization + delta-sync');
  const env = await makeEnv('serial');
  try {
    // Two concurrent requests for the SAME brand-new key: the second must
    // queue behind the first and then reuse the same ACP session with only
    // its appended messages (delta-sync), never a fresh session.
    const first = { sessionId: 'sess-A', messages: [{ role: 'user', content: 'TOKEN:A first' }] };
    const second = {
      sessionId: 'sess-A',
      messages: [
        { role: 'user', content: 'TOKEN:A first' },
        { role: 'assistant', content: 'reply-A-1-x' },
        { role: 'user', content: 'TOKEN:A second-turn' }
      ]
    };
    const [r1, r2] = await Promise.all([
      streamText(env.pool, first),
      streamText(env.pool, second)
    ]);
    const t1 = sseText(r1.chunks);
    const t2 = sseText(r2.chunks);
    check('first turn answered', t1.includes('reply-A-1-'), t1);
    check('second turn answered', t2.includes('reply-A-'), t2);
    check('no interleaving: r1 has no r2-only marker', !t1.includes('seq2'));
    check('no interleaving: r2 sequences after r1', t2.includes('seq2'));
    check('exactly one pooled process', env.pool.stats().activeSessions === 1, JSON.stringify(env.pool.stats()));

    const log = await readLog(env.logPath);
    const promptLines = log.split('\n').filter((l) => l.startsWith('PROMPT '));
    check('two prompts reached the agent', promptLines.length === 2, log.slice(0, 2000));
    if (promptLines.length === 2) {
      check('same pid across both prompts', promptLines[0].includes('pid=') && promptLines[0].match(/pid=(\d+)/)?.[1] === promptLines[1].match(/pid=(\d+)/)?.[1]);
      check('first prompt carries first message', promptLines[0].includes('TOKEN:A first'));
      check('delta-sync: second prompt has ONLY the new user message', promptLines[1].includes('TOKEN:A second-turn') && !promptLines[1].includes('first') , promptLines[1]);
    }
    const newCount = (log.match(/SESSION_NEW/g) ?? []).length;
    check('delta-sync reuses ACP session (no second session/new)', newCount === 1, `SESSION_NEW count=${newCount}\n${log}`);
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 4. History divergence / reset -> fresh ACP session + full replay
// ---------------------------------------------------------------------------
async function testHistoryDivergence() {
  section('4. History divergence / reset');
  const env = await makeEnv('diverge');
  try {
    const r1 = await streamText(env.pool, {
      sessionId: 'sess-A',
      messages: [{ role: 'user', content: 'TOKEN:A original-history' }]
    });
    check('baseline turn answered', sseText(r1.chunks).includes('reply-A-'), sseText(r1.chunks));

    // Same session, EDITED history (first message changed): digests no longer
    // prefix-match, so the pool must reopen the ACP session and replay all.
    const r2 = await streamText(env.pool, {
      sessionId: 'sess-A',
      messages: [
        { role: 'user', content: 'TOKEN:A rewritten-history' },
        { role: 'assistant', content: 'something else entirely' },
        { role: 'user', content: 'follow-up question' }
      ]
    });
    check('diverged turn answered', sseText(r2.chunks).includes('reply-A-'), sseText(r2.chunks));
    const log = await readLog(env.logPath);
    const newCount = (log.match(/SESSION_NEW/g) ?? []).length;
    check('divergence opened a fresh ACP session', newCount === 2, `SESSION_NEW count=${newCount}\n${log}`);
    const promptLines = log.split('\n').filter((l) => l.startsWith('PROMPT '));
    check('full history replayed on divergence', promptLines.length === 2 && promptLines[1].includes('rewritten-history') && promptLines[1].includes('follow-up question'), promptLines[1] ?? '');
    const closeCount = (log.match(/RPC method=session\/close/g) ?? []).length;
    check('old ACP session closed before reopen (and only once)', closeCount === 1, `session/close count=${closeCount}`);
    const closeLine = log.split('\n').find((l) => l.startsWith('RPC method=session/close')) ?? '';
    check('session/close carries the prior ACP sessionId', closeLine.includes('"sessionId":"acp-sess-1"'), closeLine);
    check('no invalid sessionId/modelId RPCs logged', !log.includes('INVALID_SESSION_ID') && !log.includes('INVALID_MODEL_ID'), log);
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 5. Tool calling via MCP bridge + permission guard
// ---------------------------------------------------------------------------
async function testToolCalling() {
  section('5. MCP tool calling + permission guard');
  const env = await makeEnv('tools');
  try {
    const tools = [{
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the weather for a city',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
      }
    }];
    const firstMessages = [{ role: 'user', content: 'MCP_TOOL_MARK what is the weather in Paris?' }];
    const { text, chunks } = await streamText(env.pool, {
      sessionId: 'sess-tools',
      messages: firstMessages,
      tools
    });
    const flat = JSON.stringify(chunks);
    check('SSE emits tool_calls delta', flat.includes('"tool_calls"'), text.slice(0, 1500));
    check('SSE delta carries get_weather', flat.includes('get_weather'), text.slice(0, 1500));
    const tcChunk = chunks.find((c) => c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.tool_calls);
    const firstCall = tcChunk?.choices?.[0]?.delta?.tool_calls?.[0];
    check('SSE delta function name stripped of MCP prefix (exactly get_weather)', (() => {
      const name = firstCall?.function?.name;
      return (
        firstCall &&
        firstCall.type === 'function' &&
        name === 'get_weather' &&
        !String(name).includes('fatiao_client_tools__')
      );
    })(), text.slice(0, 1500));
    check('SSE tool arguments carry city Paris', String(firstCall?.function?.arguments ?? '').includes('Paris'), String(firstCall?.function?.arguments));
    const finishTool = chunks.filter((c) => c.choices && c.choices[0] && c.choices[0].finish_reason === 'tool_calls');
    check('finish_reason=tool_calls', finishTool.length === 1, text.slice(0, 1500));
    check('stream ends with [DONE]', chunks.some((c) => c.done === true));

    const callId = firstCall?.id;
    check('captured tool call has id', typeof callId === 'string' && callId.length > 0);
    const secondMessages = [
      ...firstMessages,
      {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: callId,
          type: 'function',
          function: { name: 'get_weather', arguments: '{"city":"Paris"}' }
        }]
      },
      { role: 'tool', tool_call_id: callId, name: 'get_weather', content: '{"temp":22}' }
    ];
    const second = await streamText(env.pool, {
      sessionId: 'sess-tools',
      messages: secondMessages,
      tools
    });
    const finalText = sseText(second.chunks);
    check('second request completes with final text containing real tool result', finalText.includes('{"temp":22}'), finalText.slice(0, 1000));

    const log = await readLog(env.logPath);
    check('fake-agy saw session/new with MCP server', log.includes('SESSION_NEW') && /mcpServers=1/.test(log), log.slice(0, 2000));
    check('built-in run_command DENIED by client', log.includes('PERMISSION_RESULT marker=builtin') && log.includes('"optionId":"reject_once"'), log.slice(0, 3000));
    check('client MCP tool ALLOWED by client', log.includes('PERMISSION_RESULT marker=mcp') && log.includes('"optionId":"allow_once"'), log.slice(0, 3000));
    check('no permission-gate failure logged', !log.includes('PERMISSION_GATE_FAILED'), log.slice(0, 3000));
    const listLine = log.split('\n').find((l) => l.startsWith('MCP_TOOLS_LIST ')) ?? '';
    let listParsed = null;
    try { listParsed = JSON.parse(listLine.slice('MCP_TOOLS_LIST '.length)); } catch { listParsed = null; }
    const listedTools = Array.isArray(listParsed?.result?.tools) ? listParsed.result.tools : [];
    check(
      'tools/list answered with unprefixed get_weather + alwaysLoad meta',
      listedTools.some((t) => t && t.name === 'get_weather' && t._meta?.['antigravity/alwaysLoad'] === true),
      listLine || log.slice(0, 3000)
    );
    check('tools/call captured by bridge and real result reached fake-agy', log.includes('MCP_TOOLS_CALL') && log.includes('MCP_TOOL_RESULT') && log.includes('temp\\":22'), log.slice(0, 4000));
    check('unauthorized MCP request rejected/handled', log.includes('MCP_UNAUTH') && log.includes('unauthorized'), log.slice(0, 3000));
    check('session/cancel NOT fired for suspended tool-call turn', !log.includes('SESSION_CANCEL'), log.slice(0, 4000));
    check('pool still holds the tool session', env.pool.sessions.has('sess-tools'));
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 16. MCP bridge tools registered BEFORE session/new (agy >= 1.6.1 discovery)
// ---------------------------------------------------------------------------
async function testToolsRegisteredBeforeSessionNew() {
  section('16. MCP bridge tools registered before session/new');
  process.env.AGY_PROBE_TOOLS_ON_SESSION_NEW = '1';
  const env = await makeEnv('discovery');
  try {
    const tools = [{
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the weather for a city',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
      }
    }];
    const { text } = await streamText(env.pool, {
      sessionId: 'sess-discovery',
      messages: [{ role: 'user', content: 'Reply HI' }],
      tools
    });
    check('discovery turn answered', text.includes('HI'), text.slice(0, 500));
    const log = await readLog(env.logPath);
    const line = log.split('\n').find((l) => l.startsWith('SESSION_NEW_MCP_TOOLS_LIST ')) ?? '';
    check('fake agy queried tools/list during session/new', Boolean(line), log.slice(0, 3000));
    let parsed = null;
    try {
      parsed = JSON.parse(line.slice('SESSION_NEW_MCP_TOOLS_LIST '.length));
    } catch {
      parsed = null;
    }
    const listed = Array.isArray(parsed?.result?.tools) ? parsed.result.tools : [];
    check(
      'tools/list during session/new includes unprefixed get_weather with alwaysLoad meta',
      listed.length > 0 && listed.some((t) => t && t.name === 'get_weather' && t._meta?.['antigravity/alwaysLoad'] === true),
      line || log.slice(0, 3000)
    );
  } finally {
    await env.cleanup();
    delete process.env.AGY_PROBE_TOOLS_ON_SESSION_NEW;
  }
}

// ---------------------------------------------------------------------------
// 6. Non-streaming JSON response
// ---------------------------------------------------------------------------
async function testNonStreaming() {
  section('6. Non-streaming chat.completion JSON');
  const env = await makeEnv('nonstream');
  try {
    const res = await callPool(env.pool, {
      sessionId: 'sess-json',
      messages: [{ role: 'user', content: 'TOKEN:A json please' }],
      stream: false
    });
    check('status 200', res.status === 200, String(res.status));
    check('json content-type', (res.headers.get('content-type') ?? '').includes('application/json'));
    const json = await res.json();
    check('object is chat.completion', json.object === 'chat.completion', JSON.stringify(json).slice(0, 800));
    check('choice message carries content', typeof json?.choices?.[0]?.message?.content === 'string' && json.choices[0].message.content.includes('reply-A-'), JSON.stringify(json).slice(0, 800));
    check('finish_reason stop', json?.choices?.[0]?.finish_reason === 'stop');
    check('id present', typeof json.id === 'string' && json.id.length > 0);
    check('model echoed', json.model === 'antigravity-test');
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 7. Pool cap & LRU eviction + busy exhaustion (503)
// ---------------------------------------------------------------------------
async function testPoolCapAndExhaustion() {
  section('7. Pool cap, LRU eviction, busy exhaustion');
  const env = await makeEnv('cap', 2);
  try {
    await streamText(env.pool, { sessionId: 's1', messages: [{ role: 'user', content: 'TOKEN:A s1' }] });
    await streamText(env.pool, { sessionId: 's2', messages: [{ role: 'user', content: 'TOKEN:B s2' }] });
    check('cap pool holds s1+s2', env.pool.stats().activeSessions === 2 && env.pool.sessions.has('s1') && env.pool.sessions.has('s2'), JSON.stringify(env.pool.stats()));
    const s1cwd = scratchFor(env.dataRoot, 's1');
    check('s1 scratch exists before eviction', await pathExists(s1cwd));

    await streamText(env.pool, { sessionId: 's3', messages: [{ role: 'user', content: 'TOKEN:A s3' }] });
    check('pool stays at cap (<=2)', env.pool.stats().activeSessions <= 2, JSON.stringify(env.pool.stats()));
    check('LRU idle s1 evicted', !env.pool.sessions.has('s1') && env.pool.sessions.has('s2') && env.pool.sessions.has('s3'));
    check('evicted s1 scratch removed', !(await pathExists(s1cwd)));

    // Exhaustion: occupy both slots with slow in-flight turns, then a third
    // NEW key must get HTTP 503 E_ACP_POOL_EXHAUSTED (all entries busy).
    const slow1 = streamText(env.pool, {
      sessionId: 's2',
      messages: [
        { role: 'user', content: 'TOKEN:B s2' },
        { role: 'assistant', content: 'ack s2' },
        { role: 'user', content: 'SLOW_MARK slow turn for s2' }
      ]
    });
    const slow2 = streamText(env.pool, {
      sessionId: 's3',
      messages: [
        { role: 'user', content: 'TOKEN:A s3' },
        { role: 'assistant', content: 'ack s3' },
        { role: 'user', content: 'SLOW_MARK slow turn for s3' }
      ]
    });
    const bothBusy = await waitFor(() => env.pool.stats().busySessions >= 2, 8000);
    check('both resident sessions busy', bothBusy, JSON.stringify(env.pool.stats()));

    const res = await callPool(env.pool, {
      sessionId: 's4-newcomer',
      messages: [{ role: 'user', content: 'TOKEN:A newcomer' }]
    });
    check('newcomer gets HTTP 503', res.status === 503, String(res.status));
    const errJson = await res.json().catch(() => ({}));
    check('503 body carries E_ACP_POOL_EXHAUSTED', JSON.stringify(errJson).includes('E_ACP_POOL_EXHAUSTED'), JSON.stringify(errJson));
    check('newcomer did not displace busy sessions', env.pool.sessions.has('s2') && env.pool.sessions.has('s3') && !env.pool.sessions.has('s4-newcomer'));

    const [r1, r2] = await Promise.all([slow1, slow2]);
    check('busy turns complete normally', sseText(r1.chunks).length > 0 && sseText(r2.chunks).length > 0);
    check('pool intact after drain', env.pool.stats().activeSessions === 2, JSON.stringify(env.pool.stats()));
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 8. Ephemeral session auto-cleanup
// ---------------------------------------------------------------------------
async function testEphemeralCleanup() {
  section('8. Ephemeral session auto-cleanup');
  const env = await makeEnv('ephemeral');
  try {
    const { text } = await streamText(env.pool, {
      messages: [{ role: 'user', content: 'TOKEN:A one-shot' }]
    });
    check('ephemeral turn answered', text.includes('reply-A-'), text.slice(0, 800));
    const cleaned = await waitFor(() => env.pool.stats().activeSessions === 0, 8000);
    check('ephemeral entry removed right after turn', cleaned, JSON.stringify(env.pool.stats()));
    const wsRoot = join(env.dataRoot, 'acp-workspaces');
    let leftovers = ['<missing>'];
    try {
      leftovers = await readdir(wsRoot);
    } catch {
      leftovers = [];
    }
    check('ephemeral scratch dir removed', leftovers.length === 0, leftovers.join(','));
    const log = await readLog(env.logPath);
    check('ephemeral child exited (stdin EOF)', /(STDIN_END|SESSION_CANCEL)/.test(log), log.slice(-1000));
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 9. disposeSession & disposeAll
// ---------------------------------------------------------------------------
async function testDispose() {
  section('9. disposeSession & disposeAll');
  const env = await makeEnv('dispose');
  try {
    await streamText(env.pool, { sessionId: 'sess-X', messages: [{ role: 'user', content: 'TOKEN:A x' }] });
    await streamText(env.pool, { sessionId: 'sess-Y', messages: [{ role: 'user', content: 'TOKEN:B y' }] });
    const entryX = env.pool.sessions.get('sess-X');
    const entryY = env.pool.sessions.get('sess-Y');
    check('both sessions live before dispose', Boolean(entryX) && Boolean(entryY) && env.pool.stats().activeSessions === 2, JSON.stringify(env.pool.stats()));
    const pidX = entryX.client.pid;
    const pidY = entryY.client.pid;
    const cwdX = entryX.cwd;
    const cwdY = entryY.cwd;
    const bridgeUrlX = entryX.bridge.url;
    check('pids alive before dispose', (() => { try { process.kill(pidX, 0); process.kill(pidY, 0); return true; } catch { return false; } })());
    check('scratch dirs exist before dispose', (await pathExists(cwdX)) && (await pathExists(cwdY)));

    await env.pool.disposeSession('sess-X');
    check('disposeSession removes entry', !env.pool.sessions.has('sess-X') && env.pool.sessions.has('sess-Y'));
    check('disposeSession removes scratch dir', !(await pathExists(cwdX)) && (await pathExists(cwdY)));
    const xDead = await waitFor(() => { try { process.kill(pidX, 0); return false; } catch { return true; } }, 6000);
    check('disposeSession kills child process', xDead, `pid=${pidX}`);
    check('disposeSession closes MCP bridge', await (async () => {
      try {
        const r = await fetch(bridgeUrlX, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        void r;
        return false;
      } catch {
        return true;
      }
    })());

    await env.pool.disposeAll();
    check('disposeAll empties pool', env.pool.stats().activeSessions === 0, JSON.stringify(env.pool.stats()));
    check('disposeAll removes remaining scratch', !(await pathExists(cwdY)));
    const yDead = await waitFor(() => { try { process.kill(pidY, 0); return false; } catch { return true; } }, 6000);
    check('disposeAll kills remaining child', yDead, `pid=${pidY}`);
    const wsRoot = join(env.dataRoot, 'acp-workspaces');
    let leftovers = [];
    try { leftovers = await readdir(wsRoot); } catch { leftovers = []; }
    check('no scratch leftovers after disposeAll', leftovers.length === 0, leftovers.join(','));
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 10. Concurrent cold-start capacity cap + disposeAll clears sweep timer
// ---------------------------------------------------------------------------
async function testConcurrentColdStartCap() {
  section('10. Concurrent cold-start cap + disposeAll timer cleanup');
  const { spawn: realSpawn } = await import('node:child_process');
  let spawned = 0;
  let live = 0;
  let maxLive = 0;
  const spawnFn = (cmd, args, opts) => {
    spawned += 1;
    live += 1;
    if (live > maxLive) maxLive = live;
    const child = realSpawn(cmd, args, opts);
    let settled = false;
    const onGone = () => {
      if (settled) return;
      settled = true;
      live -= 1;
    };
    child.once('exit', onGone);
    child.once('error', onGone);
    return child;
  };
  const env = await makeEnv('coldcap', 3, {
    resolveBinary: async () => {
      await sleep(40);
      return process.execPath;
    },
    spawnFn,
  });
  try {
    const results = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const res = await callPool(env.pool, {
          sessionId: `cold-${i}`,
          messages: [{ role: 'user', content: `TOKEN:A cold-${i}` }],
        });
        const text = await res.text();
        return { status: res.status, text };
      })
    );
    const success = results.filter((r) => r.status === 200);
    const exhausted = results.filter((r) => r.status === 503 && r.text.includes('E_ACP_POOL_EXHAUSTED'));
    check('exactly maxProcesses(3) cold starts succeed', success.length === 3, `200s=${success.length}`);
    check('remaining 7 fail fast with 503 E_ACP_POOL_EXHAUSTED', exhausted.length === 7, `503s=${exhausted.length}`);
    check(
      'FIFO fairness: first 3 requests (0,1,2) succeed',
      results.slice(0, 3).every((r) => r.status === 200) && success.length === 3,
      `statuses=${results.map((r) => r.status).join(',')}`
    );
    check(
      'FIFO fairness: remaining 7 requests (3..9) reject with 503',
      results.slice(3).every((r) => r.status === 503 && r.text.includes('E_ACP_POOL_EXHAUSTED')),
      `statuses=${results.map((r) => r.status).join(',')}`
    );
    check('active child processes never exceeded maxProcesses', maxLive <= 3, `maxLive=${maxLive}`);
    check('at most 3 cold-start processes were spawned', spawned <= 3, `spawned=${spawned}`);
    check('pool activeSessions stays <= maxProcesses', env.pool.stats().activeSessions <= 3, JSON.stringify(env.pool.stats()));
  } finally {
    await env.cleanup();
  }

  // disposeAll must clear the sweep interval (no timer leak across pool recreation).
  const dir = await mkdtemp(join(tmpdir(), 'fatiao-acp-timer-'));
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  let captured = null;
  let clearedCount = 0;
  globalThis.setInterval = (fn, ms, ...args) => {
    const handle = realSetInterval(fn, ms, ...args);
    captured = handle;
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    if (captured !== null && handle === captured) clearedCount += 1;
    return realClearInterval(handle);
  };
  try {
    const pool = createAcpSessionPool({
      dataRoot: join(dir, 'data'),
      resolveBinary: async () => process.execPath,
      idleTtlMs: 1000,
    });
    check('pool created and sweep interval captured', captured !== null);
    await pool.disposeAll();
    check('disposeAll clears the sweep interval timer', clearedCount === 1, `clearedCount=${clearedCount}`);
  } finally {
    if (captured !== null && clearedCount === 0) realClearInterval(captured);
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 11. Sharing isolation: local-first reservation + anti-eviction
// ---------------------------------------------------------------------------
async function testSharingLocalFirstAndAntiEviction() {
  section('11. Sharing local-first slot reservation + anti-eviction');
  const env = await makeEnv('sharing-local', 4, { maxSharingProcesses: 2 });
  try {
    // Warm two idle local sessions; they must survive a sharing burst even
    // when the pool reaches maxProcesses(4).
    await streamText(env.pool, { sessionId: 'local-1', messages: [{ role: 'user', content: 'TOKEN:A local one' }] });
    await streamText(env.pool, { sessionId: 'local-2', messages: [{ role: 'user', content: 'TOKEN:B local two' }] });
    const local1 = env.pool.sessions.get('local-1');
    const local2 = env.pool.sessions.get('local-2');
    check('local sessions warm', Boolean(local1) && Boolean(local2));
    const local1Pid = local1?.client.pid;
    const local2Pid = local2?.client.pid;

    const slowSharing = (label) =>
      streamText(env.pool, {
        headers: { 'x-fatiao-sharing': '1' },
        messages: [{ role: 'user', content: `TOKEN:A SLOW_MARK sharing ${label}` }]
      });
    const s1 = slowSharing('one');
    const s2 = slowSharing('two');
    const twoBusy = await waitFor(() => env.pool.stats().busySessions >= 2, 8000);
    check('two sharing turns busy', twoBusy, JSON.stringify(env.pool.stats()));
    check('pool at max with 2 local + 2 sharing', env.pool.stats().activeSessions === 4, JSON.stringify(env.pool.stats()));

    // Excess sharing burst while at cap: must never evict an idle local.
    const burst = await Promise.all([
      callPool(env.pool, { headers: { 'x-fatiao-sharing': '1' }, messages: [{ role: 'user', content: 'TOKEN:A burst 1' }] }),
      callPool(env.pool, { headers: { 'x-fatiao-sharing': '1' }, messages: [{ role: 'user', content: 'TOKEN:A burst 2' }] })
    ]);
    check('excess sharing requests rejected 503', burst.every((r) => r.status === 503), burst.map((r) => r.status).join(','));
    check(
      'warm idle local sessions never evicted by sharing burst',
      env.pool.sessions.get('local-1') === local1 &&
        env.pool.sessions.get('local-2') === local2 &&
        local1?.client.pid === local1Pid &&
        local2?.client.pid === local2Pid &&
        !local1?.client.isClosed &&
        !local2?.client.isClosed
    );
    const [r1, r2] = await Promise.all([s1, s2]);
    check('busy sharing turns complete', sseText(r1.chunks).length > 0 && sseText(r2.chunks).length > 0);
    const settled = await waitFor(() => env.pool.stats().activeSessions === 2, 8000);
    check('ephemeral sharing entries cleaned, locals remain', settled && env.pool.sessions.has('local-1') && env.pool.sessions.has('local-2'), JSON.stringify(env.pool.stats()));
  } finally {
    await env.cleanup();
  }
}

async function testSharingCapExhaustionAndLocalAdmission() {
  section('12. Sharing cap exhaustion (503) while local still succeeds (200)');
  const env = await makeEnv('sharing-cap', 4, { maxSharingProcesses: 2 });
  try {
    const slowSharing = (label) =>
      streamText(env.pool, {
        headers: { 'x-fatiao-sharing': '1' },
        messages: [{ role: 'user', content: `TOKEN:A SLOW_MARK sharing ${label}` }]
      });
    const s1 = slowSharing('cap-1');
    const s2 = slowSharing('cap-2');
    const twoBusy = await waitFor(() => env.pool.stats().busySessions >= 2, 8000);
    check('two sharing turns occupy both sharing slots', twoBusy && env.pool.stats().activeSessions === 2, JSON.stringify(env.pool.stats()));

    const third = await callPool(env.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages: [{ role: 'user', content: 'TOKEN:A sharing overflow' }]
    });
    check('3rd sharing gets HTTP 503', third.status === 503, String(third.status));
    const errJson = await third.json().catch(() => ({}));
    check('3rd sharing body is E_ACP_POOL_EXHAUSTED', JSON.stringify(errJson).includes('E_ACP_POOL_EXHAUSTED'), JSON.stringify(errJson));

    const local = await callPool(env.pool, {
      sessionId: 'local-during-sharing',
      messages: [{ role: 'user', content: 'TOKEN:B local concurrent' }]
    });
    check('concurrent local request still succeeds HTTP 200', local.status === 200, String(local.status));
    const localText = await local.text();
    check('local response answered', localText.includes('reply-B-'), localText.slice(0, 500));

    const [r1, r2] = await Promise.all([s1, s2]);
    check('both sharing turns complete', sseText(r1.chunks).length > 0 && sseText(r2.chunks).length > 0);
  } finally {
    await env.cleanup();
  }
}

async function testSharingSessionIdCollisionIsolation() {
  section('13. Sharing request with same session id is isolated from local entry');
  const env = await makeEnv('sharing-collision', 4, { maxSharingProcesses: 2 });
  try {
    await streamText(env.pool, {
      sessionId: 'shared-key',
      messages: [{ role: 'user', content: 'TOKEN:A local warm' }]
    });
    const localEntry = env.pool.sessions.get('shared-key');
    check('local entry exists', Boolean(localEntry));
    const localPid = localEntry?.client.pid;
    const localCwd = localEntry?.cwd;

    const sharingPromise = streamText(env.pool, {
      headers: { 'x-fatiao-sharing': '1', 'x-fatiao-session-id': 'shared-key' },
      messages: [{ role: 'user', content: 'TOKEN:B SLOW_MARK sharing same-id' }]
    });
    const sharingKeyVisible = await waitFor(
      () => [...env.pool.sessions.keys()].some((k) => k.startsWith('sharing:')),
      8000
    );
    const sharingKey = [...env.pool.sessions.keys()].find((k) => k.startsWith('sharing:'));
    check('sharing request gets its own ephemeral sharing: key', sharingKeyVisible && Boolean(sharingKey), [...env.pool.sessions.keys()].join(','));
    const sharingEntry = sharingKey ? env.pool.sessions.get(sharingKey) : undefined;
    check(
      'sharing entry is isolated from local entry',
      Boolean(sharingEntry) &&
        sharingEntry !== localEntry &&
        sharingEntry?.origin === 'sharing' &&
        sharingEntry?.client.pid !== localPid &&
        sharingEntry?.cwd !== localCwd &&
        env.pool.sessions.get('shared-key') === localEntry
    );
    const sharing = await sharingPromise;
    const sharingText = sseText(sharing.chunks);
    check('sharing response came from isolated process', sharingText.includes('reply-B-') && !sharingText.includes(`pid${localPid}`), sharingText.slice(0, 800));
    check('local entry intact after sharing turn', env.pool.sessions.get('shared-key') === localEntry && localEntry?.client.pid === localPid && !localEntry?.client.isClosed);
    check('sharing ephemeral entry cleaned up', ![...env.pool.sessions.keys()].some((k) => k.startsWith('sharing:')));

    const followUp = await streamText(env.pool, {
      sessionId: 'shared-key',
      messages: [
        { role: 'user', content: 'TOKEN:A local warm' },
        { role: 'assistant', content: 'ack' },
        { role: 'user', content: 'TOKEN:A local follow-up' }
      ]
    });
    const followText = sseText(followUp.chunks);
    check('local entry continues on same process after sharing', followText.includes(`pid${localPid}`), followText.slice(0, 800));
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 14. agy >= 1.6.1 wrapped call_mcp_tool permission gate
// ---------------------------------------------------------------------------
async function testWrappedMcpPermission() {
  section('14. agy 1.6.1 wrapped call_mcp_tool permission gate');
  const client = new AcpStdioClient(process.execPath, HERE, {
    argsOverride: ['-e', ''],
    env: { PATH: process.env.PATH ?? '' }
  });
  const options = [
    { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' }
  ];
  const ask = (toolCall) => client.permissionResponse({ toolCall, options });
  const isAllowed = (r) =>
    r?.outcome?.outcome === 'selected' && r.outcome.optionId === 'allow_once';
  const isDenied = (r) =>
    (r?.outcome?.outcome === 'selected' && r.outcome.optionId === 'reject_once') ||
    r?.outcome?.outcome === 'cancelled';
  try {
    const wrapped = (args, rawInput, extra = {}) => ({
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool fatiao_client_tools__ping',
      args,
      ...(rawInput !== undefined ? { rawInput } : {}),
      ...extra
    });
    const okPayload = {
      ServerName: 'fatiao_client_tools',
      ToolName: 'fatiao_client_tools__ping'
    };
    check(
      'wrapped call_mcp_tool allowed for our server/tool',
      isAllowed(ask(wrapped(okPayload, okPayload)))
    );
    check(
      'wrapped call_mcp_tool denied for other server',
      isDenied(
        ask(
          wrapped({
            ServerName: 'other_server',
            ToolName: 'fatiao_client_tools__ping'
          })
        )
      )
    );
    check(
      'wrapped call_mcp_tool denied for non-prefixed tool',
      isDenied(
        ask(
          wrapped({
            ServerName: 'fatiao_client_tools',
            ToolName: 'other__tool'
          })
        )
      )
    );
    check(
      'wrapped call_mcp_tool denied when rawInput points to other server',
      isDenied(
        ask(
          wrapped(okPayload, {
            ServerName: 'other_server',
            ToolName: 'fatiao_client_tools__ping'
          })
        )
      )
    );
    check(
      'non-MCP run_command with MCP-looking title/args denied',
      isDenied(
        ask({
          name: 'run_command',
          kind: 'execute',
          title: 'MCP Tool fatiao_client_tools__ping',
          args: okPayload
        })
      )
    );
  } finally {
    await client.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 15. Sharing-mode usage normalization + local preservation
// ---------------------------------------------------------------------------
async function testSharingUsageNormalization() {
  section('15. Sharing-mode usage normalization + local preservation');
  const env = await makeEnv('sharing-usage', 4, { maxSharingProcesses: 2 });
  try {
    const sharingHeaders = { 'x-fatiao-sharing': '1' };
    const shortMessages = [{ role: 'user', content: 'Reply HI' }];

    const nonStream = await callPool(env.pool, {
      headers: sharingHeaders,
      messages: shortMessages,
      stream: false,
      extra: { max_tokens: 128 }
    });
    check('sharing non-stream status 200', nonStream.status === 200, String(nonStream.status));
    const nonStreamJson = await nonStream.json();
    const nu = nonStreamJson.usage ?? {};
    check(
      'sharing non-stream prompt_tokens bounded to caller estimate (not 11642)',
      nu.prompt_tokens > 0 && nu.prompt_tokens <= 30 && nu.prompt_tokens !== 11642,
      JSON.stringify(nu)
    );
    check(
      'sharing non-stream completion_tokens clamped to max_tokens 128 (not 524)',
      nu.completion_tokens > 0 && nu.completion_tokens <= 128 && nu.completion_tokens !== 524,
      JSON.stringify(nu)
    );

    const streamed = await streamText(env.pool, {
      headers: sharingHeaders,
      messages: shortMessages,
      extra: { max_tokens: 128, stream_options: { include_usage: true } }
    });
    const usageChunk = streamed.chunks.find((c) => c && c.usage);
    const su = usageChunk?.usage ?? {};
    check(
      'sharing stream prompt_tokens bounded to caller estimate (not 11642)',
      su.prompt_tokens > 0 && su.prompt_tokens <= 30 && su.prompt_tokens !== 11642,
      JSON.stringify(usageChunk)
    );
    check(
      'sharing stream completion_tokens clamped to max_tokens 128 (not 524)',
      su.completion_tokens > 0 && su.completion_tokens <= 128 && su.completion_tokens !== 524,
      JSON.stringify(usageChunk)
    );

    const localRes = await callPool(env.pool, {
      sessionId: 'local-usage-verbatim',
      messages: [{ role: 'user', content: 'TOKEN:A local usage' }],
      stream: false
    });
    check('local status 200', localRes.status === 200, String(localRes.status));
    const localJson = await localRes.json();
    const lu = localJson.usage ?? {};
    check(
      'local usage preserved verbatim (prompt 11, completion 7, total 18)',
      lu.prompt_tokens === 11 && lu.completion_tokens === 7 && lu.total_tokens === 18,
      JSON.stringify(lu)
    );

    const tools = [{
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the weather for a city',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
      }
    }];
    const cancelled = await callPool(env.pool, {
      headers: sharingHeaders,
      messages: [{ role: 'user', content: 'MCP_TOOL_MARK what is the weather in Paris?' }],
      tools,
      stream: false
    });
    check('sharing suspended tool-call status 200', cancelled.status === 200, String(cancelled.status));
    const cancelledJson = await cancelled.json();
    const cu = cancelledJson.usage ?? {};
    check(
      'sharing suspended tool-call reports valid non-zero usage',
      cu.prompt_tokens > 0 && cu.completion_tokens > 0,
      JSON.stringify(cu)
    );
    await env.cleanup();
  } finally {
    await env.cleanup();
  }
}

async function testToolHistoryReplaySerialization() {
  section('17. Tool-call history replay serialization (stateless/sharing)');
  const messages = [
    { role: 'user', content: 'What is the weather in Paris?' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_w1',
          type: 'function',
          function: { name: 'get_weather', arguments: '{"city":"Paris"}' }
        }
      ]
    },
    {
      role: 'tool',
      tool_call_id: 'call_w1',
      name: 'get_weather',
      content: '{"temp":22}'
    }
  ];

  // Direct unit assertions on buildPromptText.
  const direct = buildPromptText(messages);
  check('direct: assistant tool_call includes id/name/args', direct.includes('Assistant [tool_call id=call_w1]: get_weather({"city":"Paris"})'), direct);
  check('direct: tool result includes tool_call_id + name', direct.includes('Tool result [tool_call_id=call_w1 name=get_weather]: {"temp":22}'), direct);
  check('direct: no empty Assistant line for tool-call-only assistant', !direct.includes('Assistant: \n') && !direct.includes('Assistant: '), direct);
  const objArgs = buildPromptText([
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', function: { name: 'lookup', arguments: { q: 'x' } } }] }
  ]);
  check('direct: object arguments stringified + id omitted when empty', objArgs.includes('Assistant [tool_call id=c2]: lookup({"q":"x"})') && buildPromptText([{ role: 'assistant', content: '', tool_calls: [{ function: { name: 'noid', arguments: '{}' } }] }]).includes('Assistant [tool_call]: noid({})'), objArgs);

  const env = await makeEnv('tool-replay');
  try {
    const { text } = await streamText(env.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages,
      stream: false
    });
    check('sharing replay turn answered', text.includes('reply-'), text.slice(0, 500));
    const log = await readLog(env.logPath);
    const promptLine = log.split('\n').find((l) => l.startsWith('PROMPT ')) ?? '';
    const marker = ' text=';
    const idx = promptLine.indexOf(marker);
    let promptText = '';
    try {
      promptText = JSON.parse(promptLine.slice(idx + marker.length));
    } catch {
      promptText = '';
    }
    check('prompt logged by fake-agy parsed', promptText.length > 0, promptLine.slice(0, 2000));
    check('prompt includes assistant tool_call name/args/id', promptText.includes('Assistant [tool_call id=call_w1]: get_weather({"city":"Paris"})'), promptText);
    check('prompt includes tool result tool_call_id + name', promptText.includes('Tool result [tool_call_id=call_w1 name=get_weather]: {"temp":22}'), promptText);
    check('prompt includes stateless tool-history replay instruction', promptText.includes(TOOL_HISTORY_REPLAY_INSTRUCTION), promptText);
    check('prompt does NOT contain empty Assistant line before tool_call', !promptText.includes('Assistant: \n') && !/Assistant: \s*Assistant \[tool_call/.test(promptText), promptText);
  } finally {
    await env.cleanup();
  }
}

async function testRealtimeIncrementalStreaming() {
  section('18. Real-time incremental SSE streaming + ephemeral cleanup');
  const env = await makeEnv('realtime-stream');
  try {
    const res = await callPool(env.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages: [{ role: 'user', content: 'STREAM_DELAY_MARK please stream' }],
      extra: { stream_options: { include_usage: true } }
    });
    const resolvedAt = Date.now();
    check('stream status 200', res.status === 200, String(res.status));
    check('stream content-type is SSE', (res.headers.get('content-type') ?? '').includes('text/event-stream'));
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const events = [];
    let firstAt = 0;
    let thirdAt = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const now = Date.now();
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n\n');
      while (idx >= 0) {
        const block = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 2);
        if (block.startsWith('data:')) {
          const payload = block.slice('data:'.length).trim();
          if (payload === '[DONE]') {
            events.push({ done: true, t: now });
          } else {
            try {
              events.push({ ...JSON.parse(payload), t: now });
            } catch {
              events.push({ unparseable: payload, t: now });
            }
          }
          if (!firstAt && payload.includes('think-1')) firstAt = now;
          if (!thirdAt && payload.includes('part-2')) thirdAt = now;
        }
        idx = buffer.indexOf('\n\n');
      }
    }
    const reasoningIdx = events.findIndex((e) => e?.choices?.[0]?.delta?.reasoning_content === 'think-1');
    const part1Idx = events.findIndex((e) => e?.choices?.[0]?.delta?.content === 'part-1');
    const part2Idx = events.findIndex((e) => e?.choices?.[0]?.delta?.content === 'part-2');
    const stopIdx = events.findIndex((e) => e?.choices?.[0]?.finish_reason === 'stop');
    const usageIdx = events.findIndex((e) => e && e.usage);
    const doneIdx = events.findIndex((e) => e.done === true);
    check('reasoning_content chunk received', reasoningIdx >= 0, JSON.stringify(events).slice(0, 1200));
    check('content part-1 + part-2 received', part1Idx >= 0 && part2Idx >= 0, JSON.stringify(events).slice(0, 1200));
    check('chunks in order: reasoning -> part-1 -> part-2 -> stop -> usage -> [DONE]',
      reasoningIdx >= 0 && reasoningIdx < part1Idx && part1Idx < part2Idx && part2Idx < stopIdx && stopIdx < usageIdx && usageIdx < doneIdx,
      JSON.stringify(events).slice(0, 1500));
    check('usage chunk present with sharing-normalized prompt_tokens', (events[usageIdx]?.usage?.prompt_tokens ?? 0) > 0 && events[usageIdx].usage.prompt_tokens <= 30, JSON.stringify(events[usageIdx]));
    check('first chunk arrived before handleChatCompletions turned? resolution precedes part-2', thirdAt > 0 && thirdAt - resolvedAt >= 250, `resolvedAt=${resolvedAt} thirdAt=${thirdAt} delta=${thirdAt - resolvedAt}`);
    check('chunk 1 arrived >=250ms before chunk 3 (real-time streaming)', firstAt > 0 && thirdAt > 0 && thirdAt - firstAt >= 250, `firstAt=${firstAt} thirdAt=${thirdAt} delta=${thirdAt - firstAt}`);
    const cleaned = await waitFor(() => env.pool.stats().activeSessions === 0, 3000);
    check('sharing ephemeral entry removed after stream EOF', cleaned, JSON.stringify(env.pool.stats()));
    const wsRoot = join(env.dataRoot, 'acp-workspaces');
    let leftovers = [];
    try { leftovers = await readdir(wsRoot); } catch { leftovers = []; }
    check('ephemeral scratch dir cleaned after stream EOF', leftovers.length === 0, leftovers.join(','));
  } finally {
    await env.cleanup();
  }
}

async function testPreFirstChunkStreamError() {
  section('19. Pre-first-chunk streaming error preservation');
  const env = await makeEnv('stream-error');
  try {
    const res = await callPool(env.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages: [{ role: 'user', content: 'STREAM_ERR_MARK trigger 429' }]
    });
    check('pre-first-chunk error returns HTTP 429 (not 200 SSE)', res.status === 429, String(res.status));
    check('error response is JSON', (res.headers.get('content-type') ?? '').includes('application/json'), res.headers.get('content-type') ?? '');
    const json = await res.json().catch(() => ({}));
    check('429 JSON carries E_ACP_RATE_LIMITED', JSON.stringify(json).includes('E_ACP_RATE_LIMITED'), JSON.stringify(json));
    const cleaned = await waitFor(() => env.pool.stats().activeSessions === 0, 3000);
    check('ephemeral entry cleaned after pre-chunk error', cleaned && env.pool.stats().busySessions === 0, JSON.stringify(env.pool.stats()));
  } finally {
    await env.cleanup();
  }
}

async function testConsumerStreamCancel() {
  section('20. Consumer stream cancellation');
  const env = await makeEnv('stream-cancel');
  try {
    const res = await callPool(env.pool, {
      sessionId: 'sess-cancel',
      messages: [{ role: 'user', content: 'STREAM_DELAY_MARK cancel me' }]
    });
    check('cancel test stream status 200', res.status === 200, String(res.status));
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let sawFirst = false;
    while (!sawFirst) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('think-1')) sawFirst = true;
    }
    check('first chunk arrived before cancel', sawFirst, buffer.slice(0, 500));
    const entry = env.pool.sessions.get('sess-cancel');
    await reader.cancel();
    let cancelLogged = false;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const log = await readLog(env.logPath);
      if (log.includes('SESSION_CANCEL')) { cancelLogged = true; break; }
      await sleep(40);
    }
    check('SESSION_CANCEL sent to fake-agy on consumer cancel', cancelLogged, (await readLog(env.logPath)).slice(-1200));
    const unbusied = await waitFor(() => entry && entry.busy === false, 4000);
    check('entry.busy returns to false after consumer cancel', unbusied, JSON.stringify(entry ? { busy: entry.busy } : {}));
  } finally {
    await env.cleanup();
  }
}


// ---------------------------------------------------------------------------
// 21. Sequential & parallel suspended tool continuation + cumulative delta
// ---------------------------------------------------------------------------
async function testSequentialAndParallelToolContinuation() {
  section('21. Sequential & parallel suspended tool continuation + cumulative delta cached_tokens');
  const tools = [
    {
      type: 'function',
      function: {
        name: 'get_alpha', description: 'Returns 17',
        parameters: { type: 'object', properties: { n: { type: 'number' } } }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_beta', description: 'Returns 25',
        parameters: { type: 'object', properties: { n: { type: 'number' } } }
      }
    }
  ];

  const env = await makeEnv('seq-multi');
  try {
    const firstMessages = [{ role: 'user', content: 'SEQ_MULTI_MARK compute sum' }];
    const r1 = await streamText(env.pool, {
      sessionId: 'sess-seq', messages: firstMessages, tools
    });
    const tc1 = r1.chunks.find((c) => c.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls;
    check('21a request1 returns single get_alpha tool_call', Array.isArray(tc1) && tc1.length === 1 && tc1[0].function?.name === 'get_alpha', JSON.stringify(tc1));
    const idAlpha = tc1?.[0]?.id;
    const argsAlpha = tc1?.[0]?.function?.arguments ?? '{"n":1}';

    const msg2 = [
      ...firstMessages,
      {
        role: 'assistant', content: '',
        tool_calls: [{ id: idAlpha, type: 'function', function: { name: 'get_alpha', arguments: argsAlpha } }]
      },
      { role: 'tool', tool_call_id: idAlpha, name: 'get_alpha', content: '17' }
    ];
    const r2 = await streamText(env.pool, { sessionId: 'sess-seq', messages: msg2, tools });
    const tc2 = r2.chunks.find((c) => c.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls;
    check('21a request2 returns single get_beta tool_call', Array.isArray(tc2) && tc2.length === 1 && tc2[0].function?.name === 'get_beta', JSON.stringify(tc2));
    const idBeta = tc2?.[0]?.id;
    const argsBeta = tc2?.[0]?.function?.arguments ?? '{"n":2}';

    const msg3 = [
      ...msg2,
      {
        role: 'assistant', content: '',
        tool_calls: [{ id: idBeta, type: 'function', function: { name: 'get_beta', arguments: argsBeta } }]
      },
      { role: 'tool', tool_call_id: idBeta, name: 'get_beta', content: '25' }
    ];
    const r3 = await streamText(env.pool, {
      sessionId: 'sess-seq', messages: msg3, tools,
      extra: { stream_options: { include_usage: true } }
    });
    const finalText = sseText(r3.chunks);
    check('21a request3 receives final text sum=42', finalText.includes('sum=42'), finalText.slice(0, 800));
    const usageChunk = r3.chunks.find((c) => c && c.usage);
    const u3 = usageChunk?.usage ?? {};
    check('21a request3 delta cached_tokens > 0', (u3.prompt_tokens_details?.cached_tokens ?? 0) > 0, JSON.stringify(u3));
    check(
      '21a request3 delta usage exact local values',
      u3.prompt_tokens === 12479 &&
        u3.completion_tokens === 111 &&
        u3.prompt_tokens_details?.cached_tokens === 10065,
      JSON.stringify(u3)
    );
    const log = await readLog(env.logPath);
    const count = (re) => (log.match(re) ?? []).length;
    check('21a SESSION_NEW === 1', count(/SESSION_NEW/g) === 1, log.slice(0, 3000));
    check('21a PROMPT === 1', count(/^PROMPT /gm) === 1, log.slice(0, 3000));
    check('21a SESSION_CANCEL === 0', count(/SESSION_CANCEL/g) === 0, log.slice(0, 3000));
    check('21a fake-agy received alpha=17 and beta=25', log.includes('SEQ_ALPHA_RESULT') && log.includes('"text":"17"') && log.includes('SEQ_BETA_RESULT') && log.includes('"text":"25"'), log.slice(0, 4000));
  } finally {
    await env.cleanup();
  }

  const envP = await makeEnv('parallel-tools');
  try {
    const firstMessages = [{ role: 'user', content: 'PARALLEL_TOOL_MARK run both tools' }];
    const r1 = await streamText(envP.pool, {
      sessionId: 'sess-par', messages: firstMessages, tools
    });
    const tc = r1.chunks.find((c) => c.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls ?? [];
    check('21b parallel request1 returns tool_calls.length === 2', Array.isArray(tc) && tc.length === 2, JSON.stringify(tc));
    const names = tc.map((c) => c.function?.name).sort();
    check('21b parallel tool calls are get_alpha + get_beta', names.includes('get_alpha') && names.includes('get_beta'), JSON.stringify(names));
    const byName = new Map(tc.map((c) => [c.function?.name, c]));
    const alpha = byName.get('get_alpha');
    const beta = byName.get('get_beta');
    const secondMessages = [
      ...firstMessages,
      {
        role: 'assistant', content: '',
        tool_calls: [
          { id: alpha?.id, type: 'function', function: { name: 'get_alpha', arguments: alpha?.function?.arguments ?? '{"n":1}' } },
          { id: beta?.id, type: 'function', function: { name: 'get_beta', arguments: beta?.function?.arguments ?? '{"n":2}' } }
        ]
      },
      { role: 'tool', tool_call_id: alpha?.id, name: 'get_alpha', content: '17' },
      { role: 'tool', tool_call_id: beta?.id, name: 'get_beta', content: '25' }
    ];
    const r2 = await streamText(envP.pool, { sessionId: 'sess-par', messages: secondMessages, tools });
    const text2 = sseText(r2.chunks);
    check('21b parallel request2 returns combined final text', text2.includes('combined=42'), text2.slice(0, 800));
    const log = await readLog(envP.logPath);
    const count = (re) => (log.match(re) ?? []).length;
    check('21b both concurrent tool results reached fake-agy', log.includes('PARALLEL_ALPHA_RESULT') && log.includes('"text":"17"') && log.includes('PARALLEL_BETA_RESULT') && log.includes('"text":"25"'), log.slice(0, 4000));
    check('21b SESSION_NEW === 1 and PROMPT === 1 and SESSION_CANCEL === 0', count(/SESSION_NEW/g) === 1 && count(/^PROMPT /gm) === 1 && count(/SESSION_CANCEL/g) === 0, log.slice(0, 3000));
  } finally {
    await envP.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 22. Diverged / abandoned suspended turn recovery + tool result timeout
// ---------------------------------------------------------------------------
async function testDivergedAndTimeoutRecovery() {
  section('22. Diverged / abandoned suspended turn recovery + toolResultTimeoutMs');
  const tools = [{
    type: 'function',
    function: {
      name: 'get_alpha', description: 'Returns 17',
      parameters: { type: 'object', properties: { n: { type: 'number' } } }
    }
  }];
  const env = await makeEnv('diverged-tools');
  try {
    const r1 = await streamText(env.pool, {
      sessionId: 'sess-div',
      messages: [{ role: 'user', content: 'DIVERGED_TOOL_MARK hold this call' }],
      tools
    });
    const tc = r1.chunks.find((c) => c.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls;
    check('22a request1 suspended on get_alpha', Array.isArray(tc) && tc.length === 1 && tc[0].function?.name === 'get_alpha', JSON.stringify(tc));

    const r2 = await streamText(env.pool, {
      sessionId: 'sess-div',
      messages: [{ role: 'user', content: 'diverged follow-up without tool result' }],
      tools
    });
    check('22a diverged request2 answered cleanly', r2.res.status === 200 && sseText(r2.chunks).includes('reply-'), sseText(r2.chunks).slice(0, 500));
    const log = await readLog(env.logPath);
    check('22a suspended turn aborted with SESSION_CANCEL', log.includes('SESSION_CANCEL'), log.slice(0, 4000));
    check('22a pending HTTP MCP call rejected on abort', log.includes('DIVERGED_TOOL_RESULT') && log.includes('"isError":true'), log.slice(0, 4000));
    const newCount = (log.match(/SESSION_NEW/g) ?? []).length;
    check('22a reopened fresh ACP session after divergence (SESSION_NEW=2)', newCount === 2, `SESSION_NEW=${newCount}\n${log.slice(0, 3000)}`);
    check('22a pool holds live entry after recovery', env.pool.sessions.has('sess-div') && env.pool.stats().busySessions === 0, JSON.stringify(env.pool.stats()));
  } finally {
    await env.cleanup();
  }

  const envT = await makeEnv('timeout-tool', undefined, { toolResultTimeoutMs: 150 });
  try {
    const res = await callPool(envT.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages: [{ role: 'user', content: 'TIMEOUT_TOOL_MARK wait forever' }],
      tools
    });
    check('22b ephemeral sharing tool request status 200', res.status === 200, String(res.status));
    const body = await res.text();
    check('22b response emitted tool_calls before timeout', body.includes('get_alpha') && body.includes('tool_calls'), body.slice(0, 800));
    const cleaned = await waitFor(() => envT.pool.stats().activeSessions === 0, 6000);
    check('22b toolResultTimeoutMs aborts + disposes ephemeral session', cleaned && envT.pool.stats().busySessions === 0, JSON.stringify(envT.pool.stats()));
    const wsRoot = join(envT.dataRoot, 'acp-workspaces');
    let leftovers = [];
    const scratchDeadline = Date.now() + 5000;
    while (Date.now() < scratchDeadline) {
      try { leftovers = await readdir(wsRoot); } catch { leftovers = []; }
      if (leftovers.length === 0) break;
      await sleep(40);
    }
    check('22b timeout cleanup removes scratch dir', leftovers.length === 0, leftovers.join(','));
    const log = await readLog(envT.logPath);
    check('22b timeout rejection logged + session cancelled', log.includes('TIMEOUT_TOOL_RESULT') && log.includes('"isError":true') && log.includes('SESSION_CANCEL'), log.slice(0, 4000));
  } finally {
    await envT.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 23. Sharing session pooling via prompt_cache_key + isolation + no-key tool resume
// ---------------------------------------------------------------------------
async function testSharingPoolingAndNoKeyToolResume() {
  section('23. Sharing session pooling via prompt_cache_key + conversation isolation + no-key tool resume');
  const env = await makeEnv('sharing-pool', 6, { maxSharingProcesses: 4 });
  try {
    const local = await streamText(env.pool, {
      sessionId: 'local-bystander',
      messages: [{ role: 'user', content: 'TOKEN:B local untouched' }]
    });
    check('23a local bystander warmed', sseText(local.chunks).includes('reply-B-'), sseText(local.chunks).slice(0, 300));
    const localEntry = env.pool.sessions.get('local-bystander');
    const localPid = localEntry?.client.pid;

    const sharingHeaders = { 'x-fatiao-sharing': '1' };
    const firstUser = { role: 'user', content: 'Reply HI sharing conversation A first' };
    const r1 = await streamText(env.pool, {
      headers: sharingHeaders,
      messages: [firstUser],
      extra: { prompt_cache_key: 'ft_abc' }
    });
    const reply1 = sseText(r1.chunks);
    check('23a first sharing cached turn answered', reply1.includes('HI'), reply1.slice(0, 300));
    const cacheEntries = [...env.pool.sessions.entries()].filter(([k]) => k.startsWith('sharing:cache:'));
    check('23a first sharing turn pooled under sharing:cache key', cacheEntries.length === 1, [...env.pool.sessions.keys()].join(','));
    const [cacheKey, sharingEntry] = cacheEntries[0] ?? [];
    const sharingPid = sharingEntry?.client.pid;
    check('23a sharing cache entry is non-ephemeral + sharing origin', sharingEntry?.ephemeral === false && sharingEntry?.origin === 'sharing', JSON.stringify({ ephemeral: sharingEntry?.ephemeral, origin: sharingEntry?.origin }));

    const r2 = await streamText(env.pool, {
      headers: sharingHeaders,
      messages: [
        firstUser,
        { role: 'assistant', content: 'HI' },
        { role: 'user', content: 'Reply HI sharing conversation A follow-up' }
      ],
      extra: { prompt_cache_key: 'ft_abc' }
    });
    check('23a second sharing cached turn answered', sseText(r2.chunks).includes('HI'), sseText(r2.chunks).slice(0, 300));
    check(
      '23a same conversation reuses same PID and ACP session',
      env.pool.sessions.get(cacheKey) === sharingEntry &&
        env.pool.sessions.get(cacheKey)?.client.pid === sharingPid,
      `key=${cacheKey} pid=${sharingPid}`
    );
    let log = await readLog(env.logPath);
    check('23a SESSION_NEW === 2 after local + reused sharing (pooled)', (log.match(/SESSION_NEW/g) ?? []).length === 2, log.slice(0, 4000));

    const r3 = await streamText(env.pool, {
      headers: sharingHeaders,
      messages: [{ role: 'user', content: 'Reply HI completely different first message' }],
      extra: { prompt_cache_key: 'ft_abc' }
    });
    check('23a different conversation same cache key answered', sseText(r3.chunks).includes('HI'), sseText(r3.chunks).slice(0, 300));
    const cacheEntries2 = [...env.pool.sessions.entries()].filter(([k]) => k.startsWith('sharing:cache:'));
    check('23a different conversation gets distinct sharing:cache key + PID', (() => {
      const other = cacheEntries2.find(([k]) => k !== cacheKey);
      return Boolean(other) && other[1].client.pid !== sharingPid && other[1].origin === 'sharing';
    })(), [...env.pool.sessions.keys()].join(','));
    log = await readLog(env.logPath);
    check('23a SESSION_NEW === 3 after distinct conversation', (log.match(/SESSION_NEW/g) ?? []).length === 3, log.slice(0, 4000));
    const localAfter = env.pool.sessions.get('local-bystander');
    check(
      '23a local session completely untouched',
      localAfter === localEntry &&
        localAfter?.client.pid === localPid &&
        !localAfter?.client.isClosed &&
        localAfter?.origin === 'local',
      JSON.stringify({ same: localAfter === localEntry, pid: localAfter?.client.pid })
    );
  } finally {
    await env.cleanup();
  }

  const envT = await makeEnv('sharing-tool-resume', 6, { maxSharingProcesses: 4 });
  try {
    const tools = [{
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the weather for a city',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
      }
    }];
    const firstMessages = [{ role: 'user', content: 'MCP_TOOL_MARK sharing tool resume' }];
    const r1 = await streamText(envT.pool, { headers: { 'x-fatiao-sharing': '1' }, messages: firstMessages, tools });
    const tc1 = r1.chunks.find((c) => c.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls;
    check('23b sharing no-key tool request suspends with get_weather', Array.isArray(tc1) && tc1.length === 1 && tc1[0].function?.name === 'get_weather', JSON.stringify(tc1));
    const callId = tc1?.[0]?.id;
    const sharingKeys = [...envT.pool.sessions.keys()].filter((k) => k.startsWith('sharing:'));
    check('23b sharing entry uses ephemeral sharing key without prompt_cache_key', sharingKeys.length === 1 && !sharingKeys[0].startsWith('sharing:cache:'), sharingKeys.join(','));
    const sharingKey = sharingKeys[0];
    const sharingEntry = sharingKey ? envT.pool.sessions.get(sharingKey) : undefined;
    check('23b sharing entry suspended awaiting tool result', Boolean(sharingEntry) && sharingEntry?.ephemeral === true && sharingEntry?.activeTurn?.awaitingCallIds?.has(callId), JSON.stringify({ awaiting: sharingEntry ? [...sharingEntry.activeTurn.awaitingCallIds] : [] }));

    const crossMessages = [
      { role: 'user', content: 'local cross-origin probe' },
      {
        role: 'assistant', content: '',
        tool_calls: [{ id: callId, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }]
      },
      { role: 'tool', tool_call_id: callId, name: 'get_weather', content: '{"temp":22}' }
    ];
    const crossRes = await callPool(envT.pool, { sessionId: 'local-cross', messages: crossMessages, tools });
    check('23b cross-origin local attempt gets normal 200 answer', crossRes.status === 200, String(crossRes.status));
    const crossText = await crossRes.text();
    check('23b cross-origin local attempt answered on its own entry', crossText.includes('reply-'), crossText.slice(0, 500));
    const sharingAfterCross = envT.pool.sessions.get(sharingKey);
    check(
      '23b cross-origin local attempt does NOT touch sharing entry',
      sharingAfterCross === sharingEntry &&
        sharingAfterCross?.activeTurn?.awaitingCallIds?.has(callId) &&
        !sharingAfterCross?.client.isClosed &&
        envT.pool.sessions.get('local-cross')?.origin === 'local',
      [...envT.pool.sessions.keys()].join(',')
    );

    const secondMessages = [
      ...firstMessages,
      {
        role: 'assistant', content: '',
        tool_calls: [{ id: callId, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }]
      },
      { role: 'tool', tool_call_id: callId, name: 'get_weather', content: '{"temp":22}' }
    ];
    const r2 = await streamText(envT.pool, { headers: { 'x-fatiao-sharing': '1' }, messages: secondMessages, tools });
    const finalText = sseText(r2.chunks);
    check('23b sharing tool resume request2 returns final text with real result', finalText.includes('{"temp":22}'), finalText.slice(0, 800));
    const disposed = await waitFor(() => !envT.pool.sessions.has(sharingKey), 5000);
    check('23b ephemeral sharing entry disposed after final text turn', disposed, [...envT.pool.sessions.keys()].join(','));
    const log = await readLog(envT.logPath);
    check('23b sharing tool resume reached fake-agy real result without session cancel', log.includes('MCP_TOOL_RESULT') && log.includes('temp\\":22') && !log.includes('SESSION_CANCEL'), log.slice(0, 4000));
  } finally {
    await envT.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 24. Warning banners, degraded catalog, config options, set_model errors
// ---------------------------------------------------------------------------
async function testBannersCatalogConfigAndSetModelErrors() {
  section('24. Warning banner interception, degraded catalog, set_config_option, set_model errors');
  const env = await makeEnv('banners');
  try {
    const executor = await callPool(env.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages: [{ role: 'user', content: 'BANNER_EXECUTOR_MARK' }]
    });
    const executorCt = executor.headers.get('content-type') ?? '';
    const executorBody = await executor.json().catch(() => ({}));
    check('24 executor warning returns HTTP 502 JSON (not 200 SSE)', executor.status === 502 && executorCt.includes('application/json'), `${executor.status} ${executorCt}`);
    check('24 executor warning carries E_ACP_UPSTREAM_ERROR', JSON.stringify(executorBody).includes('E_ACP_UPSTREAM_ERROR'), JSON.stringify(executorBody));

    const quota = await callPool(env.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages: [{ role: 'user', content: 'BANNER_QUOTA_MARK' }]
    });
    const quotaCt = quota.headers.get('content-type') ?? '';
    const quotaBody = await quota.json().catch(() => ({}));
    check('24 quota warning returns HTTP 429 JSON', quota.status === 429 && quotaCt.includes('application/json'), `${quota.status} ${quotaCt}`);
    check('24 quota warning carries E_ACP_RATE_LIMITED', JSON.stringify(quotaBody).includes('E_ACP_RATE_LIMITED'), JSON.stringify(quotaBody));

    const quote = await callPool(env.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages: [{ role: 'user', content: 'BANNER_QUOTE_MARK' }]
    });
    const quoteText = await quote.text();
    check('24 quoted ⚠ followed by prose returns HTTP 200 normal text', quote.status === 200 && quoteText.includes('⚠') && quoteText.includes('normal prose'), `${quote.status} ${quoteText.slice(0, 600)}`);
  } finally {
    await env.cleanup();
  }

  process.env.AGY_DEGRADED_CATALOG = '1';
  const envDeg = await makeEnv('degraded-catalog');
  try {
    const res = await callPool(envDeg.pool, {
      sessionId: 'sess-degraded',
      messages: [{ role: 'user', content: 'Reply HI' }]
    });
    const ct = res.headers.get('content-type') ?? '';
    const body = await res.json().catch(() => ({}));
    check('24 degraded empty catalog returns HTTP 502 JSON', res.status === 502 && ct.includes('application/json'), `${res.status} ${ct}`);
    check('24 degraded catalog carries E_ACP_UPSTREAM_ERROR', JSON.stringify(body).includes('E_ACP_UPSTREAM_ERROR'), JSON.stringify(body));
    const log = await readLog(envDeg.logPath);
    check('24 degraded catalog sends zero PROMPT RPCs', !/^PROMPT /m.test(log), log.slice(0, 3000));
  } finally {
    await envDeg.cleanup();
    delete process.env.AGY_DEGRADED_CATALOG;
  }

  process.env.AGY_CONFIG_OPTIONS = '1';
  const envCfg = await makeEnv('config-options');
  try {
    const res = await callPool(envCfg.pool, {
      sessionId: 'sess-cfg',
      messages: [{ role: 'user', content: 'Reply HI' }],
      stream: false,
      extra: { model: 'gemini-4-neon-medium', reasoning_effort: 'xhigh' }
    });
    check('24 config option request status 200', res.status === 200, String(res.status));
    const log = await readLog(envCfg.logPath);
    const configLines = log.split('\n').filter((l) => l.startsWith('SET_CONFIG_OPTION '));
    check(
      '24 set_config_option applied model=gemini-4-neon',
      configLines.some((l) => l.includes('category=model') && l.includes('value=gemini-4-neon')),
      configLines.join('\n') || log.slice(0, 4000)
    );
    check(
      '24 set_config_option applied thought_level=xhigh',
      configLines.some((l) => l.includes('category=thought_level') && l.includes('value=xhigh')),
      configLines.join('\n') || log.slice(0, 4000)
    );
  } finally {
    await envCfg.cleanup();
    delete process.env.AGY_CONFIG_OPTIONS;
  }

  process.env.AGY_SET_MODEL_ERROR = '1';
  const envSm = await makeEnv('set-model-error');
  try {
    const res = await callPool(envSm.pool, {
      sessionId: 'sess-sm',
      messages: [{ role: 'user', content: 'Reply HI' }],
      stream: false
    });
    const ct = res.headers.get('content-type') ?? '';
    const body = await res.json().catch(() => ({}));
    check('24 session/set_model RPC -32000 propagates HTTP 502 JSON', res.status === 502 && ct.includes('application/json'), `${res.status} ${ct}`);
    check('24 set_model error body carries E_ACP_UPSTREAM_ERROR', JSON.stringify(body).includes('E_ACP_UPSTREAM_ERROR'), JSON.stringify(body));
    const log = await readLog(envSm.logPath);
    check('24 set_model error was invoked and not swallowed', log.includes('SET_MODEL_ERROR'), log.slice(0, 3000));
  } finally {
    await envSm.cleanup();
    delete process.env.AGY_SET_MODEL_ERROR;
  }
}

// ---------------------------------------------------------------------------
// 25. Empty/thinking-only recovery + system prompt append + workspace files
// ---------------------------------------------------------------------------
async function testEmptyRecoverySystemAppendAndWorkspace() {
  section('25. Empty / thinking-only continuation recovery + systemPrompt.append + workspace files');
  const env = await makeEnv('thinking-only');
  try {
    const { text } = await streamText(env.pool, {
      sessionId: 'sess-think',
      messages: [{ role: 'user', content: 'THINKING_ONLY_MARK respond after denied builtin' }]
    });
    check('25 thinking-only turn recovered seamlessly', text.includes('recovered-from-thinking-only'), text.slice(0, 800));
    const log = await readLog(env.logPath);
    const promptLines = log.split('\n').filter((l) => l.startsWith('PROMPT '));
    check('25 pool sent continuation prompt once on same session (2 prompts)', promptLines.length === 2, log.slice(0, 4000));
    check('25 continuation uses ACP_TOOL_OFF_PROMPT after built-in denial', promptLines[1]?.includes('built-in tool you called is turned off') ?? false, promptLines[1] ?? '');
    const firstSid = promptLines[0]?.match(/sessionId=([^ ]+)/)?.[1];
    const secondSid = promptLines[1]?.match(/sessionId=([^ ]+)/)?.[1];
    const firstPid = promptLines[0]?.match(/pid=(\d+)/)?.[1];
    const secondPid = promptLines[1]?.match(/pid=(\d+)/)?.[1];
    check('25 continuation ran on same ACP session + PID without session/new', Boolean(firstSid) && firstSid === secondSid && firstPid === secondPid && (log.match(/SESSION_NEW/g) ?? []).length === 1, log.slice(0, 4000));
  } finally {
    await env.cleanup();
  }

  const envE = await makeEnv('double-empty');
  try {
    const res = await callPool(envE.pool, {
      sessionId: 'sess-empty',
      messages: [{ role: 'user', content: 'DOUBLE_EMPTY_MARK' }]
    });
    const ct = res.headers.get('content-type') ?? '';
    const body = await res.json().catch(() => ({}));
    check('25 double-empty turn returns HTTP 502 JSON', res.status === 502 && ct.includes('application/json'), `${res.status} ${ct}`);
    check('25 double-empty carries E_ACP_UPSTREAM_ERROR', JSON.stringify(body).includes('E_ACP_UPSTREAM_ERROR'), JSON.stringify(body));
    const log = await readLog(envE.logPath);
    check('25 double-empty performed one continuation on same session', (log.match(/^PROMPT /gm) ?? []).length === 2 && (log.match(/SESSION_NEW/g) ?? []).length === 1, log.slice(0, 4000));
  } finally {
    await envE.cleanup();
  }

  process.env.AGY_SYSTEM_PROMPT_APPEND = '1';
  const envS = await makeEnv('system-append');
  try {
    const systemText = 'SYSTEM_PROMPT_APPEND_SENTINEL';
    const tools = [{
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the weather for a city',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
      }
    }];
    const { res, text } = await streamText(envS.pool, {
      sessionId: 'sess-sys',
      messages: [
        { role: 'system', content: systemText },
        { role: 'user', content: 'Reply HI' }
      ],
      tools
    });
    check('25 systemPrompt.append request status 200 + answered', res.status === 200 && text.includes('HI'), text.slice(0, 500));
    const log = await readLog(envS.logPath);
    const newLine = log.split('\n').find((l) => l.startsWith('SESSION_NEW ')) ?? '';
    const paramsIdx = newLine.indexOf(' params=');
    let newParams = null;
    try { newParams = JSON.parse(newLine.slice(paramsIdx + ' params='.length)); } catch { newParams = null; }
    check(
      '25 default session/new omits _meta.antigravity.systemPrompt.append',
      newLine.length > 0 && newParams?._meta?.antigravity?.systemPrompt?.append === undefined,
      newLine.slice(0, 1500)
    );
    const parsePromptText = (line) => {
      const textIdx = line.indexOf(' text=');
      try { return JSON.parse(line.slice(textIdx + ' text='.length)); } catch { return ''; }
    };
    const promptLines = log.split('\n').filter((l) => l.startsWith('PROMPT '));
    const promptText = parsePromptText(promptLines[0] ?? '');
    const wrappedSystem = `<external_system_instructions>\n${systemText}\n</external_system_instructions>`;
    check(
      '25 first PROMPT wraps systemText in external_system_instructions before user text',
      promptText.startsWith(`${wrappedSystem}\n\n`) && promptText.indexOf(wrappedSystem) < promptText.indexOf('Reply HI'),
      promptText.slice(0, 1200)
    );
    check('25 PROMPT omits legacy TOOL_USAGE_INSTRUCTION', !promptText.includes('You may call tools exposed by the MCP server'), promptText.slice(0, 1200));

    const warm = await streamText(envS.pool, {
      sessionId: 'sess-sys',
      messages: [
        { role: 'system', content: systemText },
        { role: 'user', content: 'Reply HI' },
        { role: 'assistant', content: 'HI' },
        { role: 'user', content: 'WARM_FOLLOWUP_MARK' }
      ],
      tools
    });
    check('25 warm follow-up on sess-sys returns 200', warm.res.status === 200, String(warm.res.status));
    const logAfterWarm = await readLog(envS.logPath);
    const allPromptLines = logAfterWarm.split('\n').filter((l) => l.startsWith('PROMPT '));
    const warmPromptText = parsePromptText(allPromptLines[1] ?? '');
    check('25 warm follow-up uses same ACP session and sends 2 prompts', allPromptLines.length === 2 && (logAfterWarm.match(/SESSION_NEW/g) ?? []).length === 1, logAfterWarm.slice(0, 4000));
    check(
      '25 warm follow-up does not resend external_system_instructions or systemText',
      warmPromptText.length > 0 && !warmPromptText.includes('<external_system_instructions>') && !warmPromptText.includes(systemText),
      warmPromptText.slice(0, 800)
    );

    const entry = envS.pool.sessions.get('sess-sys');
    let agentsMd = '';
    let skillsJson = '';
    try {
      agentsMd = await readFile(join(entry.cwd, 'AGENTS.md'), 'utf8');
      skillsJson = await readFile(join(entry.cwd, '.agents', 'skills.json'), 'utf8');
    } catch {
      agentsMd = '';
      skillsJson = '';
    }
    check('25 workspace cwd contains AGENTS.md and .agents/skills.json', Boolean(entry) && agentsMd.includes('mcp_fatiao_client_tools_') && skillsJson.includes('"exclude"'), JSON.stringify({ agentsMd: agentsMd.slice(0, 120), skillsJson: skillsJson.slice(0, 120) }));

    const envOptIn = await makeEnv('system-append-optin', undefined, { useSystemPromptAppend: true });
    try {
      const optIn = await streamText(envOptIn.pool, {
        sessionId: 'sess-sys-optin',
        messages: [
          { role: 'system', content: systemText },
          { role: 'user', content: 'Reply HI' }
        ],
        tools
      });
      check('25 opt-in systemPrompt.append request status 200 + answered', optIn.res.status === 200 && optIn.text.includes('HI'), optIn.text.slice(0, 500));
      const optInLog = await readLog(envOptIn.logPath);
      const optInNewLine = optInLog.split('\n').find((l) => l.startsWith('SESSION_NEW ')) ?? '';
      const optInParamsIdx = optInNewLine.indexOf(' params=');
      let optInNewParams = null;
      try { optInNewParams = JSON.parse(optInNewLine.slice(optInParamsIdx + ' params='.length)); } catch { optInNewParams = null; }
      check(
        '25 opt-in session/new receives _meta.antigravity.systemPrompt.append matching leading system message',
        optInNewParams?._meta?.antigravity?.systemPrompt?.append === systemText,
        optInNewLine.slice(0, 1500)
      );
      const optInPromptLine = optInLog.split('\n').find((l) => l.startsWith('PROMPT ')) ?? '';
      const optInPromptText = parsePromptText(optInPromptLine);
      check('25 opt-in PROMPT omits leading system text', optInPromptText.length > 0 && !optInPromptText.includes(systemText), optInPromptText.slice(0, 1200));
      check('25 opt-in PROMPT omits legacy TOOL_USAGE_INSTRUCTION', !optInPromptText.includes('You may call tools exposed by the MCP server'), optInPromptText.slice(0, 1200));
    } finally {
      await envOptIn.cleanup();
    }
  } finally {
    await envS.cleanup();
    delete process.env.AGY_SYSTEM_PROMPT_APPEND;
  }
}

// ---------------------------------------------------------------------------
// 26. Consecutive upstream HTTP 429 retry fast-fail
// ---------------------------------------------------------------------------
async function testConsecutiveRateLimitFastFail() {
  section('26. Consecutive HTTP 429 retry log fast-fail + per-turn reset');
  const envStuck = await makeRateLimitEnv('rate-limit-stuck');
  let stuckLogPath = '';
  try {
    const started = Date.now();
    const res = await callPool(envStuck.pool, {
      sessionId: 'sess-rl-stuck',
      messages: [{ role: 'user', content: 'RATE_LIMIT_STUCK_MARK' }]
    });
    const elapsed = Date.now() - started;
    const ct = res.headers.get('content-type') ?? '';
    const body = await res.json().catch(() => ({}));
    check('26 stuck 429 retries return HTTP 429 JSON', res.status === 429 && ct.includes('application/json'), `${res.status} ${ct}`);
    check('26 stuck 429 JSON carries E_ACP_RATE_LIMITED', JSON.stringify(body).includes('E_ACP_RATE_LIMITED'), JSON.stringify(body));
    check('26 stuck 429 fast-fails under 3000ms', elapsed < 3000, String(elapsed));
    const log = await readLog(envStuck.logPath);
    check('26 stuck 429 sends SESSION_CANCEL', log.includes('SESSION_CANCEL'), log.slice(-2000));
    const stuckEntry = envStuck.pool.sessions.get('sess-rl-stuck');
    stuckLogPath = stuckEntry?.logFilePath ?? '';
    check('26 stuck 429 clears entry.acpSessionId', Boolean(stuckEntry) && stuckEntry.acpSessionId === undefined, JSON.stringify(stuckEntry ? { acpSessionId: stuckEntry.acpSessionId } : {}));
    const obs = envStuck.spawnObservations[0];
    check(
      '26 spawn default args include --log-file <path>',
      Boolean(obs) &&
        obs.args.length === 6 &&
        JSON.stringify(obs.args.slice(0, 4)) === JSON.stringify(['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false']) &&
        obs.args[4] === '--log-file' &&
        obs.logFilePath === obs.args[5],
      JSON.stringify(obs)
    );
    check(
      '26 log file lives outside acp-workspaces under dataRoot/acp-logs',
      Boolean(stuckLogPath) &&
        stuckLogPath.startsWith(join(envStuck.dataRoot, 'acp-logs')) &&
        !stuckLogPath.startsWith(join(envStuck.dataRoot, 'acp-workspaces')),
      String(stuckLogPath)
    );
    const existed = stuckLogPath ? await access(stuckLogPath).then(() => true, () => false) : false;
    check('26 per-session log file exists before dispose', existed, String(stuckLogPath));
    await envStuck.pool.disposeAll();
    const removed = stuckLogPath ? await access(stuckLogPath).then(() => false, () => true) : false;
    check('26 disposeAll removes per-session log file', removed, String(stuckLogPath));
    let wsLeftovers = [];
    try { wsLeftovers = await readdir(join(envStuck.dataRoot, 'acp-workspaces')); } catch { wsLeftovers = []; }
    check('26 acp-workspaces has no workspace or log leftovers after dispose', wsLeftovers.length === 0, wsLeftovers.join(','));
  } finally {
    await envStuck.cleanup();
  }

  const envWarm = await makeRateLimitEnv('rate-limit-transient');
  try {
    const firstMessages = [{ role: 'user', content: 'RATE_LIMIT_TRANSIENT_MARK' }];
    const first = await streamText(envWarm.pool, { sessionId: 'sess-rl-warm', messages: firstMessages });
    check(
      '26 two transient 429 retries still return HTTP 200 TRANSIENT_RECOVERED',
      first.res.status === 200 && first.text.includes('TRANSIENT_RECOVERED'),
      first.text.slice(0, 600)
    );

    const secondMessages = [
      ...firstMessages,
      { role: 'assistant', content: 'TRANSIENT_RECOVERED' },
      { role: 'user', content: 'RATE_LIMIT_ONE_RETRY_MARK' }
    ];
    const second = await streamText(envWarm.pool, { sessionId: 'sess-rl-warm', messages: secondMessages });
    check(
      '26 warm follow-up with one retry returns HTTP 200 SECOND_TURN_OK',
      second.res.status === 200 && second.text.includes('SECOND_TURN_OK'),
      second.text.slice(0, 600)
    );
    const log = await readLog(envWarm.logPath);
    check(
      '26 warm follow-up ran on same ACP session',
      (log.match(/SESSION_NEW/g) ?? []).length === 1 && (log.match(/^PROMPT /gm) ?? []).length === 2,
      log.slice(0, 4000)
    );
  } finally {
    await envWarm.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 27. Slash-command defusal, dynamic available_commands_update, tool restore
// ---------------------------------------------------------------------------
async function testSlashCommandsWave2() {
  section('27. Slash-command defusal + dynamic available_commands_update + tool arg restore');
  process.env.AGY_ADVERTISE_CUSTOM_COMMAND = '1';
  const env = await makeEnv('slash-wave2');
  try {
    const tools = [{
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the weather for a city',
        parameters: {
          type: 'object',
          properties: {
            city: { type: 'string' },
            nested: { type: 'object', properties: { cmd: { type: 'string' } } }
          },
          required: ['city']
        }
      }
    }];
    const firstUser = {
      role: 'user',
      content: 'SLASH_PROMPT_MARK /plan and /learn and /customcmd and /stringcmd and /path/to/plan and `/plan` stay'
    };
    const r1 = await streamText(env.pool, {
      sessionId: 'sess-slash',
      messages: [firstUser],
      tools
    });
    check('27 baseline slash turn answered', sseText(r1.chunks).includes('slash-ok'), sseText(r1.chunks).slice(0, 400));
    let log = await readLog(env.logPath);
    const promptLines = log.split('\n').filter((l) => l.startsWith('PROMPT '));
    const text1 = parsePromptTextLine(promptLines[0] ?? '');
    check('27 /plan defused in session/prompt', text1.includes('/\u2060plan'), text1.slice(0, 500));
    check('27 /learn defused in session/prompt', text1.includes('/\u2060learn'), text1.slice(0, 500));
    check('27 dynamically advertised /customcmd defused', text1.includes('/\u2060customcmd'), text1.slice(0, 500));
    check('27 dynamically advertised string command defused', text1.includes('/\u2060stringcmd'), text1.slice(0, 500));
    check(
      '27 /path/to/plan and backticked `/plan` stay untouched',
      text1.includes('/path/to/plan') &&
        !text1.includes('/\u2060path') &&
        text1.includes('`/plan`'),
      text1.slice(0, 500)
    );

    const secondUser = { role: 'user', content: 'SLASH_TOOL_MARK run tool' };
    const r2 = await streamText(env.pool, {
      sessionId: 'sess-slash',
      messages: [firstUser, { role: 'assistant', content: 'slash-ok' }, secondUser],
      tools
    });
    const tc = r2.chunks.find((c) => c.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls?.[0];
    const argsStr = String(tc?.function?.arguments ?? '');
    check('27 tool call emitted with restored nested arguments', Boolean(tc) && tc.function?.name === 'get_weather', JSON.stringify(r2.chunks).slice(0, 1200));
    check(
      '27 model-echoed slash joiners restored to /plan and /customcmd in OpenAI tool_calls',
      argsStr.includes('"/plan"') && argsStr.includes('"/customcmd"') && !argsStr.includes('\u2060'),
      argsStr
    );
    const callId = tc?.id;
    const toolResultText = 'SLASH_RESULT: /plan /learn /customcmd /path/to/plan `/plan`';
    const thirdMessages = [
      firstUser,
      { role: 'assistant', content: 'slash-ok' },
      secondUser,
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: callId, type: 'function', function: { name: 'get_weather', arguments: argsStr } }]
      },
      { role: 'tool', tool_call_id: callId, name: 'get_weather', content: toolResultText }
    ];
    const r3 = await streamText(env.pool, { sessionId: 'sess-slash', messages: thirdMessages, tools });
    check('27 tool continuation completed', sseText(r3.chunks).includes('slash-tool-done'), sseText(r3.chunks).slice(0, 400));
    log = await readLog(env.logPath);
    const resultLine = log.split('\n').find((l) => l.startsWith('SLASH_TOOL_RESULT ')) ?? '';
    let resultText = '';
    try { resultText = JSON.parse(resultLine.slice('SLASH_TOOL_RESULT '.length)).text; } catch { resultText = ''; }
    check(
      '27 resolved tool result defuses /plan /learn /customcmd',
      resultText.includes('/\u2060plan') &&
        resultText.includes('/\u2060learn') &&
        resultText.includes('/\u2060customcmd'),
      resultText
    );
    check(
      '27 resolved tool result keeps /path/to/plan and backticked `/plan` untouched',
      resultText.includes('/path/to/plan') && resultText.includes('`/plan`'),
      resultText
    );
  } finally {
    await env.cleanup();
    delete process.env.AGY_ADVERTISE_CUSTOM_COMMAND;
  }
}

// ---------------------------------------------------------------------------
// 31. Restore slash-command joiners in streamed and non-streamed assistant output
// ---------------------------------------------------------------------------
async function testSlashRestoreOutput() {
  section('31. Slash-command joiner restoration in assistant content and reasoning');
  process.env.AGY_ADVERTISE_CUSTOM_COMMAND = '1';
  const env = await makeEnv('slash-restore-output');
  try {
    const streamed = await streamText(env.pool, {
      sessionId: 'sess-slash-restore-stream',
      messages: [{ role: 'user', content: 'SLASH_RESTORE_STREAM_MARK' }],
      stream: true
    });
    const streamDeltas = streamed.chunks.map((c) => c?.choices?.[0]?.delta ?? {});
    const streamReasoning = streamDeltas
      .map((d) => (typeof d.reasoning_content === 'string' ? d.reasoning_content : ''))
      .join('');
    const streamContent = streamDeltas
      .map((d) => (typeof d.content === 'string' ? d.content : ''))
      .join('');
    check(
      '31 streaming SSE reasoning restores /compact /plan /customcmd with zero joiners',
      streamReasoning === 'R /compact, /plan and /customcmd. tail /' &&
        !streamReasoning.includes('\u2060'),
      JSON.stringify(streamReasoning)
    );
    check(
      '31 streaming SSE content restores /compact /customcmd trailing /plan with zero joiners',
      streamContent === 'C /compact, /customcmd, /plan' && !streamContent.includes('\u2060'),
      JSON.stringify(streamContent)
    );

    const flushed = await streamText(env.pool, {
      sessionId: 'sess-slash-restore-flush',
      messages: [{ role: 'user', content: 'SLASH_RESTORE_FLUSH_MARK' }],
      stream: true
    });
    const flushDeltas = flushed.chunks.map((c) => c?.choices?.[0]?.delta ?? {});
    const flushReasoning = flushDeltas
      .map((d) => (typeof d.reasoning_content === 'string' ? d.reasoning_content : ''))
      .join('');
    const flushContent = flushDeltas
      .map((d) => (typeof d.content === 'string' ? d.content : ''))
      .join('');
    check(
      '31 streaming flush emits held trailing slash for reasoning and content',
      flushReasoning === 'thought /' && flushContent === 'content /',
      JSON.stringify({ flushReasoning, flushContent })
    );

    const nonStreamRes = await callPool(env.pool, {
      sessionId: 'sess-slash-restore-nonstream',
      messages: [{ role: 'user', content: 'SLASH_RESTORE_NONSTREAM_MARK' }],
      stream: false
    });
    check('31 non-stream response is HTTP 200', nonStreamRes.status === 200, String(nonStreamRes.status));
    const body = await nonStreamRes.json().catch(() => ({}));
    const message = body?.choices?.[0]?.message ?? {};
    const messageContent = String(message.content ?? '');
    const messageReasoning = String(message.reasoning_content ?? '');
    check(
      '31 non-stream JSON content restores /plan /compact /customcmd with zero joiners',
      messageContent === 'answer /plan and /compact and /customcmd' &&
        !messageContent.includes('\u2060'),
      JSON.stringify(message)
    );
    check(
      '31 non-stream JSON reasoning_content restores /compact /customcmd /plan with zero joiners',
      messageReasoning === 'thought /compact and /customcmd and /plan' &&
        !messageReasoning.includes('\u2060'),
      JSON.stringify(message)
    );
  } finally {
    await env.cleanup();
    delete process.env.AGY_ADVERTISE_CUSTOM_COMMAND;
  }
}

// ---------------------------------------------------------------------------
// 28. Multimodal prompt blocks + image-aware digests
// ---------------------------------------------------------------------------
async function testMultimodalPromptBlocks() {
  section('28. Multimodal prompt blocks + image-aware message digests');
  const pngA = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const pngB = Buffer.concat([pngA, Buffer.from([0])]);
  const dataA = `data:image/png;base64,${pngA.toString('base64')}`;
  const dataB = `data:image/png;base64,${pngB.toString('base64')}`;
  const imageMsg = (text, data) => ({
    role: 'user',
    content: [
      ...(text ? [{ type: 'text', text }] : []),
      { type: 'image_url', image_url: { url: data } }
    ]
  });

  process.env.AGY_IMAGE_PROMPT = '1';
  const env = await makeEnv('images-wave2');
  try {
    const firstUser = imageMsg('IMAGE_TURN_ONE', dataA);
    const r1 = await streamText(env.pool, { sessionId: 'sess-img', messages: [firstUser] });
    const reply1 = sseText(r1.chunks);
    check('28 image turn answered HTTP 200', r1.res.status === 200 && reply1.includes('reply-'), reply1.slice(0, 300));
    let log = await readLog(env.logPath);
    let blocks = parsePromptBlocks(log);
    const firstBlocks = blocks[0] ?? [];
    const firstImage = firstBlocks.find((b) => b.type === 'image');
    check(
      '28 promptCapabilities.image emits image block with mimeType/data alongside text',
      firstImage?.mimeType === 'image/png' &&
        firstImage?.data === pngA.toString('base64') &&
        firstBlocks.some((b) => b.type === 'text' && b.text.includes('IMAGE_TURN_ONE')),
      JSON.stringify(firstBlocks).slice(0, 800)
    );

    const imageOnly = imageMsg('', dataB);
    const r2 = await streamText(env.pool, {
      sessionId: 'sess-img',
      messages: [firstUser, { role: 'assistant', content: reply1 }, imageOnly]
    });
    check('28 image-only warm follow-up not empty and answered', r2.res.status === 200 && sseText(r2.chunks).length > 0, sseText(r2.chunks).slice(0, 300));
    log = await readLog(env.logPath);
    blocks = parsePromptBlocks(log);
    const warmBlocks = blocks[1] ?? [];
    const warmImage = warmBlocks.find((b) => b.type === 'image');
    check(
      '28 image-only warm follow-up sends image block (not dropped as empty)',
      blocks.length === 2 &&
        warmImage?.mimeType === 'image/png' &&
        warmImage?.data === pngB.toString('base64') &&
        !warmBlocks.some((b) => b.type === 'text' && b.text.trim().length === 0),
      JSON.stringify(warmBlocks).slice(0, 800)
    );
    check(
      '28 image-only warm follow-up performed no continuation or reopen',
      (log.match(/^PROMPT /gm) ?? []).length === 2 &&
        (log.match(/SESSION_NEW/g) ?? []).length === 1,
      log.slice(0, 2500)
    );

    const digestA = imageMsg('SAME_TEXT_IMAGE_DIGEST', dataA);
    const digestB = imageMsg('SAME_TEXT_IMAGE_DIGEST', dataB);
    const beforeDigestLog = log;
    const rA = await streamText(env.pool, { sessionId: 'sess-img-digest', messages: [digestA] });
    check('28 digest baseline answered', sseText(rA.chunks).includes('reply-'), sseText(rA.chunks).slice(0, 200));
    const rB = await streamText(env.pool, { sessionId: 'sess-img-digest', messages: [digestB] });
    check('28 changed-image turn answered', sseText(rB.chunks).includes('reply-'), sseText(rB.chunks).slice(0, 200));
    const digestLog = await readLog(env.logPath);
    const sessionNewDelta =
      (digestLog.match(/SESSION_NEW/g) ?? []).length -
      (beforeDigestLog.match(/SESSION_NEW/g) ?? []).length;
    check('28 identical text with different images triggers cold reopen (distinct digests)', sessionNewDelta === 2, `SESSION_NEW delta=${sessionNewDelta}`);
    const digestBlocks = parsePromptBlocks(digestLog);
    check(
      '28 changed-image reopen sends second image block',
      digestBlocks.some((bs) => bs.some((b) => b.type === 'image' && b.data === pngB.toString('base64'))),
      JSON.stringify(digestBlocks).slice(-800)
    );
  } finally {
    await env.cleanup();
    delete process.env.AGY_IMAGE_PROMPT;
  }

  const envOff = await makeEnv('images-off-wave2');
  try {
    const res = await callPool(envOff.pool, {
      sessionId: 'sess-img-off',
      messages: [imageMsg('IMAGE_OFF_MARK', dataA)]
    });
    check('28 image-off turn returns HTTP 200', res.status === 200, String(res.status));
    await res.text();
    const logOff = await readLog(envOff.logPath);
    const offBlocks = parsePromptBlocks(logOff)[0] ?? [];
    check(
      '28 promptCapabilities.image:false emits zero image blocks',
      offBlocks.length > 0 && offBlocks.every((b) => b.type !== 'image'),
      JSON.stringify(offBlocks).slice(0, 800)
    );
    check(
      '28 promptCapabilities.image:false emits text placeholder',
      offBlocks.some(
        (b) => b.type === 'text' && b.text.includes('[Image omitted: image input is not supported by this model]')
      ),
      JSON.stringify(offBlocks).slice(0, 800)
    );
  } finally {
    await envOff.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 29. Cross-process session/resume parking, delta send, fallback, disposeAll
// ---------------------------------------------------------------------------
async function testCrossProcessSessionResume() {
  section('29. Cross-process session/resume parking + delta + fallback + disposeAll');
  process.env.AGY_SESSION_RESUME = '1';
  process.env.AGY_CONFIG_OPTIONS = '1';
  const env = await makeEnv('resume-wave2', 1, { resumeTtlMs: 60000, maxParkedSessions: 4 });
  try {
    const extra = { model: 'gemini-4-pro', reasoning_effort: 'high' };
    const firstUser = { role: 'user', content: 'RESUME_TURN_ONE' };
    const r1 = await streamText(env.pool, { sessionId: 'resume-A', messages: [firstUser], extra });
    const reply1 = sseText(r1.chunks);
    check('29 initial resumable turn answered', reply1.includes('reply-'), reply1.slice(0, 300));
    const entryA = env.pool.sessions.get('resume-A');
    const cwdA = entryA?.cwd ?? '';
    const pidA = entryA?.client.pid;
    const sidA = entryA?.acpSessionId;
    check('29 initial entry has session id and scratch cwd', Boolean(entryA) && Boolean(sidA) && Boolean(cwdA), JSON.stringify({ sidA, cwdA }));
    check('29 initial scratch cwd exists', Boolean(cwdA) && (await pathExists(cwdA)));

    const rB = await streamText(env.pool, {
      sessionId: 'resume-B',
      messages: [{ role: 'user', content: 'RESUME_B_TURN' }],
      extra
    });
    check('29 neighbor turn answered', sseText(rB.chunks).includes('reply-'), sseText(rB.chunks).slice(0, 300));
    const evictedA = await waitFor(() => !env.pool.sessions.has('resume-A'), 3000);
    check('29 idle resumable session evicted from sessions', evictedA && env.pool.sessions.has('resume-B'), [...env.pool.sessions.keys()].join(','));
    check('29 parked resumable cwd kept on disk after eviction', await pathExists(cwdA));
    const cwdB = env.pool.sessions.get('resume-B')?.cwd ?? '';
    check('29 neighbor has distinct cwd', Boolean(cwdB) && cwdB !== cwdA);

    const followMessages = [
      firstUser,
      { role: 'assistant', content: reply1 },
      { role: 'user', content: 'RESUME_TURN_TWO_DELTA' }
    ];
    const r2 = await streamText(env.pool, {
      sessionId: 'resume-A',
      messages: followMessages,
      extra
    });
    check('29 resumed follow-up answered', sseText(r2.chunks).includes('reply-'), sseText(r2.chunks).slice(0, 300));
    const entryA2 = env.pool.sessions.get('resume-A');
    check(
      '29 resumed session runs in fresh process with same cwd',
      Boolean(entryA2) &&
        entryA2?.cwd === cwdA &&
        entryA2?.client.pid !== pidA &&
        entryA2?.acpSessionId === sidA,
      JSON.stringify({ cwd: entryA2?.cwd, pid: entryA2?.client.pid, pidA, sid: entryA2?.acpSessionId, sidA })
    );
    const log = await readLog(env.logPath);
    const resumeLine = log.split('\n').find((l) => l.startsWith('SESSION_RESUME ')) ?? '';
    check(
      '29 session/resume invoked with original sessionId and cwd',
      resumeLine.includes(`sessionId=${sidA}`) && resumeLine.includes(`cwd=${cwdA}`),
      resumeLine.slice(0, 1000)
    );
    check(
      '29 resume path adds no third session/new',
      (log.match(/SESSION_NEW/g) ?? []).length === 2,
      String((log.match(/SESSION_NEW/g) ?? []).length)
    );
    const prompts = log.split('\n').filter((l) => l.startsWith('PROMPT ')).map(parsePromptTextLine);
    const lastPrompt = prompts[prompts.length - 1] ?? '';
    check(
      '29 resumed turn sends only delta user message',
      lastPrompt.includes('RESUME_TURN_TWO_DELTA') &&
        !lastPrompt.includes('RESUME_TURN_ONE') &&
        !lastPrompt.includes('RESUME_B_TURN'),
      lastPrompt.slice(0, 600)
    );
    const afterResume = log.slice(log.indexOf('SESSION_RESUME '));
    const configLines = afterResume.split('\n').filter((l) => l.startsWith('SET_CONFIG_OPTION '));
    check(
      '29 resumed session re-applies model config even when catalog matches',
      configLines.some((l) => l.includes('category=model') && l.includes('value=gemini-4-pro')),
      configLines.join('\n') || afterResume.slice(0, 2000)
    );
    check(
      '29 resumed session re-applies effort config',
      configLines.some((l) => l.includes('category=thought_level') && l.includes('value=high')),
      configLines.join('\n') || afterResume.slice(0, 2000)
    );

    const parkedBCwdKept = await pathExists(cwdB);
    check('29 neighbor became parked with cwd retained', parkedBCwdKept);
    await env.pool.disposeAll();
    check('29 disposeAll removes active resumed cwd', !(await pathExists(cwdA)));
    check('29 disposeAll removes parked cwd directory', !(await pathExists(cwdB)));
    let wsLeft = [];
    try { wsLeft = await readdir(join(env.dataRoot, 'acp-workspaces')); } catch { wsLeft = []; }
    check('29 disposeAll leaves zero workspace directories', wsLeft.length === 0, wsLeft.join(','));
  } finally {
    await env.cleanup();
  }

  process.env.AGY_SESSION_RESUME_FAIL = '1';
  const envFail = await makeEnv('resume-fail-wave2', 1, { resumeTtlMs: 60000 });
  try {
    const extra = { model: 'gemini-4-pro', reasoning_effort: 'high' };
    const firstUser = { role: 'user', content: 'RESUME_FAIL_TURN_ONE' };
    const r1 = await streamText(envFail.pool, { sessionId: 'resume-F', messages: [firstUser], extra });
    const reply1 = sseText(r1.chunks);
    check('29 fallback baseline answered', reply1.includes('reply-'), reply1.slice(0, 300));
    await streamText(envFail.pool, {
      sessionId: 'resume-F-NEIGHBOR',
      messages: [{ role: 'user', content: 'RESUME_FAIL_NEIGHBOR' }],
      extra
    });
    const evicted = await waitFor(() => !envFail.pool.sessions.has('resume-F'), 3000);
    check('29 fallback baseline parked', evicted, [...envFail.pool.sessions.keys()].join(','));
    const followMessages = [
      firstUser,
      { role: 'assistant', content: reply1 },
      { role: 'user', content: 'RESUME_FAIL_TURN_TWO' }
    ];
    const r2 = await streamText(envFail.pool, { sessionId: 'resume-F', messages: followMessages, extra });
    check('29 resume-failure fallback follow-up answered', sseText(r2.chunks).includes('reply-'), sseText(r2.chunks).slice(0, 300));
    const log = await readLog(envFail.logPath);
    check('29 session/resume RPC was attempted and failed', log.includes('SESSION_RESUME_FAIL'), log.slice(0, 3000));
    check(
      '29 failed resume transparently falls back to session/new',
      (log.match(/SESSION_NEW/g) ?? []).length === 3,
      String((log.match(/SESSION_NEW/g) ?? []).length)
    );
    const prompts = log.split('\n').filter((l) => l.startsWith('PROMPT ')).map(parsePromptTextLine);
    const lastPrompt = prompts[prompts.length - 1] ?? '';
    check(
      '29 fallback replays full history in cold prompt',
      lastPrompt.includes('RESUME_FAIL_TURN_ONE') && lastPrompt.includes('RESUME_FAIL_TURN_TWO'),
      lastPrompt.slice(0, 800)
    );
  } finally {
    await envFail.cleanup();
    delete process.env.AGY_SESSION_RESUME_FAIL;
    delete process.env.AGY_SESSION_RESUME;
    delete process.env.AGY_CONFIG_OPTIONS;
  }
}

// ---------------------------------------------------------------------------
// 30. Expanded log monitor & overload banner / error types
// ---------------------------------------------------------------------------
async function testExpandedLogMonitorAndBanner() {
  section('30. Expanded log monitor (503/400/precheck-429) + overload banner');
  const env = await makeRateLimitEnv('log-signals-wave2');
  try {
    const res503 = await callPool(env.pool, {
      sessionId: 'log-503',
      messages: [{ role: 'user', content: 'LOG_NO_CAPACITY_BEFORE_MARK' }]
    });
    const ct503 = res503.headers.get('content-type') ?? '';
    const body503 = await res503.json().catch(() => ({}));
    check('30 503 no-capacity before output returns HTTP 503 JSON', res503.status === 503 && ct503.includes('application/json'), `${res503.status} ${ct503}`);
    check('30 503 JSON carries E_ACP_OVERLOADED', body503?.error?.code === 'E_ACP_OVERLOADED', JSON.stringify(body503));
    check('30 503 JSON type is overloaded_error', body503?.error?.type === 'overloaded_error', JSON.stringify(body503));

    const after = await streamText(env.pool, {
      sessionId: 'log-503-after',
      messages: [{ role: 'user', content: 'LOG_NO_CAPACITY_AFTER_OUTPUT_MARK' }]
    });
    check(
      '30 503 no-capacity after visible output is ignored and turn completes HTTP 200',
      after.res.status === 200 &&
        sseText(after.chunks).includes('PARTIAL_OK') &&
        after.chunks.some((c) => c.done === true) &&
        after.chunks.some((c) => c.choices?.[0]?.finish_reason === 'stop'),
      after.text.slice(0, 800)
    );

    const res400 = await callPool(env.pool, {
      sessionId: 'log-400',
      messages: [{ role: 'user', content: 'LOG_CONTENT_SAFETY_MARK' }]
    });
    const ct400 = res400.headers.get('content-type') ?? '';
    const body400 = await res400.json().catch(() => ({}));
    check('30 content_safety_400 log returns immediate HTTP 400 JSON', res400.status === 400 && ct400.includes('application/json'), `${res400.status} ${ct400}`);
    check('30 content_safety_400 JSON carries E_ACP_CONTENT_FILTER', body400?.error?.code === 'E_ACP_CONTENT_FILTER', JSON.stringify(body400));
    check('30 content_safety_400 JSON type is content_filter', body400?.error?.type === 'content_filter', JSON.stringify(body400));

    const resGeneric400 = await callPool(env.pool, {
      sessionId: 'log-generic-400',
      messages: [{ role: 'user', content: 'LOG_GENERIC_400_MARK' }]
    });
    const bodyGeneric400 = await resGeneric400.json().catch(() => ({}));
    check(
      '30 generic non-safety HTTP 400 returns HTTP 400 E_ACP_UPSTREAM_ERROR (not content filter)',
      resGeneric400.status === 400 &&
        bodyGeneric400?.error?.code === 'E_ACP_UPSTREAM_ERROR' &&
        bodyGeneric400?.error?.code !== 'E_ACP_CONTENT_FILTER',
      `${resGeneric400.status} ${JSON.stringify(bodyGeneric400)}`
    );

    const res429 = await callPool(env.pool, {
      sessionId: 'log-429',
      messages: [{ role: 'user', content: 'LOG_PRECHECK_429_MARK' }]
    });
    const ct429 = res429.headers.get('content-type') ?? '';
    const body429 = await res429.json().catch(() => ({}));
    check('30 precheck_429 + precheck_fallback returns immediate HTTP 429 JSON', res429.status === 429 && ct429.includes('application/json'), `${res429.status} ${ct429}`);
    check('30 precheck 429 JSON carries E_ACP_RATE_LIMITED', body429?.error?.code === 'E_ACP_RATE_LIMITED', JSON.stringify(body429));
    check('30 precheck 429 JSON type is rate_limit_error', body429?.error?.type === 'rate_limit_error', JSON.stringify(body429));

    const banner = await callPool(env.pool, {
      sessionId: 'log-banner-overload',
      messages: [{ role: 'user', content: 'BANNER_OVERLOAD_MARK' }]
    });
    const ctBanner = banner.headers.get('content-type') ?? '';
    const bodyBanner = await banner.json().catch(() => ({}));
    check('30 high-traffic warning banner returns HTTP 503 JSON', banner.status === 503 && ctBanner.includes('application/json'), `${banner.status} ${ctBanner}`);
    check('30 high-traffic banner carries E_ACP_OVERLOADED', bodyBanner?.error?.code === 'E_ACP_OVERLOADED', JSON.stringify(bodyBanner));
    check('30 high-traffic banner type is overloaded_error', bodyBanner?.error?.type === 'overloaded_error', JSON.stringify(bodyBanner));
  } finally {
    await env.cleanup();
  }

  const envNoRetry = await makeRateLimitEnv('log-signals-no429', { maxConsecutiveRateLimitRetries: 0 });
  try {
    const res = await callPool(envNoRetry.pool, {
      sessionId: 'log-400-disabled-counter',
      messages: [{ role: 'user', content: 'LOG_CONTENT_SAFETY_MARK' }]
    });
    const body = await res.json().catch(() => ({}));
    check(
      '30 log monitor still catches content_filter when consecutive-429 counter is disabled',
      res.status === 400 && body?.error?.code === 'E_ACP_CONTENT_FILTER',
      `${res.status} ${JSON.stringify(body)}`
    );
  } finally {
    await envNoRetry.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 32. Multi-prompt seed chunking (cold replay + oversized warm delta)
// ---------------------------------------------------------------------------
async function testSeedChunkingReplayAndWarmDelta() {
  section('32. Multi-prompt seed chunking (cold replay + oversized warm delta)');
  process.env.AGY_AGENT_VERSION = '1.6.1';
  const env = await makeEnv('seed-chunking', 1, {
    singlePromptMaxBytes: 1600,
    replayMaxBytes: 16000,
    seedCancelIntervalMs: 15
  });
  const seedFiller = (token, repeats = 24) =>
    `SEED_TOK_${token} ` +
    Array.from(
      { length: repeats },
      (_, i) => `SEED_CAPTURE_MARK padding ${i} lorem ipsum dolor sit amet consectetur`
    ).join(' ');
  try {
    const uEarly = { role: 'user', content: seedFiller('EARLY') };
    const aMid = { role: 'assistant', content: seedFiller('MID') };
    const uLate = { role: 'user', content: seedFiller('LATE') };
    const coldMessages = [uEarly, aMid, uLate];
    const cold = await streamText(env.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages: coldMessages,
      extra: { prompt_cache_key: 'ft_seed_cold' }
    });
    const coldText = sseText(cold.chunks);
    let log = await readLog(env.logPath);
    const promptTexts = log
      .split('\n')
      .filter((l) => l.startsWith('PROMPT '))
      .map(parsePromptTextLine);
    check(
      '32 seed chunking cancelled at least two seed chunks',
      (log.match(/SEED_CHUNK_CANCELLED/g) ?? []).length >= 2,
      log.slice(0, 4000)
    );
    check(
      '32 every cold replay prompt is within singlePromptMaxBytes',
      promptTexts.length > 2 && promptTexts.every((t) => Buffer.byteLength(t, 'utf8') <= 1600),
      promptTexts.map((t) => Buffer.byteLength(t, 'utf8')).join(',')
    );
    check(
      '32 final response sees early/mid/late tokens',
      coldText.includes('SEED_TOK_EARLY') &&
        coldText.includes('SEED_TOK_MID') &&
        coldText.includes('SEED_TOK_LATE'),
      coldText.slice(0, 800)
    );
    check(
      '32 seed chunk updates are silenced',
      !coldText.includes('SHOULD_BE_SILENCED_SEED_CHUNK'),
      coldText.slice(0, 800)
    );
    const cancelsBeforeWarm = (log.match(/SEED_CHUNK_CANCELLED/g) ?? []).length;
    const warmText =
      'SEED_CAPTURE_MARK ' +
      Array.from(
        { length: 38 },
        (_, i) => `SEED_CAPTURE_MARK warm padding ${i} sed do eiusmod tempor incididunt`
      ).join(' ') +
      ' SEED_TOK_WARM_START SEED_TOK_WARM_END';
    const warmMessages = [
      ...coldMessages,
      { role: 'assistant', content: coldText },
      { role: 'user', content: warmText }
    ];
    const warm = await streamText(env.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages: warmMessages,
      extra: { prompt_cache_key: 'ft_seed_cold' }
    });
    const warmOut = sseText(warm.chunks);
    log = await readLog(env.logPath);
    const warmPromptTexts = log
      .split('\n')
      .filter((l) => l.startsWith('PROMPT '))
      .map(parsePromptTextLine);
    check(
      '32 warm delta reuses existing session without extra SESSION_NEW',
      (log.match(/SESSION_NEW/g) ?? []).length === 1,
      String((log.match(/SESSION_NEW/g) ?? []).length)
    );
    check(
      '32 warm delta chunked seeding ran',
      (log.match(/SEED_CHUNK_CANCELLED/g) ?? []).length > cancelsBeforeWarm,
      log.slice(0, 5000)
    );
    check(
      '32 every warm prompt is within singlePromptMaxBytes',
      warmPromptTexts.every((t) => Buffer.byteLength(t, 'utf8') <= 1600),
      warmPromptTexts.map((t) => Buffer.byteLength(t, 'utf8')).join(',')
    );
    check(
      '32 warm response sees both warm tokens',
      warmOut.includes('SEED_TOK_WARM_START') && warmOut.includes('SEED_TOK_WARM_END'),
      warmOut.slice(0, 800)
    );
  } finally {
    await env.cleanup();
  }

  const abortEnv = await makeEnv('seed-chunking-abort', 1, {
    singlePromptMaxBytes: 1600,
    replayMaxBytes: 16000,
    seedCancelIntervalMs: 5000
  });
  try {
    const coldMessages2 = [
      { role: 'user', content: seedFiller('ABORT_EARLY') },
      { role: 'assistant', content: seedFiller('ABORT_MID') },
      { role: 'user', content: seedFiller('ABORT_LATE') }
    ];
    const ac = new AbortController();
    const abortReq = {
      method: 'POST',
      path: '/chat/completions',
      headers: { 'x-fatiao-sharing': '1' },
      body: new TextEncoder().encode(
        JSON.stringify({
          model: 'antigravity-test',
          stream: true,
          messages: coldMessages2,
          prompt_cache_key: 'ft_seed_abort'
        })
      )
    };
    const abortedPromise = abortEnv.pool.handleChatCompletions(
      { dataRoot: abortEnv.dataRoot, signal: ac.signal },
      abortReq
    );
    let firstSeedStarted = false;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const logText = await readLog(abortEnv.logPath);
      if (
        logText
          .split('\n')
          .some((l) => l.startsWith('PROMPT ') && l.includes('SEED_CAPTURE_MARK'))
      ) {
        firstSeedStarted = true;
        break;
      }
      await sleep(5);
    }
    check('32 abort sub-case first seed chunk started', firstSeedStarted);
    ac.abort(new Error('selfcheck abort mid-seed'));
    const abortedRes = await abortedPromise;
    const abortedBody = await abortedRes.text();
    check(
      '32 aborted cold replay returns non-200',
      abortedRes.status !== 200,
      `${abortedRes.status} ${abortedBody.slice(0, 400)}`
    );
    const logBeforeFollow = await readLog(abortEnv.logPath);
    const sessionNewBefore = (logBeforeFollow.match(/SESSION_NEW/g) ?? []).length;
    const follow = await streamText(abortEnv.pool, {
      headers: { 'x-fatiao-sharing': '1' },
      messages: coldMessages2,
      extra: { prompt_cache_key: 'ft_seed_abort' }
    });
    const followText = sseText(follow.chunks);
    const logAfterFollow = await readLog(abortEnv.logPath);
    const sessionNewAfter = (logAfterFollow.match(/SESSION_NEW/g) ?? []).length;
    check(
      '32 aborted half-seed invalidated (follow-up opens fresh SESSION_NEW)',
      sessionNewAfter > sessionNewBefore,
      `before=${sessionNewBefore} after=${sessionNewAfter}\n${logAfterFollow.slice(0, 4000)}`
    );
    check(
      '32 follow-up after aborted seed returns all tokens',
      follow.res.status === 200 &&
        followText.includes('SEED_TOK_ABORT_EARLY') &&
        followText.includes('SEED_TOK_ABORT_MID') &&
        followText.includes('SEED_TOK_ABORT_LATE'),
      followText.slice(0, 800)
    );
  } finally {
    await abortEnv.cleanup();
    delete process.env.AGY_AGENT_VERSION;
  }
}

// ---------------------------------------------------------------------------
// 33. Non-seed-capable server tail-preserving replay budget trimming
// ---------------------------------------------------------------------------
async function testNonSeedTailBudgetTrimming() {
  section('33. Non-seed-capable server tail-preserving replay budget trimming');
  process.env.AGY_AGENT_VERSION = '1.5.16';
  const env = await makeEnv('non-seed-budget', 1, { singlePromptMaxBytes: 1800 });
  try {
    const giantToolPayload =
      'GIANT_TOOL_HEAD ' +
      'A'.repeat(3000) +
      ' GIANT_TOOL_MIDDLE_UNIQUE ' +
      'B'.repeat(3000) +
      ' GIANT_TOOL_TAIL';
    const messages = [
      { role: 'user', content: 'EARLY_USER_QUESTION for tool run' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_big', type: 'function', function: { name: 'get_alpha', arguments: '{"n":1}' } }
        ]
      },
      { role: 'tool', tool_call_id: 'call_big', name: 'get_alpha', content: giantToolPayload },
      { role: 'assistant', content: 'RECENT_ASSISTANT_COMPLETION_42' },
      { role: 'user', content: 'FINAL_USER_SIGNAL_99' }
    ];
    const res = await streamText(env.pool, {
      sessionId: 'non-seed-budget',
      messages
    });
    check('33 request status 200', res.res.status === 200, String(res.res.status));
    const log = await readLog(env.logPath);
    const prompts = log
      .split('\n')
      .filter((l) => l.startsWith('PROMPT '))
      .map(parsePromptTextLine);
    const prompt = prompts[prompts.length - 1] ?? '';
    check(
      '33 no seed cancellation on non-seed server',
      !log.includes('SESSION_CANCEL') && !log.includes('SEED_CHUNK_CANCELLED'),
      log.slice(0, 4000)
    );
    check(
      '33 prompt byte length within singlePromptMaxBytes',
      prompts.length === 1 && Buffer.byteLength(prompt, 'utf8') <= 1800,
      prompts.map((t) => Buffer.byteLength(t, 'utf8')).join(',')
    );
    check(
      '33 latest user message preserved inside current_turn',
      /<current_turn>[\s\S]*FINAL_USER_SIGNAL_99[\s\S]*<\/current_turn>/.test(prompt),
      prompt.slice(-600)
    );
    check(
      '33 recent assistant completion preserved',
      prompt.includes('RECENT_ASSISTANT_COMPLETION_42'),
      prompt.slice(-800)
    );
    check(
      '33 giant early tool payload clipped or omitted',
      !prompt.includes('GIANT_TOOL_MIDDLE_UNIQUE'),
      prompt.slice(0, 1800)
    );
  } finally {
    await env.cleanup();
    delete process.env.AGY_AGENT_VERSION;
  }
}

// ---------------------------------------------------------------------------
// 34. Concurrent busy fork isolation + per-branch warm reuse + family disposal
// ---------------------------------------------------------------------------
async function testConcurrentBusyForkIsolation() {
  section('34. Concurrent busy fork isolation + per-branch warm reuse + family disposal');
  const env = await makeEnv('fork-isolation', 6, { maxSharingProcesses: 4 });
  try {
    const headers = { 'x-fatiao-sharing': '1' };
    const cacheKey = 'ft_fork';
    const u1 = { role: 'user', content: 'FORK_BASE_USER' };
    const a1 = { role: 'assistant', content: 'FORK_BASE_ASSISTANT' };
    const baseMessages = [u1, a1];
    const warm = await streamText(env.pool, {
      headers,
      messages: baseMessages,
      extra: { prompt_cache_key: cacheKey }
    });
    check('34 warm base turn status 200', warm.res.status === 200, String(warm.res.status));
    const baseKey = [...env.pool.sessions.keys()].find((k) => k.startsWith('sharing:cache:'));
    const initialPid = baseKey ? env.pool.sessions.get(baseKey)?.client.pid : undefined;
    check('34 warm sharing slot created', Boolean(baseKey) && typeof initialPid === 'number', `${baseKey} ${initialPid}`);

    const branchAMessages = [
      ...baseMessages,
      { role: 'user', content: 'FORK_SLOW_MARK main branch slow turn' }
    ];
    const branchAPromise = callPool(env.pool, {
      headers,
      messages: branchAMessages,
      extra: { prompt_cache_key: cacheKey }
    }).then(async (res) => ({ res, body: await res.text() }));
    const branchAStarted = await waitFor(() => {
      const entry = baseKey ? env.pool.sessions.get(baseKey) : undefined;
      return Boolean(entry && (entry.busy || entry.queuedTurns > 0));
    }, 3000, 10);
    check('34 branch A registered in-flight on primary', branchAStarted);

    const branchBMessages = [
      ...baseMessages,
      { role: 'user', content: 'companion branch user message' }
    ];
    const branchBPromise = callPool(env.pool, {
      headers,
      messages: branchBMessages,
      extra: { prompt_cache_key: cacheKey }
    }).then(async (res) => ({ res, body: await res.text() }));
    const [aOut, bOut] = await Promise.all([branchAPromise, branchBPromise]);
    const aText = sseText(parseSse(aOut.body));
    const bText = sseText(parseSse(bOut.body));
    check(
      '34 branch A status 200 with FORK_SLOW_OK',
      aOut.res.status === 200 && aText.includes('FORK_SLOW_OK'),
      `${aOut.res.status} ${aText.slice(0, 500)}`
    );
    check(
      '34 branch B status 200 on sibling slot',
      bOut.res.status === 200 && bText.length > 0,
      `${bOut.res.status} ${bText.slice(0, 500)}`
    );

    let log = await readLog(env.logPath);
    const familyKeys = [...env.pool.sessions.keys()].filter(
      (k) => k === baseKey || k.startsWith(`${baseKey}#fork:`)
    );
    const forkKey = familyKeys.find((k) => k !== baseKey);
    const forkPid = forkKey ? env.pool.sessions.get(forkKey)?.client.pid : undefined;
    const primaryPid = baseKey ? env.pool.sessions.get(baseKey)?.client.pid : undefined;
    check(
      '34 two distinct slots primary + #fork sibling',
      familyKeys.length === 2 && Boolean(forkKey) && forkKey.includes('#fork:'),
      familyKeys.join(',')
    );
    check(
      '34 primary and fork slots run distinct PIDs',
      typeof primaryPid === 'number' &&
        typeof forkPid === 'number' &&
        primaryPid !== forkPid &&
        primaryPid === initialPid,
      JSON.stringify({ primaryPid, forkPid, initialPid })
    );
    check(
      '34 zero SESSION_CANCEL during concurrent fork',
      !log.includes('SESSION_CANCEL'),
      log.slice(0, 5000)
    );
    check(
      '34 SESSION_NEW === 2 after primary + fork',
      (log.match(/SESSION_NEW/g) ?? []).length === 2,
      String((log.match(/SESSION_NEW/g) ?? []).length)
    );

    const followA = [
      ...branchAMessages,
      { role: 'assistant', content: aText },
      { role: 'user', content: 'branch A follow-up delta' }
    ];
    const followB = [
      ...branchBMessages,
      { role: 'assistant', content: bText },
      { role: 'user', content: 'branch B follow-up delta' }
    ];
    const followPromises = [
      callPool(env.pool, { headers, messages: followA, extra: { prompt_cache_key: cacheKey } }).then(
        async (res) => ({ res, body: await res.text() })
      ),
      callPool(env.pool, { headers, messages: followB, extra: { prompt_cache_key: cacheKey } }).then(
        async (res) => ({ res, body: await res.text() })
      )
    ];
    const [faOut, fbOut] = await Promise.all(followPromises);
    check(
      '34 branch A follow-up returns 200',
      faOut.res.status === 200 && sseText(parseSse(faOut.body)).length > 0,
      `${faOut.res.status}`
    );
    check(
      '34 branch B follow-up returns 200',
      fbOut.res.status === 200 && sseText(parseSse(fbOut.body)).length > 0,
      `${fbOut.res.status}`
    );
    const primaryAfter = baseKey ? env.pool.sessions.get(baseKey)?.client.pid : undefined;
    const forkAfter = forkKey ? env.pool.sessions.get(forkKey)?.client.pid : undefined;
    check(
      '34 follow-ups reuse each branch PID',
      primaryAfter === primaryPid && forkAfter === forkPid,
      JSON.stringify({ primaryAfter, forkAfter, primaryPid, forkPid })
    );
    log = await readLog(env.logPath);
    check(
      '34 no extra SESSION_NEW on warm branch follow-ups',
      (log.match(/SESSION_NEW/g) ?? []).length === 2,
      String((log.match(/SESSION_NEW/g) ?? []).length)
    );
    check(
      '34 still zero SESSION_CANCEL after follow-ups',
      !log.includes('SESSION_CANCEL'),
      log.slice(0, 5000)
    );

    await env.pool.disposeSession(baseKey);
    const disposed = await waitFor(
      () => env.pool.stats().activeSessions === 0 && env.pool.sessions.size === 0,
      3000,
      20
    );
    check(
      '34 disposeSession removes primary and #fork entries',
      disposed,
      JSON.stringify({ stats: env.pool.stats(), keys: [...env.pool.sessions.keys()] })
    );
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 35. Suspended tool-call branch fork isolation
// ---------------------------------------------------------------------------
async function testSuspendedToolBranchForkIsolation() {
  section('35. Suspended tool-call branch fork isolation + intact resume');
  const env = await makeEnv('suspend-fork', 6, { maxSharingProcesses: 4 });
  try {
    const headers = { 'x-fatiao-sharing': '1' };
    const cacheKey = 'ft_suspend_fork';
    const tools = [{
      type: 'function',
      function: {
        name: 'get_alpha',
        description: 'Returns 17',
        parameters: { type: 'object', properties: { n: { type: 'number' } } }
      }
    }];
    const u1 = { role: 'user', content: 'SUSPEND_FORK_BASE_USER' };
    const a1 = { role: 'assistant', content: 'SUSPEND_FORK_BASE_ASSISTANT' };
    const baseMessages = [u1, a1];
    const warm = await callPool(env.pool, {
      headers,
      messages: baseMessages,
      tools,
      extra: { prompt_cache_key: cacheKey }
    });
    const warmBody = await warm.text();
    check('35 warm base turn status 200', warm.status === 200, warmBody.slice(0, 400));
    const baseKey = [...env.pool.sessions.keys()].find((k) => k.startsWith('sharing:cache:'));
    check('35 warm sharing slot created', Boolean(baseKey), [...env.pool.sessions.keys()].join(','));

    const branchAMessages = [
      ...baseMessages,
      { role: 'user', content: 'FORK_SUSPEND_TOOL_MARK hold get_alpha' }
    ];
    const rA = await callPool(env.pool, {
      headers,
      messages: branchAMessages,
      tools,
      extra: { prompt_cache_key: cacheKey }
    });
    const bodyA = await rA.text();
    const toolDelta = parseSse(bodyA).find((c) => c.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls;
    const callId = toolDelta?.[0]?.id;
    const args = toolDelta?.[0]?.function?.arguments ?? '{"n":1}';
    check(
      '35 branch A status 200 suspended on get_alpha',
      rA.status === 200 &&
        Array.isArray(toolDelta) &&
        toolDelta[0].function?.name === 'get_alpha' &&
        typeof callId === 'string' &&
        callId.length > 0,
      `${rA.status} ${JSON.stringify(toolDelta)}`
    );

    const branchBMessages = [
      ...baseMessages,
      { role: 'user', content: 'background review branch B' }
    ];
    const rB = await callPool(env.pool, {
      headers,
      messages: branchBMessages,
      tools,
      extra: { prompt_cache_key: cacheKey }
    });
    const bodyB = await rB.text();
    const textB = sseText(parseSse(bodyB));
    check(
      '35 branch B succeeds while A suspended',
      rB.status === 200 && textB.length > 0,
      `${rB.status} ${textB.slice(0, 500)}`
    );
    let log = await readLog(env.logPath);
    const keysNow = [...env.pool.sessions.keys()];
    check(
      '35 branch B created sibling #fork slot',
      Boolean(baseKey) && keysNow.some((k) => k === baseKey || k.startsWith(`${baseKey}#fork:`)) &&
        keysNow.some((k) => baseKey && k.startsWith(`${baseKey}#fork:`)),
      keysNow.join(',')
    );
    check(
      '35 zero SESSION_CANCEL while branch B forked',
      !log.includes('SESSION_CANCEL'),
      log.slice(0, 4000)
    );

    const toolMessages = [
      ...branchAMessages,
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: callId, type: 'function', function: { name: 'get_alpha', arguments: args } }]
      },
      { role: 'tool', tool_call_id: callId, name: 'get_alpha', content: '17' }
    ];
    const rA2 = await callPool(env.pool, {
      headers,
      messages: toolMessages,
      tools,
      extra: { prompt_cache_key: cacheKey }
    });
    const bodyA2 = await rA2.text();
    const textA2 = sseText(parseSse(bodyA2));
    log = await readLog(env.logPath);
    const toolResultLine = log.split('\n').find((l) => l.startsWith('FORK_TOOL_RESULT ')) ?? '';
    check(
      '35 resumed branch A returns FORK_RESUMED_OK:17',
      rA2.status === 200 && textA2.includes('FORK_RESUMED_OK:17'),
      `${rA2.status} ${textA2.slice(0, 800)}`
    );
    check(
      '35 resumed tool result has real output, not isError',
      toolResultLine.includes('"text":"17"') && !toolResultLine.includes('"isError":true'),
      toolResultLine
    );
    check(
      '35 zero SESSION_CANCEL through branch A resume',
      !log.includes('SESSION_CANCEL'),
      log.slice(0, 5000)
    );
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 36. Pool exhaustion during concurrent fork preserves busy primary
// ---------------------------------------------------------------------------
async function testForkExhaustionPreservesPrimary() {
  section('36. Pool exhaustion during concurrent fork preserves busy primary');
  const env = await makeEnv('fork-exhaust', 2, { maxSharingProcesses: 1 });
  try {
    const headers = { 'x-fatiao-sharing': '1' };
    const cacheKey = 'ft_exhaust';
    const baseMessages = [
      { role: 'user', content: 'EXHAUST_BASE_USER' },
      { role: 'assistant', content: 'EXHAUST_BASE_ASSISTANT' }
    ];
    const warm = await callPool(env.pool, {
      headers,
      messages: baseMessages,
      extra: { prompt_cache_key: cacheKey }
    });
    const warmBody = await warm.text();
    check('36 warm base turn status 200', warm.status === 200, warmBody.slice(0, 400));
    const baseKey = [...env.pool.sessions.keys()].find((k) => k.startsWith('sharing:cache:'));
    check('36 warm sharing slot created', Boolean(baseKey), [...env.pool.sessions.keys()].join(','));

    const branchAMessages = [
      ...baseMessages,
      { role: 'user', content: 'FORK_SLOW_MARK exhaust primary branch' }
    ];
    const branchAPromise = callPool(env.pool, {
      headers,
      messages: branchAMessages,
      extra: { prompt_cache_key: cacheKey }
    }).then(async (res) => ({ res, body: await res.text() }));
    const branchAStarted = await waitFor(() => {
      const entry = baseKey ? env.pool.sessions.get(baseKey) : undefined;
      return Boolean(entry && entry.busy);
    }, 3000, 10);
    check('36 branch A busy on sole sharing slot', branchAStarted);

    const rB = await callPool(env.pool, {
      headers,
      messages: [...baseMessages, { role: 'user', content: 'divergent branch B' }],
      extra: { prompt_cache_key: cacheKey }
    });
    const bodyB = await rB.text();
    let parsedB = null;
    try { parsedB = JSON.parse(bodyB); } catch { parsedB = null; }
    check(
      '36 divergent branch B returns 503 E_ACP_POOL_EXHAUSTED',
      rB.status === 503 && parsedB?.error?.code === 'E_ACP_POOL_EXHAUSTED',
      `${rB.status} ${bodyB.slice(0, 500)}`
    );
    const aOut = await branchAPromise;
    const aText = sseText(parseSse(aOut.body));
    check(
      '36 busy primary branch A completes cleanly',
      aOut.res.status === 200 && aText.includes('FORK_SLOW_OK'),
      `${aOut.res.status} ${aText.slice(0, 500)}`
    );
    const log = await readLog(env.logPath);
    check(
      '36 zero SESSION_CANCEL on exhaustion',
      !log.includes('SESSION_CANCEL'),
      log.slice(0, 4000)
    );
    const primaryPidBeforeRetry = baseKey ? env.pool.sessions.get(baseKey)?.client.pid : undefined;
    const rBRetry = await callPool(env.pool, {
      headers,
      messages: [...baseMessages, { role: 'user', content: 'divergent branch B' }],
      extra: { prompt_cache_key: cacheKey }
    });
    const bodyBRetry = await rBRetry.text();
    const textBRetry = sseText(parseSse(bodyBRetry));
    check(
      '36 retried fork request succeeds after pool admission failure (no ghost creatingMeta)',
      rBRetry.status === 200 && textBRetry.length > 0,
      `${rBRetry.status} ${bodyBRetry.slice(0, 500)}`
    );
    const familyKeysAfterRetry = [...env.pool.sessions.keys()].filter(
      (k) => k === baseKey || (Boolean(baseKey) && k.startsWith(`${baseKey}#fork:`))
    );
    check(
      '36 retried fork reuses idle primary without ghost fork slot',
      Boolean(baseKey) &&
        familyKeysAfterRetry.length === 1 &&
        familyKeysAfterRetry[0] === baseKey &&
        env.pool.sessions.get(baseKey)?.client.pid === primaryPidBeforeRetry,
      `${familyKeysAfterRetry.join(',')} pid=${primaryPidBeforeRetry}`
    );
  } finally {
    await env.cleanup();
  }
}


// ---------------------------------------------------------------------------
// 37. Idle warm live tool catalog growth + removal via real stdio relay
// ---------------------------------------------------------------------------
async function testLiveToolCatalogIdleRefresh() {
  section('37. Idle warm live tool catalog growth + removal via stdio relay');
  const env = await makeEnv('live-catalog');
  try {
    const toolA = {
      type: 'function',
      function: {
        name: 'get_alpha', description: 'Returns 17',
        parameters: { type: 'object', properties: { n: { type: 'number' } } }
      }
    };
    const toolB = {
      type: 'function',
      function: {
        name: 'get_beta', description: 'Returns 25',
        parameters: { type: 'object', properties: { n: { type: 'number' } } }
      }
    };
    const sessionId = 'sess-live-catalog';
    const u0 = { role: 'user', content: 'Reply HI live 0' };
    const r0 = await streamText(env.pool, { sessionId, messages: [u0] });
    const reply0 = sseText(r0.chunks);
    check('37 turn with 0 tools answered', reply0.includes('HI'), r0.text.slice(0, 300));
    const entry0 = env.pool.sessions.get(sessionId);
    check(
      '37 entry provisioned stdio relay script',
      entry0?.mcpTransport === 'stdio' && Boolean(entry0?.mcpRelayPath),
      JSON.stringify({ transport: entry0?.mcpTransport, relayPath: entry0?.mcpRelayPath })
    );
    const subscribed = await waitFor(
      () => Boolean(env.pool.sessions.get(sessionId)?.bridge.hasEventSubscribers()),
      3000,
      10
    );
    check('37 relay subscribed to bridge SSE events', subscribed);

    const m1 = [...[u0, { role: 'assistant', content: reply0 }, { role: 'user', content: 'Reply HI live 1' }]];
    const r1 = await streamText(env.pool, { sessionId, messages: m1, tools: [toolA] });
    const reply1 = sseText(r1.chunks);
    check('37 0 -> 1 tool warm turn answered', r1.res.status === 200 && reply1.includes('HI'), r1.text.slice(0, 300));

    const m2 = [...m1, { role: 'assistant', content: reply1 }, { role: 'user', content: 'Reply HI live 2' }];
    const r2 = await streamText(env.pool, { sessionId, messages: m2, tools: [toolA, toolB] });
    const reply2 = sseText(r2.chunks);
    check('37 1 -> 2 tools warm turn answered', r2.res.status === 200 && reply2.includes('HI'), r2.text.slice(0, 300));

    const m3 = [...m2, { role: 'assistant', content: reply2 }, { role: 'user', content: 'Reply HI live 3' }];
    const r3 = await streamText(env.pool, { sessionId, messages: m3, tools: [toolB] });
    const reply3 = sseText(r3.chunks);
    check('37 2 -> 1 tool removal warm turn answered', r3.res.status === 200 && reply3.includes('HI'), r3.text.slice(0, 300));

    const log = await readLog(env.logPath);
    const newCount = (log.match(/SESSION_NEW/g) ?? []).length;
    check('37 SESSION_NEW count stays 1 across all catalog changes', newCount === 1, `count=${newCount}\n${log.slice(0, 3000)}`);
    const promptLines = log.split('\n').filter((l) => l.startsWith('PROMPT '));
    const promptTexts = promptLines.map(parsePromptTextLine);
    check(
      '37 zero cold replay (4 delta prompts, only first contains live 0)',
      promptLines.length === 4 &&
        promptTexts[0].includes('live 0') &&
        !promptTexts.slice(1).some((t) => t.includes('live 0')),
      JSON.stringify(promptTexts).slice(0, 1500)
    );
    const liveLists = log
      .split('\n')
      .filter((l) => l.startsWith('MCP_LIVE_TOOLS_LIST '))
      .map((l) => {
        try { return JSON.parse(l.slice('MCP_LIVE_TOOLS_LIST '.length)); } catch { return null; }
      })
      .filter(Boolean);
    const toolNamesSeq = liveLists.map((x) => (Array.isArray(x.tools) ? x.tools : []));
    check(
      '37 liveListedTools reflects growth 0 -> 1 -> 2 -> removal 2 -> 1',
      toolNamesSeq.some((t) => t.length === 0) &&
        toolNamesSeq.some((t) => t.includes('get_alpha') && !t.includes('get_beta')) &&
        toolNamesSeq.some((t) => t.includes('get_alpha') && t.includes('get_beta')) &&
        toolNamesSeq.some((t) => t.length === 1 && t[0] === 'get_beta'),
      JSON.stringify(toolNamesSeq)
    );

    const entry = env.pool.sessions.get(sessionId);
    const permissionOptions = [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' }
    ];
    const permRemoved = entry.client.permissionResponse({
      toolCall: {
        name: 'call_mcp_tool',
        kind: 'execute',
        args: { ServerName: 'fatiao_client_tools', ToolName: 'get_alpha' }
      },
      options: permissionOptions
    });
    const permKept = entry.client.permissionResponse({
      toolCall: {
        name: 'call_mcp_tool',
        kind: 'execute',
        args: { ServerName: 'fatiao_client_tools', ToolName: 'get_beta' }
      },
      options: permissionOptions
    });
    const denied = (r) =>
      (r?.outcome?.outcome === 'selected' && String(r.outcome.optionId || '').includes('reject')) ||
      r?.outcome?.outcome === 'cancelled';
    const allowed = (r) =>
      r?.outcome?.outcome === 'selected' && String(r.outcome.optionId || '').includes('allow');
    check('37 removed tool rejected by permission gate', denied(permRemoved), JSON.stringify(permRemoved));
    check('37 retained tool still allowed by permission gate', allowed(permKept), JSON.stringify(permKept));
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 38. Mid-turn suspended tools/call + toolsChanged steer flow
// ---------------------------------------------------------------------------
async function testMidTurnToolCatalogSteer() {
  section('38. Mid-turn suspended tool-call + toolsChanged steer flow');
  const env = await makeEnv('steer-catalog');
  try {
    const toolAlpha = {
      type: 'function',
      function: {
        name: 'get_alpha', description: 'Returns 17',
        parameters: { type: 'object', properties: { n: { type: 'number' } } }
      }
    };
    const toolGamma = {
      type: 'function',
      function: {
        name: 'get_gamma', description: 'Returns 99',
        parameters: { type: 'object', properties: { n: { type: 'number' } } }
      }
    };
    const sessionId = 'sess-steer';
    const u1 = { role: 'user', content: 'STEER_TOOL_MARK start' };
    const r1 = await streamText(env.pool, { sessionId, messages: [u1], tools: [toolAlpha] });
    const tc1 = r1.chunks
      .find((c) => c.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls;
    check(
      '38 initial request suspends on get_alpha',
      Array.isArray(tc1) && tc1.length === 1 && tc1[0].function?.name === 'get_alpha',
      JSON.stringify(tc1)
    );
    const callId1 = tc1?.[0]?.id;
    const args1 = tc1?.[0]?.function?.arguments ?? '{"n":1}';
    const subscribed = await waitFor(
      () => Boolean(env.pool.sessions.get(sessionId)?.bridge.hasEventSubscribers()),
      3000,
      10
    );
    check('38 relay subscribed SSE before steer', subscribed);

    const tools2 = [toolAlpha, toolGamma];
    const messages2 = [
      u1,
      {
        role: 'assistant', content: '',
        tool_calls: [{
          id: callId1, type: 'function',
          function: { name: 'get_alpha', arguments: args1 }
        }]
      },
      { role: 'tool', tool_call_id: callId1, name: 'get_alpha', content: '17' }
    ];
    const r2 = await streamText(env.pool, { sessionId, messages: messages2, tools: tools2 });
    const tc2 = r2.chunks
      .find((c) => c.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls;
    const gammaCall = Array.isArray(tc2)
      ? tc2.find((t) => t.function?.name === 'get_gamma')
      : undefined;
    check(
      '38 steer request returns newly added get_gamma tool call',
      r2.res.status === 200 && Boolean(gammaCall),
      `${r2.res.status} ${JSON.stringify(tc2)} ${r2.text.slice(0, 500)}`
    );
    const callId2 = gammaCall?.id;
    const args2 = gammaCall?.function?.arguments ?? '{"n":3}';
    const messages3 = [
      ...messages2,
      {
        role: 'assistant', content: '',
        tool_calls: [{
          id: callId2, type: 'function',
          function: { name: 'get_gamma', arguments: args2 }
        }]
      },
      { role: 'tool', tool_call_id: callId2, name: 'get_gamma', content: '99' }
    ];
    const r3 = await streamText(env.pool, { sessionId, messages: messages3, tools: tools2 });
    const text3 = sseText(r3.chunks);
    check(
      '38 gamma tool invocation completes on same session',
      r3.res.status === 200 && text3.includes('STEER_GAMMA_OK:99'),
      `${r3.res.status} ${text3.slice(0, 600)}`
    );

    const log = await readLog(env.logPath);
    const newCount = (log.match(/SESSION_NEW/g) ?? []).length;
    const cancelCount = (log.match(/SESSION_CANCEL/g) ?? []).length;
    check('38 SESSION_NEW count stays 1 through mid-turn steer', newCount === 1, `count=${newCount}\n${log.slice(0, 4000)}`);
    check('38 steer sent session/cancel once', cancelCount === 1, `cancel=${cancelCount}\n${log.slice(0, 4000)}`);
    const promptLines = log.split('\n').filter((l) => l.startsWith('PROMPT '));
    const promptTexts = promptLines.map(parsePromptTextLine);
    check(
      '38 refresh prompt sent on same session with catalog refresh text',
      promptLines.length === 2 &&
        promptLines.every((l) => l.includes('sessionId=acp-sess-1')) &&
        promptTexts.some((t) => t.includes(ACP_TOOL_CATALOG_REFRESH_PROMPT)),
      JSON.stringify(promptTexts).slice(0, 1200)
    );
    check(
      '38 first and gamma tool results reached fake-agy',
      log.includes('STEER_FIRST_TOOL_RESULT') &&
        log.includes('"text":"17"') &&
        log.includes('STEER_GAMMA_TOOL_RESULT') &&
        log.includes('"text":"99"'),
      log.slice(0, 5000)
    );
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 39. Mid-turn steer fallback safety
// ---------------------------------------------------------------------------
async function testMidTurnSteerFallback() {
  section('39. Mid-turn steer fallback safety (unexpected output / sync timeout)');
  const toolAlpha = {
    type: 'function',
    function: {
      name: 'get_alpha', description: 'Returns 17',
      parameters: { type: 'object', properties: { n: { type: 'number' } } }
    }
  };
  const toolGamma = {
    type: 'function',
    function: {
      name: 'get_gamma', description: 'Returns 99',
      parameters: { type: 'object', properties: { n: { type: 'number' } } }
    }
  };
  const runScenario = async (label, envExtra, setupEnv, cleanupEnv) => {
    const env = await makeEnv(label, 2, envExtra);
    setupEnv?.();
    try {
      const sessionId = `sess-${label}`;
      const u1 = { role: 'user', content: 'STEER_TOOL_MARK fallback' };
      const r1 = await streamText(env.pool, { sessionId, messages: [u1], tools: [toolAlpha] });
      const tc1 = r1.chunks
        .find((c) => c.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls;
      check(`39 ${label} initial suspend captured`, Array.isArray(tc1) && tc1[0]?.id, JSON.stringify(tc1));
      const callId = tc1?.[0]?.id;
      const args = tc1?.[0]?.function?.arguments ?? '{"n":1}';
      await waitFor(
        () => Boolean(env.pool.sessions.get(sessionId)?.bridge.hasEventSubscribers()),
        3000,
        10
      );
      const tools2 = [toolAlpha, toolGamma];
      const messages2 = [
        u1,
        {
          role: 'assistant', content: '',
          tool_calls: [{ id: callId, type: 'function', function: { name: 'get_alpha', arguments: args } }]
        },
        { role: 'tool', tool_call_id: callId, name: 'get_alpha', content: '17' }
      ];
      const r2 = await streamText(env.pool, { sessionId, messages: messages2, tools: tools2 });
      const text2 = sseText(r2.chunks);
      check(
        `39 ${label} falls back cleanly to fresh session/new + replay`,
        r2.res.status === 200 && text2.includes('STEER_FALLBACK_REPLAY_OK'),
        `${r2.res.status} ${text2.slice(0, 600)}`
      );
      const log = await readLog(env.logPath);
      const newCount = (log.match(/SESSION_NEW/g) ?? []).length;
      check(`39 ${label} reopened with SESSION_NEW=2`, newCount === 2, `count=${newCount}\n${log.slice(0, 4000)}`);
      const prompts = log
        .split('\n')
        .filter((l) => l.startsWith('PROMPT '))
        .map(parsePromptTextLine);
      const lastPrompt = prompts[prompts.length - 1] ?? '';
      check(
        `39 ${label} replay preserves user + tool context`,
        lastPrompt.includes('STEER_TOOL_MARK') &&
          lastPrompt.includes('get_alpha') &&
          lastPrompt.includes('17'),
        lastPrompt.slice(0, 1500)
      );
    } finally {
      await env.cleanup();
      cleanupEnv?.();
    }
  };

  await runScenario(
    'steer-unexpected',
    { toolCatalogSyncTimeoutMs: 500 },
    () => { process.env.AGY_STEER_UNEXPECTED_TEXT = '1'; },
    () => { delete process.env.AGY_STEER_UNEXPECTED_TEXT; }
  );
  await runScenario(
    'steer-nosync',
    { toolCatalogSyncTimeoutMs: 200 },
    () => { process.env.AGY_IGNORE_LIVE_LIST_CHANGED = '1'; },
    () => { delete process.env.AGY_IGNORE_LIVE_LIST_CHANGED; }
  );
}

// ---------------------------------------------------------------------------
// 40. Cross-process parked session/resume with changed toolsDigest
// ---------------------------------------------------------------------------
async function testParkedResumeWithChangedTools() {
  section('40. Cross-process parked session/resume with changed toolsDigest');
  process.env.AGY_SESSION_RESUME = '1';
  const env = await makeEnv('resume-tools-live', 4, {
    resumeTtlMs: 60000,
    maxParkedSessions: 4,
    idleTtlMs: 60
  });
  try {
    const toolAlpha = {
      type: 'function',
      function: {
        name: 'get_alpha', description: 'Returns 17',
        parameters: { type: 'object', properties: { n: { type: 'number' } } }
      }
    };
    const toolGamma = {
      type: 'function',
      function: {
        name: 'get_gamma', description: 'Returns 99',
        parameters: { type: 'object', properties: { n: { type: 'number' } } }
      }
    };
    const sessionId = 'resume-live-tools';
    const u1 = { role: 'user', content: 'RESUME_LIVE_TOOL_TURN_ONE' };
    const r1 = await streamText(env.pool, { sessionId, messages: [u1], tools: [toolAlpha] });
    const reply1 = sseText(r1.chunks);
    check('40 initial stdio session answered', r1.res.status === 200 && reply1.includes('reply-'), r1.text.slice(0, 300));
    const entry1 = env.pool.sessions.get(sessionId);
    const cwd1 = entry1?.cwd ?? '';
    const sid1 = entry1?.acpSessionId ?? '';
    check('40 initial entry has session id + cwd', Boolean(cwd1) && Boolean(sid1), JSON.stringify({ cwd1, sid1 }));
    const parkedStarted = await waitFor(() => Boolean(entry1?.disposePromise), 5000, 20);
    if (entry1?.disposePromise) await entry1.disposePromise.catch(() => {});
    const parked = parkedStarted && !env.pool.sessions.has(sessionId);
    check('40 idle resumable entry parked', parked && (await pathExists(cwd1)), [...env.pool.sessions.keys()].join(','));

    const followMessages = [
      u1,
      { role: 'assistant', content: reply1 },
      { role: 'user', content: 'RESUME_LIVE_TOOL_TURN_TWO' }
    ];
    const r2 = await streamText(env.pool, {
      sessionId,
      messages: followMessages,
      tools: [toolAlpha, toolGamma]
    });
    const reply2 = sseText(r2.chunks);
    check('40 resumed follow-up answered', r2.res.status === 200 && reply2.includes('reply-'), r2.text.slice(0, 300));
    const log = await readLog(env.logPath);
    const newCount = (log.match(/SESSION_NEW/g) ?? []).length;
    const resumeCount = (log.match(/SESSION_RESUME /g) ?? []).length;
    check(
      '40 prior parked session resumed with SESSION_RESUME=1 and SESSION_NEW=1',
      resumeCount === 1 && newCount === 1,
      `SESSION_RESUME=${resumeCount} SESSION_NEW=${newCount}\n${log.slice(0, 3000)}`
    );
    const resumeLine = log.split('\n').find((l) => l.startsWith('SESSION_RESUME ')) ?? '';
    check(
      '40 session/resume used original sessionId + cwd',
      resumeLine.includes(`sessionId=${sid1}`) && resumeLine.includes(`cwd=${cwd1}`),
      resumeLine.slice(0, 1000)
    );
    const liveLists = log
      .split('\n')
      .filter((l) => l.startsWith('MCP_LIVE_TOOLS_LIST '))
      .map((l) => {
        try { return JSON.parse(l.slice('MCP_LIVE_TOOLS_LIST '.length)); } catch { return null; }
      })
      .filter(Boolean);
    const lastTools = liveLists[liveLists.length - 1]?.tools ?? [];
    check(
      '40 updated tools (get_alpha + get_gamma) listed after resume',
      Array.isArray(lastTools) && lastTools.includes('get_alpha') && lastTools.includes('get_gamma'),
      JSON.stringify(lastTools)
    );
    const prompts = log
      .split('\n')
      .filter((l) => l.startsWith('PROMPT '))
      .map(parsePromptTextLine);
    const lastPrompt = prompts[prompts.length - 1] ?? '';
    check(
      '40 resumed turn sent only delta user message',
      lastPrompt.includes('RESUME_LIVE_TOOL_TURN_TWO') && !lastPrompt.includes('RESUME_LIVE_TOOL_TURN_ONE'),
      lastPrompt.slice(0, 1000)
    );
  } finally {
    await env.cleanup();
    delete process.env.AGY_SESSION_RESUME;
  }
}

// ---------------------------------------------------------------------------
// 41. Startup MCP preload verification + recovery + legacy HTTP transport option
// ---------------------------------------------------------------------------
async function testStartupMcpPreloadRecovery() {
  section('41. Startup MCP preload verification + recovery + http transport option');
  const toolAlpha = {
    type: 'function',
    function: {
      name: 'get_alpha', description: 'Returns 17',
      parameters: { type: 'object', properties: { n: { type: 'number' } } }
    }
  };

  const markerDir = await mkdtemp(join(tmpdir(), 'fatiao-preload-once-'));
  const markerFile = join(markerDir, 'fired');
  process.env.AGY_MCP_PRELOAD_FAIL_ONCE_FILE = markerFile;
  const envOnce = await makeRateLimitEnv('preload-backoff-once', {
    startupMcpVerifyTimeoutMs: 1500,
    startupMcpMaxRetries: 2
  });
  try {
    const r = await streamText(envOnce.pool, {
      sessionId: 'preload-once',
      messages: [{ role: 'user', content: 'Reply HI after preload retry' }],
      tools: [toolAlpha]
    });
    check(
      '41 transient preload failure recovered with HTTP 200',
      r.res.status === 200 && sseText(r.chunks).includes('HI'),
      `${r.res.status} ${r.text.slice(0, 600)}`
    );
    const log = await readLog(envOnce.logPath);
    check(
      '41 first attempt logged preload failure line',
      log.includes("Failed to preload the session's MCP servers"),
      log.slice(0, 3000)
    );
    check(
      '41 recovery retried with fresh SESSION_NEW=2',
      (log.match(/SESSION_NEW/g) ?? []).length === 2,
      String((log.match(/SESSION_NEW/g) ?? []).length)
    );
    const entry = envOnce.pool.sessions.get('preload-once');
    check(
      '41 fresh healthy entry remains live after recovery',
      Boolean(entry) && !entry.client.isClosed && Boolean(entry.acpSessionId),
      JSON.stringify({ has: Boolean(entry), closed: entry?.client.isClosed, sid: entry?.acpSessionId })
    );
  } finally {
    await envOnce.cleanup();
    delete process.env.AGY_MCP_PRELOAD_FAIL_ONCE_FILE;
    await rm(markerDir, { recursive: true, force: true }).catch(() => {});
  }

  process.env.AGY_SIMULATE_MCP_UNLISTED = '1';
  const envFail = await makeEnv('preload-persistent-fail', 4, {
    startupMcpVerifyTimeoutMs: 150,
    startupMcpMaxRetries: 2
  });
  try {
    const res = await callPool(envFail.pool, {
      sessionId: 'preload-unlisted',
      messages: [{ role: 'user', content: 'MCP_TOOL_MARK should never run' }],
      tools: [toolAlpha],
      stream: false
    });
    const body = await res.json().catch(() => ({}));
    check('41 persistent unlisted returns HTTP 502', res.status === 502, String(res.status));
    check(
      '41 persistent unlisted carries E_ACP_MCP_UNLISTED',
      body?.error?.code === 'E_ACP_MCP_UNLISTED',
      JSON.stringify(body)
    );
    const log = await readLog(envFail.logPath);
    const newCount = (log.match(/SESSION_NEW/g) ?? []).length;
    check('41 bounded retries attempted 3 fresh session/new opens', newCount === 3, `count=${newCount}`);
    check('41 no prompt ran against silently unlisted sessions', !/^PROMPT /m.test(log), log.slice(0, 2000));
    check('41 no ghost sessions remain after failure', envFail.pool.sessions.size === 0, [...envFail.pool.sessions.keys()].join(','));
  } finally {
    await envFail.cleanup();
    delete process.env.AGY_SIMULATE_MCP_UNLISTED;
  }

  const envHttp = await makeEnv('http-transport-option', 4, { mcpTransport: 'http' });
  try {
    const r = await streamText(envHttp.pool, {
      sessionId: 'http-transport',
      messages: [{ role: 'user', content: 'Reply HI http transport' }],
      tools: [toolAlpha]
    });
    check('41 explicit http transport turn answered', r.res.status === 200 && sseText(r.chunks).includes('HI'), r.text.slice(0, 400));
    const log = await readLog(envHttp.logPath);
    const newLine = log.split('\n').find((l) => l.startsWith('SESSION_NEW ')) ?? '';
    const paramsIdx = newLine.indexOf(' params=');
    let params = null;
    try { params = paramsIdx >= 0 ? JSON.parse(newLine.slice(paramsIdx + ' params='.length)) : null; } catch { params = null; }
    const servers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
    check(
      '41 explicit mcpTransport:http registers legacy { name, url, headers } MCP server',
      servers.length === 1 &&
        servers[0]?.name === 'fatiao_client_tools' &&
        typeof servers[0]?.url === 'string' &&
        /^Bearer\s+/.test(String(servers[0]?.headers?.Authorization ?? '')) &&
        typeof servers[0]?.command !== 'string',
      JSON.stringify(servers)
    );
  } finally {
    await envHttp.cleanup();
  }
}

async function main() {
  await testEnvAndKey();
  await testParallelIsolation();
  await testSameSessionSerialization();
  await testHistoryDivergence();
  await testToolCalling();
  await testToolsRegisteredBeforeSessionNew();
  await testNonStreaming();
  await testPoolCapAndExhaustion();
  await testEphemeralCleanup();
  await testDispose();
  await testConcurrentColdStartCap();
  await testSharingLocalFirstAndAntiEviction();
  await testSharingCapExhaustionAndLocalAdmission();
  await testSharingSessionIdCollisionIsolation();
  await testWrappedMcpPermission();
  await testSharingUsageNormalization();
  await testToolHistoryReplaySerialization();
  await testRealtimeIncrementalStreaming();
  await testPreFirstChunkStreamError();
  await testConsumerStreamCancel();
  await testSequentialAndParallelToolContinuation();
  await testDivergedAndTimeoutRecovery();
  await testSharingPoolingAndNoKeyToolResume();
  await testBannersCatalogConfigAndSetModelErrors();
  await testEmptyRecoverySystemAppendAndWorkspace();
  await testConsecutiveRateLimitFastFail();
  await testSlashCommandsWave2();
  await testSlashRestoreOutput();
  await testMultimodalPromptBlocks();
  await testCrossProcessSessionResume();
  await testExpandedLogMonitorAndBanner();
  await testSeedChunkingReplayAndWarmDelta();
  await testNonSeedTailBudgetTrimming();
  await testConcurrentBusyForkIsolation();
  await testSuspendedToolBranchForkIsolation();
  await testForkExhaustionPreservesPrimary();
  await testLiveToolCatalogIdleRefresh();
  await testMidTurnToolCatalogSteer();
  await testMidTurnSteerFallback();
  await testParkedResumeWithChangedTools();
  await testStartupMcpPreloadRecovery();
}

main()
  .then(async () => {
    console.log(`\n${checks - failed} passed, ${failed} failed`);
    // No hanging handles may survive: pool sweep timers are unref'd and every
    // child/bridge was disposed above. Exit explicitly with the tally.
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch(async (err) => {
    console.error('SELFCHECK CRASH:', err);
    console.log(`\n${checks - failed} passed, ${failed + 1} failed`);
    process.exit(1);
  });
