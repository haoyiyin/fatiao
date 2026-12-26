#!/usr/bin/env node
/**
 * acpP1Hardening.selfcheck — dedicated end-to-end integration gate for the
 * PR C P1 ACP hardening capabilities (#7 volatile system text + tolerant
 * history prefix, client compaction fold guards + anti-loop, #8 disk-persisted
 * parked session resume + adapter dispose/logout lifecycle, #10 per-step
 * SQLite usage including real-agy 64-bit -1 varint rows, incremental cursors,
 * multi-segment tool turns, and steps-table fallback).
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpP1Hardening.selfcheck.mjs
 *
 * Pure Node harness. Spawns a real temp `fake-agy` Node script speaking ACP
 * JSON-RPC 2.0 over stdio plus a stdio MCP relay child, with zero hardcoded
 * absolute paths (all fixtures/modules resolve relative to this file).
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn as nodeSpawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAcpSessionPool } from './acpSessionPool.ts';
import { createAntigravityAcpAdapter } from '../oauth/providers/antigravityAcp.ts';
import {
  ACP_PARKED_SESSIONS_FILENAME,
  loadParkedSessionsFromDisk
} from './acpParkedStore.ts';

// ---------------------------------------------------------------------------
// Fake `agy` script. Logs every ACP method/prompt to AGY_LOG, supports
// initialize/session/new/session/resume/session/close/session/set_model/
// session/set_config_option/session/cancel/session/prompt, and writes real
// read-only SQLite usage fixtures into the isolated HOME's agy conversations
// dir when prompt markers request them.
// ---------------------------------------------------------------------------
const FAKE_AGY_SCRIPT = String.raw`
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

const logPath = process.env.AGY_LOG || '';
function log(line) {
  if (!logPath) return;
  try { appendFileSync(logPath, line + '\n'); } catch { /* ignore */ }
}
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function respond(id, result) { send({ jsonrpc: '2.0', id, result }); }
function rpcError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

const cliArgs = process.argv.slice(2);
if (cliArgs.includes('--version')) {
  process.stdout.write('agy 1.6.5\n');
  process.exit(0);
}

// --- protobuf wire helpers (agy generation metadata) ----------------------
function varint(value) {
  let v = BigInt(value);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}
function fieldVarint(field, value) {
  return Buffer.concat([varint((BigInt(field) << 3n) | 0n), varint(value)]);
}
function fieldBytes(field, payload) {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([varint((BigInt(field) << 3n) | 2n), varint(p.length), p]);
}
function usageMsg(u) {
  const parts = [];
  if (u.input) parts.push(fieldVarint(2, u.input));
  if (u.output) parts.push(fieldVarint(3, u.output));
  if (u.write) parts.push(fieldVarint(4, u.write));
  if (u.read) parts.push(fieldVarint(5, u.read));
  if (u.thinking) parts.push(fieldVarint(9, u.thinking));
  return Buffer.concat(parts);
}
function contextLevel9(context, withNegOneSibling) {
  const inner = fieldBytes(10, fieldVarint(1, context));
  if (!withNegOneSibling) return inner;
  // Real agy 1.6.1 encodes parent_idx = -1 as 10-byte int64 varint.
  return Buffer.concat([fieldVarint(2, 18446744073709551615n), inner]);
}
function generationData(u, context, withNegOneSibling) {
  const chat = [];
  if (u) chat.push(fieldBytes(4, usageMsg(u)));
  if (context !== undefined) {
    chat.push(fieldBytes(9, contextLevel9(context, Boolean(withNegOneSibling))));
  }
  return fieldBytes(1, Buffer.concat(chat));
}
function stepMetadata(u) {
  return fieldBytes(9, usageMsg(u));
}

function agyConversationsDir() {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (!home) return '';
  return join(home, '.gemini', 'antigravity-cli', 'conversations');
}
function withUsageDb(fn) {
  const dir = agyConversationsDir();
  if (!dir || !currentSessionId) return;
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, currentSessionId + '.db'));
  try {
    fn(db);
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}
function writeGenRows(rows) {
  withUsageDb((db) => {
    db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    const stmt = db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)');
    for (const row of rows) {
      const data = generationData(row.usage, row.context, Boolean(row.negSibling));
      stmt.run(row.idx, data);
    }
  });
}
function writeStepsFixture() {
  withUsageDb((db) => {
    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);');
    const stmt = db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)');
    stmt.run(0, 15, 3, stepMetadata({ input: 11, output: 2, write: 3, read: 4, thinking: 5 }));
    stmt.run(1, 15, 3, stepMetadata({ input: 20, output: 7, write: 0, read: 30, thinking: 8 }));
    stmt.run(2, 15, 1, stepMetadata({ input: 999, output: 999, write: 0, read: 0, thinking: 0 }));
    stmt.run(3, 7, 3, stepMetadata({ input: 888, output: 888, write: 0, read: 0, thinking: 0 }));
  });
}

// --- stdio MCP relay bridge (for client tool calls) -----------------------
let currentSessionId = '';
let sessionSeq = 0;
let promptSeq = 0;
let cancelled = false;
let mcpServers = [];
let relayChild = null;
let relayLineReader = null;
let relaySeq = 7000;
let relayPending = new Map();

function update(sessionUpdate, content) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: currentSessionId || 'fake-session',
      update: { sessionUpdate, content: { type: 'text', text: content } }
    }
  });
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

function spawnMcpRelay(server) {
  closeRelayChild();
  if (!server || typeof server.command !== 'string') return;
  const env = { ...process.env, ...envArrayToObject(server.env) };
  const child = spawn(server.command, Array.isArray(server.args) ? server.args : [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    windowsHide: true
  });
  relayChild = child;
  const rl = createInterface({ input: child.stdout });
  relayLineReader = rl;
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.method) return;
    if (msg.id !== undefined && msg.id !== null && relayPending.has(msg.id)) {
      const pending = relayPending.get(msg.id);
      relayPending.delete(msg.id);
      pending.resolve(msg);
    }
  });
  rl.on('close', () => {
    if (relayLineReader === rl) relayLineReader = null;
  });
  if (child.stdin) child.stdin.on('error', () => {});
  if (child.stderr) child.stderr.on('data', () => {});
  child.on('error', (err) => log('MCP_RELAY_ERROR ' + String(err && err.message ? err.message : err)));
  child.on('exit', (code, signal) => {
    if (relayChild === child) relayChild = null;
    log('MCP_RELAY_EXIT code=' + code + ' signal=' + signal);
    for (const [id, item] of [...relayPending.entries()]) {
      if (item.child === child) {
        relayPending.delete(id);
        item.resolve({ jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP relay exited' } });
      }
    }
  });
}

function relayPost(body) {
  return new Promise((resolve) => {
    const child = relayChild;
    if (!child || !child.stdin || child.stdin.destroyed) {
      resolve({ jsonrpc: '2.0', id: body && body.id, error: { code: -32000, message: 'no MCP relay' } });
      return;
    }
    const id = body && body.id !== undefined ? body.id : ++relaySeq;
    const timer = setTimeout(() => {
      if (relayPending.has(id)) {
        relayPending.delete(id);
        resolve({ jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP relay timeout' } });
      }
    }, 15000);
    timer.unref?.();
    relayPending.set(id, {
      child,
      resolve: (msg) => {
        clearTimeout(timer);
        resolve(msg);
      }
    });
    try {
      child.stdin.write(JSON.stringify({ ...body, id }) + '\n');
    } catch {
      clearTimeout(timer);
      relayPending.delete(id);
      resolve({ jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP relay write failed' } });
    }
  });
}

function relayNotify(method, params) {
  const child = relayChild;
  if (!child || !child.stdin || child.stdin.destroyed) return;
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params: params || {} }) + '\n');
  } catch { /* ignore */ }
}

async function setupMcpForSession() {
  const server = mcpServers[0];
  if (!server || typeof server.command !== 'string') return;
  spawnMcpRelay(server);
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
  const listRes = await relayPost({ jsonrpc: '2.0', id: 701, method: 'tools/list', params: {} });
  const tools = Array.isArray(listRes && listRes.result && listRes.result.tools) ? listRes.result.tools : [];
  log('MCP_TOOLS_LIST ' + JSON.stringify(tools.map((t) => (t && typeof t.name === 'string' ? t.name : ''))));
}

async function callMcpTool(name, args) {
  log('MCP_CALL ' + name + ' ' + JSON.stringify(args));
  const res = await relayPost({
    jsonrpc: '2.0',
    id: ++relaySeq,
    method: 'tools/call',
    params: { name, arguments: args }
  });
  const content = res && res.result && Array.isArray(res.result.content) ? res.result.content : [];
  const text = content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('');
  const out = { text, error: res && res.error ? String(res.error.message || '') : '' };
  log('MCP_RESULT ' + name + ' ' + JSON.stringify(out));
  return out;
}

// --- ACP JSON-RPC handlers ------------------------------------------------
async function respondTurn(id, promptText, seq) {
  if (promptText.includes('P1_USAGE_MULTI_T1')) {
    writeGenRows([
      {
        idx: 0,
        negSibling: true,
        usage: { input: 1000, output: 100, write: 0, read: 500, thinking: 40 },
        context: 1500
      },
      {
        idx: 1,
        usage: { input: 1200, output: 150, write: 0, read: 600, thinking: 60 },
        context: 1800
      }
    ]);
  } else if (promptText.includes('P1_USAGE_MULTI_T2')) {
    writeGenRows([
      {
        idx: 2,
        usage: { input: 200, output: 50, write: 0, read: 1600, thinking: 10 },
        context: 1850
      }
    ]);
  } else if (promptText.includes('P1_USAGE_TOOL_T1')) {
    writeGenRows([
      {
        idx: 0,
        usage: { input: 500, output: 40, write: 0, read: 100, thinking: 0 }
      }
    ]);
    const res = await callMcpTool('run_check', { step: 1 });
    log('P1_TOOL_RESULT ' + JSON.stringify(res));
    writeGenRows([
      {
        idx: 1,
        usage: { input: 150, output: 80, write: 0, read: 600, thinking: 0 }
      }
    ]);
    update('agent_message_chunk', 'TOOL_SEGMENT_DONE:' + (res && res.text ? res.text : ''));
    respond(id, { stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 1 } });
    return;
  } else if (promptText.includes('P1_USAGE_STEPS_T1')) {
    writeStepsFixture();
  } else if (promptText.includes('P1_CONTEXT_6000')) {
    writeGenRows([
      {
        idx: 0,
        usage: { input: 10, output: 1, write: 0, read: 0, thinking: 0 },
        context: 6000
      }
    ]);
  } else if (promptText.includes('P1_CONTEXT_120000')) {
    writeGenRows([
      {
        idx: 0,
        usage: { input: 10, output: 1, write: 0, read: 0, thinking: 0 },
        context: 120000
      }
    ]);
  }

  update('agent_message_chunk', 'reply-' + seq);
  respond(id, { stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 1 } });
}

async function handleRpc(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize': {
      const supportsResume = process.env.AGY_SESSION_RESUME === '1';
      respond(id, {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: true },
          ...(supportsResume ? { sessionCapabilities: { resume: true } } : {})
        },
        agentInfo: { name: 'fake-agy', version: '1.6.5' }
      });
      return;
    }
    case 'session/new': {
      mcpServers = Array.isArray(params && params.mcpServers) ? params.mcpServers : [];
      sessionSeq += 1;
      currentSessionId = process.env.AGY_FIXED_SESSION_ID || 'acp-sess-' + sessionSeq;
      cancelled = false;
      log('SESSION_NEW sessionId=' + currentSessionId + ' cwd=' + String(params && params.cwd) + ' mcpServers=' + mcpServers.length);
      await setupMcpForSession();
      respond(id, { sessionId: currentSessionId });
      return;
    }
    case 'session/resume': {
      const sid = params && typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
      mcpServers = Array.isArray(params && params.mcpServers) ? params.mcpServers : [];
      if (!sid) {
        rpcError(id, -32602, 'Missing sessionId');
        return;
      }
      currentSessionId = sid;
      cancelled = false;
      log('SESSION_RESUME sessionId=' + sid + ' cwd=' + String(params && params.cwd) + ' mcpServers=' + mcpServers.length);
      await setupMcpForSession();
      respond(id, { sessionId: sid });
      return;
    }
    case 'session/close': {
      cancelled = false;
      closeRelayChild();
      mcpServers = [];
      currentSessionId = '';
      respond(id, {});
      return;
    }
    case 'session/set_model': {
      respond(id, {});
      return;
    }
    case 'session/set_config_option': {
      respond(id, { configOptions: [] });
      return;
    }
    case 'session/cancel': {
      cancelled = true;
      log('SESSION_CANCEL sessionId=' + String(params && params.sessionId));
      return;
    }
    case 'session/prompt': {
      const promptBlocks = Array.isArray(params && params.prompt) ? params.prompt : [];
      const promptText = promptBlocks
        .map((p) => (p && typeof p.text === 'string' ? p.text : ''))
        .join('\n');
      promptSeq += 1;
      const seq = promptSeq;
      log('PROMPT seq=' + seq + ' text=' + JSON.stringify(promptText));
      respondTurn(id, promptText, seq).catch((err) => {
        log('RESPOND_TURN_ERROR seq=' + seq + ' ' + String(err && err.message ? err.message : err));
        rpcError(id, -32000, 'fake turn failed');
      });
      return;
    }
    default:
      if (id !== undefined && id !== null) rpcError(id, -32601, 'Method not found: ' + method);
      return;
  }
}

process.stdin.setEncoding('utf8');
let stdinBuffer = '';
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk;
  let idx = stdinBuffer.indexOf('\n');
  while (idx >= 0) {
    const line = stdinBuffer.slice(0, idx).replace(/\r$/, '');
    stdinBuffer = stdinBuffer.slice(idx + 1);
    if (line.trim().length > 0) {
      try {
        const msg = JSON.parse(line);
        if (msg && typeof msg === 'object') {
          if (msg.method) {
            log('RPC method=' + msg.method + ' id=' + (msg.id === undefined || msg.id === null ? '-' : msg.id));
            handleRpc(msg).catch((err) => {
              if (msg.id !== undefined && msg.id !== null) {
                rpcError(msg.id, -32000, String(err && err.message ? err.message : err));
              }
            });
          } else {
            log('UNMATCHED ' + line.slice(0, 200));
          }
        }
      } catch {
        log('UNPARSEABLE ' + line.slice(0, 200));
      }
    }
    idx = stdinBuffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  log('STDIN_END');
  closeRelayChild();
  process.exit(0);
});
process.on('SIGTERM', () => {
  closeRelayChild();
  process.exit(0);
});
`;

// ---------------------------------------------------------------------------
// Harness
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
function eqCheck(name, actual, expected) {
  check(name, deepEqual(actual, expected), JSON.stringify({ actual, expected }));
}
function deepEqual(a, b) {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}
function section(title) {
  console.log(`\n== ${title} ==`);
}

function makeRigSync(label) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-acp-p1-${label}-`));
  const home = join(dir, 'home');
  const dataRoot = join(dir, 'data');
  const agyDataDir = join(home, '.gemini', 'antigravity-cli');
  const fakeAgyPath = join(dir, 'fake-agy.mjs');
  const logPath = join(dir, 'agy.log');
  mkdirSync(agyDataDir, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(fakeAgyPath, FAKE_AGY_SCRIPT, 'utf8');
  writeFileSync(logPath, '', 'utf8');

  const savedEnv = new Map();
  function setEnv(name, value) {
    if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  setEnv('HOME', home);
  setEnv('AGY_LOG', logPath);
  setEnv('AGY_SESSION_RESUME', undefined);
  setEnv('AGY_FIXED_SESSION_ID', undefined);

  const pools = [];
  const adapters = [];

  return {
    dir,
    home,
    dataRoot,
    agyDataDir,
    fakeAgyPath,
    logPath,
    parkedPath: join(dataRoot, ACP_PARKED_SESSIONS_FILENAME),
    setEnv,
    makePool(opts = {}) {
      const pool = createAcpSessionPool({
        dataRoot,
        resolveBinary: async () => process.execPath,
        argsOverride: [fakeAgyPath],
        ...opts
      });
      pools.push(pool);
      return pool;
    },
    makeAdapter(extra = {}) {
      const inMemStore = {
        store: {},
        read: async (id) => inMemStore.store[id],
        modify: async (id, fn) => {
          inMemStore.store[id] = await fn(inMemStore.store[id]);
          return inMemStore.store[id];
        },
        delete: async (id) => {
          delete inMemStore.store[id];
        }
      };
      const adapter = createAntigravityAcpAdapter({
        dataRoot,
        credentialStore: inMemStore,
        agyPath: fakeAgyPath,
        autoInstall: false,
        spawn: (_cmd, args, spawnOpts) =>
          nodeSpawn(process.execPath, [fakeAgyPath, ...(Array.isArray(args) ? args : [])], spawnOpts),
        killTree: async () => {},
        ...extra
      });
      adapters.push(adapter);
      return adapter;
    },
    clearLog() {
      writeFileSync(logPath, '', 'utf8');
    },
    loadParked() {
      return loadParkedSessionsFromDisk(this.parkedPath);
    },
    async cleanup() {
      for (const adapter of adapters) {
        await adapter.dispose().catch(() => {});
      }
      for (const pool of pools) {
        await pool.disposeAll().catch(() => {});
      }
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function postChat(pool, dataRoot, opts) {
  const {
    sessionId,
    messages,
    tools,
    stream = false,
    extra,
    timeoutMs = 20000
  } = opts;
  const body = {
    model: 'antigravity-test',
    messages,
    stream,
    ...(tools ? { tools } : {}),
    ...(extra ?? {})
  };
  const req = {
    method: 'POST',
    path: '/chat/completions',
    headers: {
      'content-type': 'application/json',
      ...(sessionId ? { 'x-fatiao-session-id': sessionId } : {})
    },
    body: new TextEncoder().encode(JSON.stringify(body))
  };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('selfcheck call timeout')), timeoutMs);
  timer.unref?.();
  try {
    return await pool.handleChatCompletions({ dataRoot, signal: ac.signal }, req);
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonCompletion(res) {
  const raw = await res.text();
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  const message = json?.choices?.[0]?.message ?? {};
  return {
    status: res.status,
    raw,
    json,
    content: typeof message.content === 'string' ? message.content : '',
    usage: json?.usage ?? null,
    toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : []
  };
}

async function chat(pool, dataRoot, opts) {
  const res = await postChat(pool, dataRoot, opts);
  return readJsonCompletion(res);
}

async function readLog(logPath) {
  try {
    return await readFile(logPath, 'utf8');
  } catch {
    return '';
  }
}

function countMatches(text, re) {
  return (String(text ?? '').match(re) ?? []).length;
}

function parsePromptTexts(log) {
  const out = [];
  for (const line of String(log ?? '').split('\n')) {
    if (!line.startsWith('PROMPT ')) continue;
    const idx = line.indexOf(' text=');
    if (idx < 0) continue;
    try {
      out.push(JSON.parse(line.slice(idx + ' text='.length)));
    } catch {
      out.push('');
    }
  }
  return out;
}

function toolDef(name) {
  return {
    type: 'function',
    function: {
      name,
      description: `${name} test tool`,
      parameters: {
        type: 'object',
        properties: { step: { type: 'number' } }
      }
    }
  };
}

const SYSTEM_PLAIN = 'You are a helpful coding assistant.';

function systemWithClock({ billing, clock, instruction = SYSTEM_PLAIN }) {
  return (
    `x-anthropic-billing-header: plan=${billing}\n` +
    `Current Date: 2026-12-26 ${clock}\n` +
    instruction
  );
}

// ---------------------------------------------------------------------------
// Section 1 — #7 volatile system text & tolerant history prefix matching
// ---------------------------------------------------------------------------
async function testVolatileSystemAndTolerantPrefix() {
  section('Section 1: #7 volatile system text & tolerant history prefix');
  const rig = makeRigSync('volatile');
  try {
    const pool = rig.makePool();
    const sessionId = 'p1-volatile';

    const system1 = systemWithClock({ billing: 'max', clock: '10:00' });
    const u1 = { role: 'user', content: 'Fix the parser bug in module alpha.' };
    const assistantCall = {
      role: 'assistant',
      content: 'I will inspect the file.',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"a.ts"}' }
        }
      ]
    };
    const toolOutput = 'FILE: a.ts\n' + '0123456789'.repeat(40);
    const toolMsg = {
      role: 'tool',
      tool_call_id: 'call_1',
      name: 'read_file',
      content: toolOutput
    };
    const messages1 = [
      { role: 'system', content: system1 },
      u1,
      assistantCall,
      toolMsg
    ];
    const r1 = await chat(pool, rig.dataRoot, { sessionId, messages: messages1 });
    check('1 Turn 1 answered HTTP 200', r1.status === 200, r1.raw.slice(0, 400));
    check('1 Turn 1 reply present', r1.content.includes('reply-'), r1.content);

    const log1 = await readLog(rig.logPath);
    check('1 Turn 1 opened one ACP session (SESSION_NEW=1)', countMatches(log1, /^SESSION_NEW /gm) === 1);

    const system2 = systemWithClock({ billing: 'pro', clock: '10:05' });
    const u1WithReminder = {
      role: 'user',
      content: u1.content + '\n<system-reminder>Current time: 10:05</system-reminder>'
    };
    const collapsedTool = {
      ...toolMsg,
      content: toolOutput.slice(0, 80) + '... [300 chars omitted]'
    };
    const reply1 = { role: 'assistant', content: r1.content };
    const u2 = { role: 'user', content: 'Now add a regression test for the parser bug.' };
    const messages2 = [
      { role: 'system', content: system2 },
      u1WithReminder,
      assistantCall,
      collapsedTool,
      reply1,
      u2
    ];
    const r2 = await chat(pool, rig.dataRoot, { sessionId, messages: messages2 });
    check('1 Turn 2 answered HTTP 200', r2.status === 200, r2.raw.slice(0, 400));

    const log2 = await readLog(rig.logPath);
    check(
      '1 Turn 2 reused warm ACP session (SESSION_NEW=1)',
      countMatches(log2, /^SESSION_NEW /gm) === 1,
      log2.slice(0, 1200)
    );
    const prompts2 = parsePromptTexts(log2);
    check(
      '1 Turn 2 sent exactly one delta prompt',
      prompts2.length === 2,
      JSON.stringify(prompts2).slice(0, 1000)
    );
    const delta2 = prompts2[1] ?? '';
    check(
      '1 Turn 2 delta contains ONLY the new user message',
      delta2.includes(u2.content) &&
        !delta2.includes('Fix the parser bug') &&
        !delta2.includes('I will inspect') &&
        !delta2.includes('FILE: a.ts'),
      delta2.slice(0, 800)
    );

    const system3 = systemWithClock({
      billing: 'pro',
      clock: '10:05',
      instruction: 'You are a strict SQL reviewer.'
    });
    const reply2 = { role: 'assistant', content: r2.content };
    const u3 = { role: 'user', content: 'Check the migration SQL.' };
    const messages3 = [
      { role: 'system', content: system3 },
      u1WithReminder,
      assistantCall,
      collapsedTool,
      reply1,
      reply2,
      u3
    ];
    const r3 = await chat(pool, rig.dataRoot, { sessionId, messages: messages3 });
    check('1 Turn 3 answered HTTP 200', r3.status === 200, r3.raw.slice(0, 400));

    const log3 = await readLog(rig.logPath);
    check(
      '1 Turn 3 non-volatile system change forced cold reopen (SESSION_NEW=2)',
      countMatches(log3, /^SESSION_NEW /gm) === 2,
      String(countMatches(log3, /^SESSION_NEW /gm))
    );
  } finally {
    await rig.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Section 2 — #7 client compaction fold reuse & anti-loop/overfull/shrunk
// ---------------------------------------------------------------------------
async function testCompactionFoldReuseAndGuards() {
  section('Section 2: #7 compaction fold reuse + anti-loop/overfull/shrunk guards');

  // 2a — allowed first fold + immediate second-fold anti-loop
  {
    const rig = makeRigSync('fold-loop');
    try {
      const pool = rig.makePool();
      const sessionId = 'p1-fold-a';
      const sys = { role: 'system', content: SYSTEM_PLAIN };
      const u1 = { role: 'user', content: 'Turn one asks to inspect the parser.' };
      const r1 = await chat(pool, rig.dataRoot, { sessionId, messages: [sys, u1] });
      check('2a Turn 1 answered', r1.status === 200, r1.raw.slice(0, 300));
      const a1 = { role: 'assistant', content: r1.content };
      const u2 = { role: 'user', content: 'Turn two asks to fix the parser.' };
      const r2 = await chat(pool, rig.dataRoot, { sessionId, messages: [sys, u1, a1, u2] });
      check('2a Turn 2 answered', r2.status === 200, r2.raw.slice(0, 300));
      const a2 = { role: 'assistant', content: r2.content };
      const u3 = { role: 'user', content: 'Turn three asks to add tests.' };
      const r3 = await chat(pool, rig.dataRoot, {
        sessionId,
        messages: [sys, u1, a1, u2, a2, u3]
      });
      check('2a Turn 3 answered', r3.status === 200, r3.raw.slice(0, 300));
      const a3 = { role: 'assistant', content: r3.content };

      const log3 = await readLog(rig.logPath);
      check(
        '2a 3-turn warm session used one ACP session (SESSION_NEW=1)',
        countMatches(log3, /^SESSION_NEW /gm) === 1,
        String(countMatches(log3, /^SESSION_NEW /gm))
      );

      // Turn 4: fresh compaction summary + retained tail (u3, a3) + new user.
      const summary1 = {
        role: 'user',
        content: '[CONTEXT COMPACTION] Summary of earlier conversation: parsed and fixed code.'
      };
      const u4 = { role: 'user', content: 'NEW_USER_AFTER_COMPACTION_4' };
      const messages4 = [sys, summary1, u3, a3, u4];
      const r4 = await chat(pool, rig.dataRoot, { sessionId, messages: messages4 });
      check('2a Turn 4 compacted fold answered', r4.status === 200, r4.raw.slice(0, 300));
      const log4 = await readLog(rig.logPath);
      check(
        '2a Turn 4 allowed fold reused warm session (SESSION_NEW=1)',
        countMatches(log4, /^SESSION_NEW /gm) === 1,
        String(countMatches(log4, /^SESSION_NEW /gm))
      );
      const prompts4 = parsePromptTexts(log4);
      check(
        '2a Turn 4 sent only newUser4 delta',
        prompts4.length === 4 &&
          prompts4[3].includes(u4.content) &&
          !prompts4[3].includes('Turn one') &&
          !prompts4[3].includes('Turn three'),
        JSON.stringify(prompts4).slice(0, 1200)
      );

      // Turn 5: second compaction on the very next turn must be rejected (loop guard).
      const a4 = { role: 'assistant', content: r4.content };
      const summary2 = {
        role: 'user',
        content: '[CONTEXT COMPACTION] Summary again: still working on tests.'
      };
      const u5 = { role: 'user', content: 'NEW_USER_AFTER_COMPACTION_5' };
      const messages5 = [sys, summary2, u4, a4, u5];
      const r5 = await chat(pool, rig.dataRoot, { sessionId, messages: messages5 });
      check('2a Turn 5 answered', r5.status === 200, r5.raw.slice(0, 300));
      const log5 = await readLog(rig.logPath);
      check(
        '2a consecutive compaction forced cold reopen (SESSION_NEW=2, fold_looping)',
        countMatches(log5, /^SESSION_NEW /gm) === 2,
        String(countMatches(log5, /^SESSION_NEW /gm))
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 2b — overfull guard
  {
    const rig = makeRigSync('fold-overfull');
    try {
      const pool = rig.makePool({ modelWindowTokens: 10_000 });
      const sessionId = 'p1-fold-b';
      const sys = { role: 'system', content: SYSTEM_PLAIN };
      const u1 = { role: 'user', content: 'P1_CONTEXT_6000 first turn' };
      const r1 = await chat(pool, rig.dataRoot, { sessionId, messages: [sys, u1] });
      check('2b Turn 1 answered', r1.status === 200, r1.raw.slice(0, 300));
      const entry1 = pool.sessions.get(sessionId);
      check(
        '2b Turn 1 lastContextTokens reflects SQLite context 6000',
        entry1?.lastContextTokens === 6000,
        String(entry1?.lastContextTokens)
      );
      const summary = {
        role: 'user',
        content: '[CONTEXT COMPACTION] Summary overfull session.'
      };
      const u2 = { role: 'user', content: 'OVERFULL_SECOND_TURN' };
      const r2 = await chat(pool, rig.dataRoot, { sessionId, messages: [sys, summary, u1, u2] });
      check('2b Turn 2 answered', r2.status === 200, r2.raw.slice(0, 300));
      const log2 = await readLog(rig.logPath);
      check(
        '2b overfull compaction forced cold reopen (SESSION_NEW=2, fold_overfull)',
        countMatches(log2, /^SESSION_NEW /gm) === 2,
        String(countMatches(log2, /^SESSION_NEW /gm))
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 2c — shrunk guard
  {
    const rig = makeRigSync('fold-shrunk');
    try {
      const pool = rig.makePool();
      const sessionId = 'p1-fold-c';
      const sys = { role: 'system', content: SYSTEM_PLAIN };
      const u1 = { role: 'user', content: 'P1_CONTEXT_120000 first turn' };
      const r1 = await chat(pool, rig.dataRoot, { sessionId, messages: [sys, u1] });
      check('2c Turn 1 answered', r1.status === 200, r1.raw.slice(0, 300));
      const entry1 = pool.sessions.get(sessionId);
      check(
        '2c Turn 1 lastContextTokens reflects SQLite context 120000',
        entry1?.lastContextTokens === 120000,
        String(entry1?.lastContextTokens)
      );
      const summary = {
        role: 'user',
        content: '[CONTEXT COMPACTION] Summary shrunk session.'
      };
      const u2 = { role: 'user', content: 'TINY_AFTER_SHRUNK_FOLD' };
      const r2 = await chat(pool, rig.dataRoot, { sessionId, messages: [sys, summary, u1, u2] });
      check('2c Turn 2 answered', r2.status === 200, r2.raw.slice(0, 300));
      const log2 = await readLog(rig.logPath);
      check(
        '2c shrunk compaction forced cold reopen (SESSION_NEW=2, fold_shrunk)',
        countMatches(log2, /^SESSION_NEW /gm) === 2,
        String(countMatches(log2, /^SESSION_NEW /gm))
      );
    } finally {
      await rig.cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// Section 3 — #8 disk-persisted parked sessions across restart & adapter lifecycle
// ---------------------------------------------------------------------------
async function testParkedSessionRestartAndAdapterLifecycle() {
  section('Section 3: #8 disk-persisted parked sessions + adapter dispose/logout');

  // 3a — pool restart resume
  {
    const rig = makeRigSync('parked-pool');
    try {
      rig.setEnv('AGY_SESSION_RESUME', '1');
      const poolA = rig.makePool();
      const sessionId = 'p1-resume-a';
      const system1 = systemWithClock({ billing: 'max', clock: '10:00' });
      const u1 = { role: 'user', content: 'RESUME_POOL_TURN_ONE' };
      const messages1 = [
        { role: 'system', content: system1 },
        u1
      ];
      const r1 = await chat(poolA, rig.dataRoot, { sessionId, messages: messages1 });
      check('3a Pool A Turn 1 answered', r1.status === 200, r1.raw.slice(0, 300));

      const entryA = poolA.sessions.get(sessionId);
      const cwdA = entryA?.cwd ?? '';
      const sidA = entryA?.acpSessionId ?? '';
      check(
        '3a Pool A entry has sessionId + cwd on disk',
        Boolean(cwdA) && Boolean(sidA) && existsSync(cwdA),
        JSON.stringify({ cwdA, sidA })
      );
      check(
        '3a parked sessions file exists right after Turn 1 (crash checkpoint)',
        existsSync(rig.parkedPath)
      );
      check(
        '3a parked file holds the completed session entry',
        rig.loadParked().has(sessionId),
        JSON.stringify([...rig.loadParked().keys()])
      );

      await poolA.disposeAll({ parkForResume: true });
      check(
        '3a disposeAll({ parkForResume: true }) retained cwd on disk',
        existsSync(cwdA)
      );
      check(
        '3a disposeAll({ parkForResume: true }) retained parked-entry on disk',
        rig.loadParked().has(sessionId),
        JSON.stringify([...rig.loadParked().keys()])
      );

      rig.clearLog();
      const poolB = rig.makePool();
      const system2 = systemWithClock({ billing: 'max', clock: '10:05' });
      const a1 = { role: 'assistant', content: r1.content };
      const u2 = { role: 'user', content: 'RESUME_POOL_TURN_TWO' };
      const messages2 = [
        { role: 'system', content: system2 },
        u1,
        a1,
        u2
      ];
      const r2 = await chat(poolB, rig.dataRoot, { sessionId, messages: messages2 });
      check('3a Pool B Turn 2 answered', r2.status === 200, r2.raw.slice(0, 300));

      const logB = await readLog(rig.logPath);
      check(
        '3a Pool B resumed via session/resume without session/new (SESSION_RESUME=1, SESSION_NEW=0)',
        countMatches(logB, /^SESSION_RESUME /gm) === 1 &&
          countMatches(logB, /^SESSION_NEW /gm) === 0,
        logB.slice(0, 1200)
      );
      const resumeLine = logB.split('\n').find((l) => l.startsWith('SESSION_RESUME ')) || '';
      check(
        '3a resume reused original sessionId and cwd',
        resumeLine.includes(`sessionId=${sidA}`) && resumeLine.includes(`cwd=${cwdA}`),
        resumeLine
      );
      const entryB = poolB.sessions.get(sessionId);
      check(
        '3a Pool B entry has original acpSessionId and cwd',
        entryB?.acpSessionId === sidA && entryB?.cwd === cwdA,
        JSON.stringify({ sid: entryB?.acpSessionId, cwd: entryB?.cwd })
      );
      const promptsB = parsePromptTexts(logB);
      check(
        '3a Pool B turn sent only Turn 2 new user message',
        promptsB.length === 1 &&
          promptsB[0].includes(u2.content) &&
          !promptsB[0].includes(u1.content),
        JSON.stringify(promptsB).slice(0, 800)
      );

      await poolB.disposeAll();
      check('3a default disposeAll deleted cwd on disk', !existsSync(cwdA));
      check(
        '3a default disposeAll removed parked entry from disk',
        !rig.loadParked().has(sessionId)
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 3b — adapter dispose preserves vs logout purges
  {
    const rig = makeRigSync('parked-adapter');
    try {
      rig.setEnv('AGY_SESSION_RESUME', '1');
      const system1 = systemWithClock({ billing: 'max', clock: '10:00' });
      const sessionId = 'p1-adapter-a';
      const u1 = { role: 'user', content: 'ADAPTER_DISPOSE_TURN_ONE' };
      const adapter1 = rig.makeAdapter();

      const req1 = {
        method: 'POST',
        path: '/chat/completions',
        headers: {
          'content-type': 'application/json',
          'x-fatiao-session-id': sessionId
        },
        body: new TextEncoder().encode(
          JSON.stringify({
            model: 'antigravity-test',
            stream: false,
            messages: [
              { role: 'system', content: system1 },
              u1
            ]
          })
        )
      };
      const res1 = await adapter1.forwardRequest(
        { dataRoot: rig.dataRoot, signal: new AbortController().signal },
        req1
      );
      const comp1 = await readJsonCompletion(res1);
      check('3b adapter Turn 1 answered HTTP 200', comp1.status === 200, comp1.raw.slice(0, 300));
      check(
        '3b parked sessions file exists right after Turn 1',
        existsSync(rig.parkedPath) && rig.loadParked().has(sessionId)
      );

      await adapter1.dispose();
      const parkedAfterDispose = rig.loadParked().get(sessionId);
      check(
        '3b adapter.dispose() parked entry survives (parkForResume)',
        Boolean(parkedAfterDispose),
        JSON.stringify([...rig.loadParked().keys()])
      );
      check(
        '3b adapter.dispose() retained parked cwd directory',
        Boolean(parkedAfterDispose) && existsSync(parkedAfterDispose.cwd)
      );

      rig.clearLog();
      const system2 = systemWithClock({ billing: 'max', clock: '10:05' });
      const a1 = { role: 'assistant', content: comp1.content };
      const u2 = { role: 'user', content: 'ADAPTER_RESUME_TURN_TWO' };
      const adapter2 = rig.makeAdapter();
      const req2 = {
        method: 'POST',
        path: '/chat/completions',
        headers: {
          'content-type': 'application/json',
          'x-fatiao-session-id': sessionId
        },
        body: new TextEncoder().encode(
          JSON.stringify({
            model: 'antigravity-test',
            stream: false,
            messages: [
              { role: 'system', content: system2 },
              u1,
              a1,
              u2
            ]
          })
        )
      };
      const res2 = await adapter2.forwardRequest(
        { dataRoot: rig.dataRoot, signal: new AbortController().signal },
        req2
      );
      const comp2 = await readJsonCompletion(res2);
      check('3b adapter2 resumed Turn 2 answered HTTP 200', comp2.status === 200, comp2.raw.slice(0, 300));
      const log2 = await readLog(rig.logPath);
      check(
        '3b adapter2 resumed via session/resume (SESSION_RESUME=1, SESSION_NEW=0)',
        countMatches(log2, /^SESSION_RESUME /gm) === 1 &&
          countMatches(log2, /^SESSION_NEW /gm) === 0,
        log2.slice(0, 1200)
      );

      const cwdBeforeLogout = parkedAfterDispose?.cwd ?? '';
      await adapter2.logout({ dataRoot: rig.dataRoot });
      check(
        '3b adapter.logout() purged parked entry from disk',
        !rig.loadParked().has(sessionId),
        JSON.stringify([...rig.loadParked().keys()])
      );
      check(
        '3b adapter.logout() deleted parked cwd directory',
        Boolean(cwdBeforeLogout) && !existsSync(cwdBeforeLogout)
      );
    } finally {
      await rig.cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// Section 4 — #10 per-step SQLite usage
// ---------------------------------------------------------------------------
async function testPerStepSqliteUsage() {
  section('Section 4: #10 per-step SQLite usage (64-bit varint, cursor, steps fallback)');

  // 4a — multi-step gen_metadata turn + incremental Turn 2 + context guard
  {
    const rig = makeRigSync('usage-multi');
    try {
      const pool = rig.makePool();
      const sessionId = 'p1-usage-multi';
      const sys = { role: 'system', content: SYSTEM_PLAIN };
      const u1 = { role: 'user', content: 'P1_USAGE_MULTI_T1 start multi-step turn' };
      const r1 = await chat(pool, rig.dataRoot, { sessionId, messages: [sys, u1] });
      check('4a Turn 1 answered HTTP 200', r1.status === 200, r1.raw.slice(0, 400));
      eqCheck('4a Turn 1 summed SQLite usage overrides RPC usage', r1.usage, {
        prompt_tokens: 3300,
        completion_tokens: 250,
        total_tokens: 3550,
        prompt_tokens_details: { cached_tokens: 1100 }
      });
      const entry1 = pool.sessions.get(sessionId);
      check(
        '4a Turn 1 lastContextTokens is last-step 1800 (not clobbered to 3300)',
        entry1?.lastContextTokens === 1800,
        String(entry1?.lastContextTokens)
      );
      check(
        '4a Turn 1 gen_metadata cursor preserves idx + generationIdx (idx=1, generationIdx=1)',
        entry1?.usageCursor?.source === 'gen_metadata' &&
          entry1?.usageCursor?.idx === 1 &&
          entry1?.usageCursor?.generationIdx === 1,
        JSON.stringify(entry1?.usageCursor)
      );

      const a1 = { role: 'assistant', content: r1.content };
      const u2 = { role: 'user', content: 'P1_USAGE_MULTI_T2 continue incremental usage' };
      const r2 = await chat(pool, rig.dataRoot, { sessionId, messages: [sys, u1, a1, u2] });
      check('4a Turn 2 answered HTTP 200', r2.status === 200, r2.raw.slice(0, 400));
      eqCheck('4a Turn 2 returns only idx=2 delta usage (no double-count)', r2.usage, {
        prompt_tokens: 1800,
        completion_tokens: 50,
        total_tokens: 1850,
        prompt_tokens_details: { cached_tokens: 1600 }
      });
      const entry2 = pool.sessions.get(sessionId);
      check(
        '4a Turn 2 lastContextTokens updated to 1850',
        entry2?.lastContextTokens === 1850,
        String(entry2?.lastContextTokens)
      );
      const log = await readLog(rig.logPath);
      check(
        '4a warm session reused across both turns (SESSION_NEW=1)',
        countMatches(log, /^SESSION_NEW /gm) === 1,
        String(countMatches(log, /^SESSION_NEW /gm))
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 4b — multi-segment suspended client tool turn
  {
    const rig = makeRigSync('usage-tool');
    try {
      const pool = rig.makePool();
      const sessionId = 'p1-usage-tool';
      const tools = [toolDef('run_check')];
      const u1 = { role: 'user', content: 'P1_USAGE_TOOL_T1 call check tool' };
      const messages = [u1];
      const seg1 = await chat(pool, rig.dataRoot, {
        sessionId,
        messages,
        tools,
        stream: false
      });
      check('4b Segment 1 answered HTTP 200', seg1.status === 200, seg1.raw.slice(0, 500));
      check(
        '4b Segment 1 emitted one run_check tool_call',
        seg1.toolCalls.length === 1 && seg1.toolCalls[0]?.function?.name === 'run_check',
        JSON.stringify(seg1.toolCalls)
      );
      eqCheck('4b Segment 1 usage is idx=0 delta', seg1.usage, {
        prompt_tokens: 600,
        completion_tokens: 40,
        total_tokens: 640,
        prompt_tokens_details: { cached_tokens: 100 }
      });

      const tc = seg1.toolCalls[0];
      const continuation = [
        ...messages,
        {
          role: 'assistant',
          content: seg1.content,
          tool_calls: [
            {
              id: tc.id,
              type: 'function',
              function: { name: 'run_check', arguments: tc.function.arguments }
            }
          ]
        },
        {
          role: 'tool',
          tool_call_id: tc.id,
          name: 'run_check',
          content: 'CLIENT_TOOL_RESULT_OK'
        }
      ];
      const seg2 = await chat(pool, rig.dataRoot, {
        sessionId,
        messages: continuation,
        tools,
        stream: false
      });
      check('4b Segment 2 answered HTTP 200', seg2.status === 200, seg2.raw.slice(0, 500));
      eqCheck('4b Segment 2 usage is ONLY idx=1 delta', seg2.usage, {
        prompt_tokens: 750,
        completion_tokens: 80,
        total_tokens: 830,
        prompt_tokens_details: { cached_tokens: 600 }
      });
      check(
        '4b Segment 2 reply includes delivered client tool result',
        seg2.content.includes('CLIENT_TOOL_RESULT_OK'),
        seg2.content
      );
      const log = await readLog(rig.logPath);
      check(
        '4b multi-segment tool turn stayed on one ACP session (SESSION_NEW=1)',
        countMatches(log, /^SESSION_NEW /gm) === 1,
        String(countMatches(log, /^SESSION_NEW /gm))
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 4c — steps table fallback when gen_metadata is absent
  {
    const rig = makeRigSync('usage-steps');
    try {
      const pool = rig.makePool();
      const sessionId = 'p1-usage-steps';
      const u1 = { role: 'user', content: 'P1_USAGE_STEPS_T1 use steps fallback' };
      const r1 = await chat(pool, rig.dataRoot, { sessionId, messages: [u1] });
      check('4c steps fallback turn answered HTTP 200', r1.status === 200, r1.raw.slice(0, 400));
      eqCheck('4c steps fallback sums exact completed step usage', r1.usage, {
        prompt_tokens: 68,
        completion_tokens: 9,
        total_tokens: 77,
        prompt_tokens_details: {
          cached_tokens: 34,
          cache_write_tokens: 3
        }
      });
      const entry = pool.sessions.get(sessionId);
      check(
        '4c steps cursor advances to latest completed step idx=1',
        entry?.usageCursor?.source === 'steps' && entry?.usageCursor?.idx === 1,
        JSON.stringify(entry?.usageCursor)
      );
    } finally {
      await rig.cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// Run all sections
// ---------------------------------------------------------------------------
try {
  await testVolatileSystemAndTolerantPrefix();
  await testCompactionFoldReuseAndGuards();
  await testParkedSessionRestartAndAdapterLifecycle();
  await testPerStepSqliteUsage();
} catch (err) {
  failed += 1;
  console.error('UNEXPECTED FAILURE:', err);
}

const passed = checks - failed;
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exitCode = 1;
}
