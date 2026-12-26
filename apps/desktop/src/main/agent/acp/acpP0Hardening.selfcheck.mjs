#!/usr/bin/env node
/**
 * acpP0Hardening.selfcheck — dedicated end-to-end gate for the six PR B P0
 * ACP hardening capabilities (#2 quiet summaries, #3 spilled-output intercept +
 * own-session permission, #4 deferred long-running tool calls A/B/C/cap,
 * #5 30 MiB media budgeting + adaptive retries + undecodable cache,
 * #6 plan-quota banner + retry-noise stripping, #11 prompt normalization +
 * digest stability).
 *
 * Run: node --import ./node_modules/tsx/dist/loader.mjs apps/desktop/src/main/agent/acp/acpP0Hardening.selfcheck.mjs
 *
 * Pure Node harness. Spawns a real temp `fake-agy` Node script speaking ACP
 * JSON-RPC 2.0 on stdio and stdio MCP relay calls, with zero hardcoded
 * absolute paths (all fixtures/modules are resolved relative to this file).
 */
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises';
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';

import { createAcpSessionPool } from './acpSessionPool.ts';
import { createAntigravityAcpAdapter } from '../oauth/providers/antigravityAcp.ts';
import {
  ACP_MADE_SESSIONS_FILE,
  recordMadeAcpSession
} from './acpHistoryGc.ts';
import { ACP_SUMMARIES_FILENAME } from './acpQuietSummaries.ts';
import { ACP_SELF_POLL_GAVE_UP_NOTE } from './acpToolDefer.ts';
import { ACP_EARLIER_IMAGE_OMITTED_NOTE } from './acpPromptContent.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Minimal fake `agy` script. CLI modes: --version, models. ACP stdio mode:
// initialize/session/new/session/close/session/cancel/session/prompt plus
// stdio MCP relay (server.command / server.args / server.env). Behaviour is
// driven by markers in the prompt text.
// ---------------------------------------------------------------------------
const FAKE_AGY_SCRIPT = String.raw`
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

const logPath = process.env.AGY_LOG || '';
function log(line) {
  if (!logPath) return;
  try { appendFileSync(logPath, line + '\n'); } catch { /* ignore */ }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function markerAttempt(tag) {
  const file = process.env.AGY_ATTEMPT_FILE || '';
  if (!file) return 1;
  let text = '';
  try { text = existsSync(file) ? readFileSync(file, 'utf8') : ''; } catch { text = ''; }
  let count = 1;
  for (const line of text.split('\n')) {
    if (line === tag) count += 1;
  }
  try { appendFileSync(file, tag + '\n'); } catch { /* ignore */ }
  return count;
}
function encVarint(value) {
  let v = BigInt(value);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}
function fVarint(field, value) {
  return Buffer.concat([encVarint((field << 3) | 0), encVarint(value)]);
}
function fBytes(field, bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return Buffer.concat([encVarint((field << 3) | 2), encVarint(buf.length), buf]);
}
function usageMessage(u) {
  const parts = [];
  if (u.input) parts.push(fVarint(2, u.input));
  if (u.output) parts.push(fVarint(3, u.output));
  if (u.write) parts.push(fVarint(4, u.write));
  if (u.read) parts.push(fVarint(5, u.read));
  if (u.thinking) parts.push(fVarint(9, u.thinking));
  return Buffer.concat(parts);
}
function generationMessageForUsage(u, context) {
  const chatParts = [];
  if (u) chatParts.push(fBytes(4, usageMessage(u)));
  if (context !== undefined) {
    chatParts.push(fBytes(9, fBytes(10, fVarint(1, context))));
  }
  return fBytes(1, Buffer.concat(chatParts));
}
function sessionDbPath() {
  const home = process.env.HOME || '';
  if (!home || !currentSessionId) return '';
  return join(home, '.gemini', 'antigravity-cli', 'conversations', currentSessionId + '.db');
}
function ensureUsageDb() {
  const dbPath = sessionDbPath();
  if (!dbPath) return '';
  const home = process.env.HOME || '';
  mkdirSync(join(home, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);' +
      'CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);'
  );
  db.close();
  return dbPath;
}
function insertBilledRow(dbPath, idx, usage, context) {
  if (!dbPath) return;
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    idx,
    generationMessageForUsage(usage, context)
  );
  db.close();
}

const cliArgs = process.argv.slice(2);
if (cliArgs.includes('--version')) {
  process.stdout.write('agy 1.6.5\n');
  process.exit(0);
}
if (cliArgs.includes('models')) {
  const home = process.env.HOME || '';
  const summariesPath = home ? join(home, '.gemini', 'antigravity-cli', 'jetbox_summaries_proto.pb') : '';
  let b64 = '';
  try {
    if (summariesPath && existsSync(summariesPath)) {
      b64 = readFileSync(summariesPath).toString('base64');
    }
  } catch { /* ignore */ }
  log('MODELS_RUN summaries_b64=' + b64);
  process.stdout.write('gemini-4-pro  Gemini 4 Pro\n');
  process.exit(0);
}

let mcpServers = [];
let relayChild = null;
let relayLineReader = null;
let relaySeq = 7000;
let relayPending = new Map();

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
  const env = { ...process.env };
  if (Array.isArray(server.env)) {
    for (const item of server.env) {
      if (item && typeof item === 'object' && typeof item.name === 'string') {
        env[item.name] = typeof item.value === 'string' ? item.value : String(item.value ?? '');
      }
    }
  }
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
    if (msg.method) {
      log('MCP_RELAY_NOTIFY ' + String(msg.method));
      return;
    }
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
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      const t = String(chunk || '').trim();
      if (t) log('MCP_RELAY_STDERR ' + t.slice(0, 300));
    });
  }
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
  return child;
}

function relayPost(body) {
  return new Promise((resolve) => {
    const child = relayChild;
    if (!child || !child.stdin || child.stdin.destroyed) {
      resolve({ jsonrpc: '2.0', id: body && body.id, error: { code: -32000, message: 'no MCP relay' } });
      return;
    }
    const id = body && body.id !== undefined ? body.id : ++relaySeq;
    const payload = JSON.stringify({ ...body, id });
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
      child.stdin.write(payload + '\n');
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
  if (!server || typeof server.command !== 'string') {
    closeRelayChild();
    return;
  }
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

let mcpSeq = 100;
function toolTextFromResponse(res) {
  const content = res && res.result && Array.isArray(res.result.content) ? res.result.content : [];
  const text = content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('');
  const isError = Boolean(res && res.result && res.result.isError);
  const error = res && res.error ? String(res.error.message || '') : '';
  return { text, isError, error };
}

async function callMcpTool(name, args) {
  log('MCP_CALL ' + name + ' ' + JSON.stringify(args));
  const res = await relayPost({
    jsonrpc: '2.0',
    id: ++mcpSeq,
    method: 'tools/call',
    params: { name, arguments: args }
  });
  const out = toolTextFromResponse(res);
  log('MCP_RESULT ' + name + ' ' + JSON.stringify(out));
  return out;
}

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function respond(id, result) { send({ jsonrpc: '2.0', id, result }); }
function rpcError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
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

let currentSessionId = '';
let sessionSeq = 0;
let promptSeq = 0;
let cancelled = false;
let mediaLimitRejected = false;
let undecodableRejected = false;

const pendingPermissions = new Map();
const permissionWaiters = new Map();
let permissionSeq = 900000;

function requestPermission(id, toolCall) {
  send({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      toolCall,
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' }
      ]
    }
  });
}

function askPermission(marker, toolCall) {
  return new Promise((resolve) => {
    const id = ++permissionSeq;
    pendingPermissions.set(id, marker);
    permissionWaiters.set(marker, resolve);
    requestPermission(id, toolCall);
  });
}

function imageStats(prompt) {
  const blocks = Array.isArray(prompt) ? prompt : [];
  let count = 0;
  let bytes = 0;
  for (const block of blocks) {
    if (block && block.type === 'image' && typeof block.data === 'string') {
      count += 1;
      let b = Math.floor((block.data.length * 3) / 4);
      if (block.data.endsWith('==')) b -= 2;
      else if (block.data.endsWith('=')) b -= 1;
      bytes += Math.max(0, b);
    }
  }
  return { count, bytes };
}

function redactBlocks(prompt) {
  const blocks = Array.isArray(prompt) ? prompt : [];
  return blocks.map((block) => {
    if (block && typeof block === 'object' && block.type === 'image' && typeof block.data === 'string') {
      const stats = imageStats([block]);
      return { type: 'image', mimeType: block.mimeType, dataLength: block.data.length, bytes: stats.bytes };
    }
    return block;
  });
}

function parsePromptBlocksLog(prompt) {
  return Array.isArray(prompt) ? prompt : [];
}

function handleLine(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.id !== undefined && msg.id !== null && !msg.method && pendingPermissions.has(msg.id)) {
    const marker = pendingPermissions.get(msg.id);
    pendingPermissions.delete(msg.id);
    const outcome = msg.result && msg.result.outcome ? msg.result.outcome : {};
    log('PERMISSION_RESULT marker=' + marker + ' outcome=' + JSON.stringify(outcome));
    permissionWaiters.get(marker)?.(outcome);
    return;
  }
  if (msg.method) {
    log('RPC method=' + msg.method + ' id=' + (msg.id === undefined || msg.id === null ? '-' : msg.id));
    handleRpc(msg);
    return;
  }
  log('UNMATCHED ' + JSON.stringify(msg));
}

function handleRpc(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize': {
      respond(id, {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: true }
        },
        agentInfo: { name: 'fake-agy', version: '1.6.5' }
      });
      return;
    }
    case 'session/new': {
      mcpServers = Array.isArray(params && params.mcpServers) ? params.mcpServers : [];
      sessionSeq += 1;
      currentSessionId = process.env.AGY_FIXED_SESSION_ID || ('acp-sess-' + sessionSeq);
      cancelled = false;
      log('SESSION_NEW sessionId=' + currentSessionId + ' mcpServers=' + mcpServers.length);
      (async () => {
        await setupMcpForSession();
        respond(id, { sessionId: currentSessionId });
      })().catch((err) => {
        log('SESSION_NEW_ERROR ' + String(err && err.message ? err.message : err));
        respond(id, { sessionId: currentSessionId });
      });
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
      log('PROMPT seq=' + seq + ' sessionId=' + String(params && params.sessionId) + ' text=' + JSON.stringify(promptText));
      log('PROMPT_BLOCKS seq=' + seq + ' blocks=' + JSON.stringify(redactBlocks(promptBlocks)));
      respondTurn(id, promptText, promptBlocks, seq).catch((err) => {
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

async function streamChunks(text, sizePattern) {
  let index = 0;
  let patternIndex = 0;
  while (index < text.length) {
    const size = Array.isArray(sizePattern)
      ? sizePattern[patternIndex % sizePattern.length]
      : sizePattern;
    patternIndex += 1;
    update('agent_message_chunk', text.slice(index, index + size));
    index += size;
    await sleep(1);
  }
}

async function respondTurn(id, promptText, promptBlocks, seq) {
  if (promptText.includes('Late tool result(s) arrived from the client:')) {
    update('agent_message_chunk', 'LATE_PROMPT_ECHO:' + promptText);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('AUTH_RETRY_ONCE_MARK')) {
    const attempt = markerAttempt('auth_retry_once');
    log('AUTH_RETRY_ONCE attempt=' + attempt);
    if (attempt === 1) {
      rpcError(id, -32000, 'UNAUTHENTICATED: authentication expired (401)');
      return;
    }
    update('agent_message_chunk', 'AUTH_RETRY_RECOVERED');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('AUTH401_ALWAYS_MARK')) {
    const attempt = markerAttempt('auth_always');
    log('AUTH401_ALWAYS attempt=' + attempt);
    rpcError(id, -32000, '401 Unauthorized: unauthenticated');
    return;
  }

  if (promptText.includes('BANNER_403_MARK')) {
    const attempt = markerAttempt('banner_403');
    log('BANNER_403 attempt=' + attempt);
    const warning =
      '⚠ Verification Required\n' +
      'Submit Appeal: https://accounts.google.com/appeal\n' +
      'Error ID: err-403';
    await streamChunks(warning, 4);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('BANNER_429_SCOPE_MARK')) {
    const warning =
      '⚠ Individual quota reached\n' +
      'Resets in 2h 30m\n' +
      'Add AI credits: https://example.com/credits\n' +
      'Error ID: err-429';
    await streamChunks(warning, 6);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('RENEWAL_STALL_ALWAYS_MARK')) {
    const attempt = markerAttempt('renewal_always');
    log('RENEWAL_STALL_ALWAYS attempt=' + attempt);
    rpcError(id, -32000, 'failed to refresh oauth token: Bad Gateway (502)');
    return;
  }

  if (promptText.includes('RENEWAL_BANNER_STALL_MARK')) {
    const attempt = markerAttempt('renewal_banner');
    log('RENEWAL_BANNER_STALL attempt=' + attempt);
    try {
      process.stderr.write(
        'failed to refresh oauth token: dial tcp 10.0.0.9:443: connect: connection refused\n'
      );
    } catch { /* ignore */ }
    await sleep(60);
    const warning = '⚠ Authentication expired\nError ID: auth-renewal-stalled';
    await streamChunks(warning, 4);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('DB_SEED_ROW_MARK')) {
    const p = ensureUsageDb();
    insertBilledRow(p, 0, { input: 11, output: 7, write: 0, read: 3, thinking: 0 }, 222);
    update('agent_message_chunk', 'DB_SEED_OK');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('DB_DELAY_FRESH_MARK')) {
    const p = ensureUsageDb();
    setTimeout(() => {
      try {
        insertBilledRow(p, 0, { input: 11, output: 7, write: 0, read: 3, thinking: 0 }, 333);
      } catch (err) {
        log('DB_DELAY_ERR ' + String(err && err.message ? err.message : err));
      }
    }, 120);
    update('agent_message_chunk', 'DB_DELAY_OK');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('DB_SAMEGEN_EMPTY_MARK')) {
    ensureUsageDb();
    update('agent_message_chunk', 'DB_SAMEGEN_OK');
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('CASE_A_MARK')) {
    const first = await callMcpTool('run_build', { target: 'web', mode: 'prod' });
    log('CASE_A_FIRST ' + JSON.stringify(first));
    const second = await callMcpTool('run_build', { mode: 'prod', target: 'web' });
    log('CASE_A_SECOND ' + JSON.stringify(second));
    update('agent_message_chunk', 'CASE_A_GOT:' + second.text);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('CASE_B_MARK')) {
    const res = await callMcpTool('run_deploy', { env: 'staging' });
    log('CASE_B_DEFER ' + JSON.stringify(res));
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('CASE_C_MARK')) {
    const res = await callMcpTool('run_build', { target: 'case-c', mode: 'x' });
    log('CASE_C_STILL ' + JSON.stringify(res));
    await sleep(120);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('CASE_CAP_MARK')) {
    const first = await callMcpTool('run_build', { target: 'cap', mode: 'prod' });
    log('CAP_FIRST ' + JSON.stringify(first));
    const second = await callMcpTool('run_build', { target: 'cap', mode: 'prod' });
    log('CAP_SECOND ' + JSON.stringify(second));
    const third = await callMcpTool('run_build', { target: 'cap', mode: 'prod' });
    log('CAP_THIRD ' + JSON.stringify(third));
    await sleep(50);
    log('CAP_DONE cancelled=' + cancelled);
    respond(id, { stopReason: cancelled ? 'cancelled' : 'end_turn' });
    return;
  }

  if (promptText.includes('MEDIA_LIMIT_MARK')) {
    const stats = imageStats(promptBlocks);
    if (!mediaLimitRejected && stats.count >= 2 && stats.bytes > 1024 * 1024) {
      mediaLimitRejected = true;
      log('MEDIA_LIMIT_REJECT seq=' + seq + ' images=' + stats.count + ' bytes=' + stats.bytes);
      rpcError(id, -32000, 'total inline media exceeds 1 MB limit');
      return;
    }
    log('MEDIA_LIMIT_ACCEPT seq=' + seq + ' images=' + stats.count + ' bytes=' + stats.bytes);
    update('agent_message_chunk', 'MEDIA_LIMIT_OK:' + stats.count);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('UNDECODABLE_MARK') || promptText.includes('NEXT_TURN_MARK')) {
    const stats = imageStats(promptBlocks);
    const notes = (Array.isArray(promptBlocks) ? promptBlocks : []).filter(
      (b) =>
        b &&
        b.type === 'text' &&
        typeof b.text === 'string' &&
        b.text.includes('could not be decoded and was omitted')
    ).length;
    if (promptText.includes('UNDECODABLE_MARK') && !undecodableRejected && stats.count > 0) {
      undecodableRejected = true;
      log('UNDECODABLE_REJECT seq=' + seq + ' images=' + stats.count);
      rpcError(id, -32000, 'Invalid prompt: prompt[1]: failed to decode image');
      return;
    }
    log('UNDECODABLE_HANDLED seq=' + seq + ' images=' + stats.count + ' notes=' + notes);
    update('agent_message_chunk', 'UNDECODABLE_OK_' + seq);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('SPILLED_MARK')) {
    const ownPath = process.env.AGY_OWN_OUTPUT || '';
    const otherPath = process.env.AGY_OTHER_OUTPUT || '';
    const ownPerm = await askPermission('own', {
      name: 'read_file', title: 'read_file', kind: 'read', args: { path: ownPath }
    });
    const otherPerm = await askPermission('other', {
      name: 'read_file', title: 'read_file', kind: 'read', args: { path: otherPath }
    });
    const hostsPerm = await askPermission('etchosts', {
      name: 'read_file', title: 'read_file', kind: 'read', args: { path: '/etc/hosts' }
    });
    log('PERM_SUMMARY ' + JSON.stringify({ own: ownPerm, other: otherPerm, hosts: hostsPerm }));
    const ownRes = await callMcpTool('read_file', { path: ownPath, offset: 5, limit: 3 });
    log('SPILLED_OWN_RESULT ' + JSON.stringify(ownRes));
    update('agent_message_chunk', 'OWN_ECHO:' + ownRes.text);
    const otherRes = await callMcpTool('read_file', { path: otherPath });
    log('SPILLED_OTHER_RESULT ' + JSON.stringify(otherRes));
    update('agent_message_chunk', ' OTHER_RESULT:' + otherRes.text);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('PLAN_LINE_MARK')) {
    const warning =
      "⚠ You've reached your Google AI Ultra quota limit. Resets in 3 hours.\n" +
      'Add AI credits: https://example.com/credits\n' +
      'Error ID: err-plan-42';
    await streamChunks(warning, 4);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('RETRY_NOISE_MARK')) {
    const noisy =
      '⚠ Attempt 1 failed: transient upstream timeout\n' +
      '⚠ Your previous response contained an improperly formatted function call.\n' +
      'Please retry with valid JSON.\n' +
      'Retries remaining: 3\n' +
      'Final clean answer 42.';
    await streamChunks(noisy, [1, 2, 3, 4, 5]);
    respond(id, { stopReason: 'end_turn' });
    return;
  }

  update('agent_message_chunk', 'reply-ok-' + seq);
  respond(id, { stopReason: 'end_turn' });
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
      try { handleLine(JSON.parse(line)); } catch { log('UNPARSEABLE ' + line.slice(0, 200)); }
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

setInterval(() => {}, 1000);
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
function section(title) {
  console.log(`\n== ${title} ==`);
}

const sha24 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 24);

async function makeRig(label) {
  const dir = await mkdtemp(join(tmpdir(), `fatiao-acp-p0-${label}-`));
  const home = join(dir, 'home');
  const dataRoot = join(dir, 'data');
  const agyDataDir = join(home, '.gemini', 'antigravity-cli');
  await mkdir(agyDataDir, { recursive: true });
  await mkdir(dataRoot, { recursive: true });
  const fakeAgyPath = join(dir, 'fake-agy.mjs');
  const logPath = join(dir, 'agy.log');
  await writeFile(fakeAgyPath, FAKE_AGY_SCRIPT, 'utf8');

  const savedEnv = new Map();
  function setEnv(name, value) {
    if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  setEnv('HOME', home);
  setEnv('AGY_LOG', logPath);
  setEnv('AGY_FIXED_SESSION_ID', undefined);
  setEnv('AGY_OWN_OUTPUT', undefined);
  setEnv('AGY_OTHER_OUTPUT', undefined);

  return {
    dir,
    home,
    dataRoot,
    agyDataDir,
    fakeAgyPath,
    logPath,
    pool: null,
    setEnv,
    makePool(opts = {}) {
      const pool = createAcpSessionPool({
        dataRoot,
        resolveBinary: async () => process.execPath,
        argsOverride: [fakeAgyPath],
        ...opts
      });
      this.pool = pool;
      return pool;
    },
    async cleanup() {
      if (this.pool) await this.pool.disposeAll().catch(() => {});
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

function sha24Key(key) {
  return join('acp-workspaces', sha24(key));
}

async function readLog(logPath) {
  try {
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

function sseContent(chunks) {
  return chunks
    .map((c) =>
      c && c.choices && c.choices[0] && c.choices[0].delta
        ? c.choices[0].delta.content ?? ''
        : ''
    )
    .join('');
}

function sseToolCalls(chunks) {
  const out = [];
  for (const chunk of chunks) {
    const choices = chunk && Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      const tcs = choice && choice.delta && Array.isArray(choice.delta.tool_calls)
        ? choice.delta.tool_calls
        : [];
      for (const tc of tcs) {
        if (!tc) continue;
        out.push({
          id: tc.id ?? '',
          name: tc.function?.name ?? tc.name ?? '',
          argumentsJson: tc.function?.arguments ?? tc.arguments ?? ''
        });
      }
    }
  }
  return out;
}

function normalizeToolCalls(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((tc) => ({
    id: tc?.id ?? '',
    name: tc?.function?.name ?? tc?.name ?? '',
    argumentsJson: tc?.function?.arguments ?? tc?.arguments ?? ''
  }));
}

async function callPool(rig, opts) {
  const {
    sessionId,
    messages,
    tools,
    stream = true,
    extra,
    headers,
    timeoutMs = 20000
  } = opts;
  const body = {
    model: 'antigravity-test',
    messages,
    ...(stream === false ? { stream: false } : { stream: true }),
    ...(tools ? { tools } : {}),
    ...(extra ?? {})
  };
  const req = {
    method: 'POST',
    path: '/chat/completions',
    headers: {
      ...(sessionId ? { 'x-fatiao-session-id': sessionId } : {}),
      ...(headers ?? {})
    },
    body: new TextEncoder().encode(JSON.stringify(body))
  };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('selfcheck call timeout')), timeoutMs);
  timer.unref?.();
  try {
    return await rig.pool.handleChatCompletions(
      { dataRoot: rig.dataRoot, signal: ac.signal },
      req
    );
  } finally {
    clearTimeout(timer);
  }
}

async function readCompletion(res) {
  const raw = await res.text();
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream')) {
    const chunks = parseSse(raw);
    return {
      raw,
      chunks,
      content: sseContent(chunks),
      toolCalls: sseToolCalls(chunks)
    };
  }
  let json = null;
  try { json = JSON.parse(raw); } catch { json = null; }
  const message = json?.choices?.[0]?.message ?? {};
  return {
    raw,
    json,
    content: typeof message.content === 'string' ? message.content : '',
    toolCalls: normalizeToolCalls(message.tool_calls)
  };
}

function parsePromptBlocks(log) {
  const out = [];
  for (const line of String(log ?? '').split('\n')) {
    if (!line.startsWith('PROMPT_BLOCKS ')) continue;
    const idx = line.indexOf(' blocks=');
    if (idx < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(idx + ' blocks='.length));
      out.push(Array.isArray(parsed) ? parsed : []);
    } catch {
      out.push([]);
    }
  }
  return out;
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

function logJsonPrefix(log, prefix) {
  for (const line of String(log ?? '').split('\n')) {
    if (!line.startsWith(prefix)) continue;
    try {
      return JSON.parse(line.slice(prefix.length));
    } catch {
      return null;
    }
  }
  return null;
}

function countMatches(text, pattern) {
  return (String(text ?? '').match(pattern) ?? []).length;
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(stepMs);
  }
  return await predicate();
}

function toolDef(name) {
  return {
    type: 'function',
    function: {
      name,
      description: `${name} test tool`,
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string' },
          mode: { type: 'string' },
          env: { type: 'string' },
          path: { type: 'string' },
          offset: { type: 'number' },
          limit: { type: 'number' }
        }
      }
    }
  };
}

function continuationMessages(originalMessages, assistantContent, toolCall, resultText) {
  return [
    ...originalMessages,
    {
      role: 'assistant',
      content: assistantContent,
      tool_calls: [
        {
          id: toolCall.id,
          type: 'function',
          function: {
            name: toolCall.name,
            arguments: toolCall.argumentsJson
          }
        }
      ]
    },
    {
      role: 'tool',
      tool_call_id: toolCall.id,
      name: toolCall.name,
      content: resultText
    }
  ];
}

// ---------------------------------------------------------------------------
// Minimal protobuf + PNG helpers
// ---------------------------------------------------------------------------
function varint(value) {
  let v = BigInt(value);
  const bytes = [];
  while (v > 0x7fn) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function fieldVarint(num, value) {
  return Buffer.concat([varint((BigInt(num) << 3n) | 0n), varint(value)]);
}

function fieldLen(num, payload) {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([varint((BigInt(num) << 3n) | 2n), varint(p.length), p]);
}

function summaryEntry(key, status) {
  const summary = fieldVarint(5, status);
  return Buffer.concat([
    fieldLen(1, Buffer.from(key, 'utf8')),
    fieldLen(2, summary)
  ]);
}

function buildSummariesState(entries) {
  return Buffer.concat(
    entries.map((entry) => fieldLen(1, summaryEntry(entry.key, entry.status)))
  );
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(seed, padBytes = 0) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const r = (seed * 37) & 255;
  const g = (seed * 91) & 255;
  const b = (seed * 53) & 255;
  const idat = deflateSync(Buffer.from([0, r, g, b, 255]));
  const parts = [sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat)];
  if (padBytes > 0) {
    const pad = Buffer.alloc(padBytes, 0x41 + (seed % 26));
    parts.push(pngChunk('tEXt', Buffer.concat([Buffer.from('pad\0', 'ascii'), pad])));
  }
  parts.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function dataUri(png) {
  return `data:image/png;base64,${png.toString('base64')}`;
}

// ---------------------------------------------------------------------------
// Section 1 — #2 quiet summaries before agy spawn
// ---------------------------------------------------------------------------
async function testQuietSummaries() {
  section('Section 1: #2 quiet summaries before agy spawn');
  const rig = await makeRig('quiet');
  try {
    const summariesPath = join(rig.agyDataDir, ACP_SUMMARIES_FILENAME);
    const stateFile = join(rig.dataRoot, ACP_MADE_SESSIONS_FILE);
    const seedState = () =>
      buildSummariesState([
        { key: 'sess_fatiao_active', status: 2 },
        { key: 'sess_manual_cli', status: 2 },
        { key: 'sess_fatiao_idle', status: 1 }
      ]);

    await recordMadeAcpSession(stateFile, 'sess_fatiao_active', rig.agyDataDir);
    await recordMadeAcpSession(stateFile, 'sess_fatiao_idle', rig.agyDataDir);
    await writeFile(summariesPath, seedState(), 'utf8');

    rig.makePool();
    const res = await callPool(rig, {
      sessionId: 'quiet-pool',
      messages: [{ role: 'user', content: 'QUIET_MARK' }],
      stream: false
    });
    check('1 pool session answered HTTP 200', res.status === 200, `status=${res.status}`);
    await res.text();
    await rig.pool.disposeAll();

    const afterBuf = await readFile(summariesPath);
    check(
      '1 pool spawn removed active made session from summaries',
      !afterBuf.includes(Buffer.from('sess_fatiao_active'))
    );
    check(
      '1 pool spawn preserved unowned manual running session',
      afterBuf.includes(Buffer.from('sess_manual_cli'))
    );
    check(
      '1 pool spawn preserved idle made session',
      afterBuf.includes(Buffer.from('sess_fatiao_idle'))
    );

    await writeFile(summariesPath, seedState(), 'utf8');
    await writeFile(rig.logPath, '', 'utf8');
    const adapter = createAntigravityAcpAdapter({
      dataRoot: rig.dataRoot,
      agyPath: rig.fakeAgyPath,
      autoInstall: false,
      spawn: (_cmd, args, spawnOpts) =>
        nodeSpawn(
          process.execPath,
          [rig.fakeAgyPath, ...(Array.isArray(args) ? args : [])],
          spawnOpts
        ),
      killTree: async () => {}
    });
    try {
      const models = await adapter.listModels(
        { dataRoot: rig.dataRoot, signal: new AbortController().signal },
        { type: 'oauth', access: 'token' }
      );
      check('1 adapter listModels returned models', Array.isArray(models) && models.length > 0);
      const log = await readLog(rig.logPath);
      const match = log.match(/MODELS_RUN summaries_b64=([A-Za-z0-9+/=]*)/);
      check('1 fake agy models command ran and logged summaries snapshot', Boolean(match));
      const atModels = match ? Buffer.from(match[1], 'base64') : Buffer.alloc(0);
      check(
        '1 active session was quieted before agy models ran',
        atModels.length > 0 && !atModels.includes(Buffer.from('sess_fatiao_active'))
      );
      check(
        '1 manual session remained untouched when agy models ran',
        atModels.includes(Buffer.from('sess_manual_cli'))
      );
    } finally {
      await adapter.dispose().catch(() => {});
    }
    const afterModels = await readFile(summariesPath);
    check(
      '1 summaries after listModels still omit active and keep manual',
      !afterModels.includes(Buffer.from('sess_fatiao_active')) &&
        afterModels.includes(Buffer.from('sess_manual_cli'))
    );
  } finally {
    await rig.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Section 2 — #3 spilled-output interception & own-session permission gate
// ---------------------------------------------------------------------------
async function testSpilledOutputAndPermission() {
  section('Section 2: #3 spilled-output interception & own-session permission gate');
  const rig = await makeRig('spilled');
  try {
    const ownSid = 'own-session';
    const otherSid = 'other-session';
    rig.setEnv('AGY_FIXED_SESSION_ID', ownSid);

    const ownStepDir = join(
      rig.agyDataDir,
      'brain',
      ownSid,
      '.system_generated',
      'steps',
      'step_9'
    );
    const otherStepDir = join(
      rig.agyDataDir,
      'brain',
      otherSid,
      '.system_generated',
      'steps',
      'step_1'
    );
    await mkdir(ownStepDir, { recursive: true });
    await mkdir(otherStepDir, { recursive: true });
    const ownOutputTxt = join(ownStepDir, 'output.txt');
    const otherOutputTxt = join(otherStepDir, 'output.txt');
    await writeFile(
      ownOutputTxt,
      Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n') + '\n',
      'utf8'
    );
    await writeFile(otherOutputTxt, 'SECRET_OTHER_SESSION\n', 'utf8');
    rig.setEnv('AGY_OWN_OUTPUT', ownOutputTxt);
    rig.setEnv('AGY_OTHER_OUTPUT', otherOutputTxt);

    rig.makePool();
    const tools = [toolDef('read_file')];
    const messages = [{ role: 'user', content: 'SPILLED_MARK' }];
    const res1 = await callPool(rig, {
      sessionId: 'spilled-session',
      messages,
      tools,
      stream: true
    });
    const first = await readCompletion(res1);
    check('2 first turn returned HTTP 200', res1.status === 200, `status=${res1.status}`);
    check(
      '2 own-session spilled read intercepted and echoed lines 5-7',
      first.content.includes('line-5') &&
        first.content.includes('line-7') &&
        !first.content.includes('line-4') &&
        !first.content.includes('line-8'),
      first.content
    );
    check(
      '2 only the cross-session read emitted a tool_call (own read intercepted)',
      first.toolCalls.length === 1 && first.toolCalls[0]?.name === 'read_file',
      JSON.stringify(first.toolCalls)
    );
    const otherCall = first.toolCalls[0];
    check(
      '2 emitted tool_call targets other-session output path',
      Boolean(otherCall) &&
        String(otherCall.argumentsJson).includes(otherOutputTxt.replace(/\\/g, '\\\\')) &&
        !String(otherCall.argumentsJson).includes(ownOutputTxt.replace(/\\/g, '\\\\')),
      otherCall?.argumentsJson
    );
    check('2 first response leaked zero other-session secret', !first.raw.includes('SECRET_OTHER_SESSION'));

    const res2 = await callPool(rig, {
      sessionId: 'spilled-session',
      messages: continuationMessages(
        messages,
        first.content,
        otherCall,
        'CLIENT_OTHER_RESULT_OK'
      ),
      tools,
      stream: true
    });
    const second = await readCompletion(res2);
    check('2 continuation turn returned HTTP 200', res2.status === 200, `status=${res2.status}`);
    check(
      '2 client supplied cross-session result reached fake-agy',
      second.content.includes('CLIENT_OTHER_RESULT_OK'),
      second.content
    );
    check('2 continuation response leaked zero other-session secret', !second.raw.includes('SECRET_OTHER_SESSION'));

    const log = await readLog(rig.logPath);
    const perm = logJsonPrefix(log, 'PERM_SUMMARY ');
    check(
      '2 permission gate allowed own-session spilled read_file',
      perm?.own?.outcome === 'selected' && String(perm?.own?.optionId || '').includes('allow'),
      JSON.stringify(perm)
    );
    check(
      '2 permission gate denied other-session spilled read_file',
      perm?.other?.outcome === 'selected' && String(perm?.other?.optionId || '').includes('reject'),
      JSON.stringify(perm)
    );
    check(
      '2 permission gate denied /etc/hosts read_file',
      perm?.hosts?.outcome === 'selected' && String(perm?.hosts?.optionId || '').includes('reject'),
      JSON.stringify(perm)
    );
    check(
      '2 host never served other-session secret to fake-agy',
      !log.includes('SECRET_OTHER_SESSION')
    );
  } finally {
    await rig.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Section 3 — #4 long-running tool call deferral
// ---------------------------------------------------------------------------
async function testDeferredToolCalls() {
  section('Section 3: #4 long-running tool call deferral (Cases A, B, C, poll cap)');
  const deferOpts = {
    mcpCallDeadlineMs: 90,
    toolResultTimeoutMs: 6000,
    selfPollLimit: 2
  };

  // 3a — Case A: repeat poller coalescing
  {
    const rig = await makeRig('defer-a');
    try {
      rig.makePool(deferOpts);
      const tools = [toolDef('run_build')];
      const messages = [{ role: 'user', content: 'CASE_A_MARK' }];
      const startedAt = Date.now();
      const res1 = await callPool(rig, {
        sessionId: 'case-a',
        messages,
        tools,
        stream: true
      });
      const first = await readCompletion(res1);
      check(
        '3a initial tool_call emitted once',
        res1.status === 200 && first.toolCalls.length === 1 && first.toolCalls[0]?.name === 'run_build',
        JSON.stringify(first.toolCalls)
      );
      // Wait past the 90ms defer deadline until the reordered repeat poll call
      // is actually in flight, then deliver the client result before that
      // waiter's own 90ms deadline expires.
      const sawRepeatPoll = await waitFor(async () => {
        const logNow = await readLog(rig.logPath);
        return countMatches(logNow, /^MCP_CALL run_build /gm) >= 2;
      }, 2000, 10);
      check('3a reordered repeat poll started after still-running notice', sawRepeatPoll);
      check(
        '3a client waited longer than the 90ms defer deadline',
        Date.now() - startedAt >= 90,
        `elapsed=${Date.now() - startedAt}`
      );
      await sleep(15);
      const res2 = await callPool(rig, {
        sessionId: 'case-a',
        messages: continuationMessages(
          messages,
          first.content,
          first.toolCalls[0],
          'BUILD_OK_771'
        ),
        tools,
        stream: true
      });
      const second = await readCompletion(res2);
      check(
        '3a repeat poller coalesced without duplicate tool_call emission',
        res2.status === 200 && second.toolCalls.length === 0,
        JSON.stringify(second.toolCalls)
      );
      check(
        '3a late result reached waiting repeat call and final reply',
        second.content.includes('BUILD_OK_771'),
        second.content
      );
      const log = await readLog(rig.logPath);
      check(
        '3a still-running notice reached fake-agy before result',
        /CASE_A_FIRST .*still running/.test(log)
      );
      check(
        '3a reordered repeat MCP call observed and answered with result',
        log.includes('CASE_A_SECOND') &&
          /CASE_A_SECOND .*BUILD_OK_771/.test(log) &&
          log.includes('{"mode":"prod","target":"web"}'),
        log.slice(-1000)
      );
      check(
        '3a same ACP session reused (SESSION_NEW=1)',
        countMatches(log, /^SESSION_NEW /gm) === 1,
        String(countMatches(log, /^SESSION_NEW /gm))
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 3b — Case B: prompt settles early before client responds
  {
    const rig = await makeRig('defer-b');
    try {
      rig.makePool(deferOpts);
      const tools = [toolDef('run_deploy')];
      const messages = [{ role: 'user', content: 'CASE_B_MARK' }];
      const res1 = await callPool(rig, {
        sessionId: 'case-b',
        messages,
        tools,
        stream: true
      });
      const first = await readCompletion(res1);
      check(
        '3b initial tool_call emitted once',
        res1.status === 200 && first.toolCalls.length === 1 && first.toolCalls[0]?.name === 'run_deploy',
        JSON.stringify(first.toolCalls)
      );
      await sleep(180);
      const res2 = await callPool(rig, {
        sessionId: 'case-b',
        messages: continuationMessages(
          messages,
          first.content,
          first.toolCalls[0],
          'DEPLOY_OK_882'
        ),
        tools,
        stream: true
      });
      const second = await readCompletion(res2);
      check(
        '3b early-settled prompt resumed with late-result follow-up',
        res2.status === 200 && second.content.includes('DEPLOY_OK_882'),
        second.content
      );
      const log = await readLog(rig.logPath);
      const prompts = parsePromptTexts(log);
      check(
        '3b follow-up prompt contains buildAcpLateToolResultsPrompt text',
        prompts.some(
          (text) =>
            text.includes('Late tool result(s) arrived from the client:') &&
            text.includes('DEPLOY_OK_882')
        ),
        JSON.stringify(prompts).slice(0, 1000)
      );
      check('3b still-running notice reached fake-agy', /CASE_B_DEFER .*still running/.test(log));
      check(
        '3b same ACP session reused (SESSION_NEW=1)',
        countMatches(log, /^SESSION_NEW /gm) === 1,
        String(countMatches(log, /^SESSION_NEW /gm))
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 3c — Case C: client delivers after still-running while turn open, then prompt ends
  {
    const rig = await makeRig('defer-c');
    try {
      rig.makePool(deferOpts);
      const tools = [toolDef('run_build')];
      const messages = [{ role: 'user', content: 'CASE_C_MARK' }];
      const res1 = await callPool(rig, {
        sessionId: 'case-c',
        messages,
        tools,
        stream: true
      });
      const first = await readCompletion(res1);
      check(
        '3c initial tool_call emitted once',
        res1.status === 200 && first.toolCalls.length === 1,
        JSON.stringify(first.toolCalls)
      );
      const sawStill = await waitFor(async () => {
        const logNow = await readLog(rig.logPath);
        return logNow.includes('CASE_C_STILL ');
      }, 2000, 10);
      check('3c fake-agy received still-running notice at deadline', sawStill);
      await sleep(35);
      const res2 = await callPool(rig, {
        sessionId: 'case-c',
        messages: continuationMessages(
          messages,
          first.content,
          first.toolCalls[0],
          'LATE_CASE_C_993'
        ),
        tools,
        stream: true
      });
      const second = await readCompletion(res2);
      check(
        '3c late result delivered while turn open produced follow-up reply',
        res2.status === 200 && second.content.includes('LATE_CASE_C_993'),
        second.content
      );
      const log = await readLog(rig.logPath);
      const prompts = parsePromptTexts(log);
      check(
        '3c automatic follow-up prompt contained late tool results text',
        prompts.some(
          (text) =>
            text.includes('Late tool result(s) arrived from the client:') &&
            text.includes('LATE_CASE_C_993')
        ),
        JSON.stringify(prompts).slice(0, 1200)
      );
      check(
        '3c same ACP session reused (SESSION_NEW=1)',
        countMatches(log, /^SESSION_NEW /gm) === 1,
        String(countMatches(log, /^SESSION_NEW /gm))
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 3d — self-poll cap exceeded
  {
    const rig = await makeRig('defer-cap');
    try {
      rig.makePool(deferOpts);
      const tools = [toolDef('run_build')];
      const res1 = await callPool(rig, {
        sessionId: 'case-cap',
        messages: [{ role: 'user', content: 'CASE_CAP_MARK' }],
        tools,
        stream: true
      });
      const first = await readCompletion(res1);
      check(
        '3d initial tool_call emitted once (client will never reply)',
        res1.status === 200 && first.toolCalls.length === 1,
        JSON.stringify(first.toolCalls)
      );
      const sawThird = await waitFor(async () => {
        const logNow = await readLog(rig.logPath);
        return logNow.includes('CAP_THIRD ');
      }, 4000, 20);
      const log = await readLog(rig.logPath);
      const capThirdLine = log.split('\n').find((line) => line.startsWith('CAP_THIRD ')) || '';
      check('3d fake-agy reached third self-poll', sawThird, log.slice(-800));
      check(
        '3d give-up result was isError true with ACP_SELF_POLL_GAVE_UP_NOTE',
        capThirdLine.includes('"isError":true') &&
          capThirdLine.includes(ACP_SELF_POLL_GAVE_UP_NOTE),
        capThirdLine
      );
      const sawCancel = await waitFor(() => log.includes('SESSION_CANCEL'), 2000, 20);
      check('3d pool sent session/cancel for cap exceeded abort', sawCancel);
      const turnedIdle = await waitFor(
        () => [...rig.pool.sessions.values()].every((entry) => entry.activeTurn === null),
        2000,
        20
      );
      check('3d active turn aborted cleanly back to idle', turnedIdle && rig.pool.stats().busySessions === 0);
    } finally {
      await rig.cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// Section 4 — #5 media budget, adaptive limit retry, undecodable cache
// ---------------------------------------------------------------------------
async function testMediaHandling() {
  section('Section 4: #5 30 MiB media budget, adaptive limit retry & undecodable cache');

  // 4a — earlier image cap
  {
    const rig = await makeRig('media-earlier');
    try {
      rig.makePool();
      const pngs = Array.from({ length: 6 }, (_, i) => makePng(10 + i));
      const messages = [];
      for (let i = 0; i < 5; i += 1) {
        messages.push({
          role: 'user',
          content: [
            { type: 'text', text: `EARLIER_IMG_${i}` },
            { type: 'image_url', image_url: { url: dataUri(pngs[i]) } }
          ]
        });
        messages.push({ role: 'assistant', content: `ack-${i}` });
      }
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: 'MEDIA_4A_MARK' },
          { type: 'image_url', image_url: { url: dataUri(pngs[5]) } }
        ]
      });
      const res = await callPool(rig, {
        sessionId: 'media-4a',
        messages,
        stream: false
      });
      check('4a cold replay with images returned HTTP 200', res.status === 200, `status=${res.status}`);
      await res.text();
      const log = await readLog(rig.logPath);
      const prompts = parsePromptBlocks(log);
      const blocks = prompts.find((bs) =>
        bs.some((b) => b && b.type === 'text' && String(b.text).includes('MEDIA_4A_MARK'))
      ) || [];
      const imageBlocks = blocks.filter((b) => b && b.type === 'image');
      const earlierNoteBlocks = blocks.filter(
        (b) =>
          b &&
          b.type === 'text' &&
          String(b.text).includes(ACP_EARLIER_IMAGE_OMITTED_NOTE)
      );
      check(
        '4a exactly 4 image blocks sent (1 current + 3 newest earlier)',
        imageBlocks.length === 4,
        `images=${imageBlocks.length} blocks=${JSON.stringify(blocks).slice(0, 1500)}`
      );
      check(
        '4a exactly 2 earlier-image omitted notes emitted',
        earlierNoteBlocks.length === 2,
        `notes=${earlierNoteBlocks.length}`
      );
      check(
        '4a current image data was preserved',
        imageBlocks.some((b) => b.dataLength === Math.ceil(pngs[5].length / 3) * 4)
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 4b — adaptive total inline media limit retry
  {
    const rig = await makeRig('media-limit');
    try {
      rig.makePool();
      const earlierPng = makePng(21, 600 * 1024);
      const currentPng = makePng(22, 600 * 1024);
      check(
        '4b fixtures are individually >512 KiB decoded',
        Buffer.from(earlierPng.toString('base64'), 'base64').length > 512 * 1024 &&
          Buffer.from(currentPng.toString('base64'), 'base64').length > 512 * 1024
      );
      const messages = [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'MEDIA_LIMIT_EARLIER' },
            { type: 'image_url', image_url: { url: dataUri(earlierPng) } }
          ]
        },
        { role: 'assistant', content: 'ack-earlier' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'MEDIA_LIMIT_MARK' },
            { type: 'image_url', image_url: { url: dataUri(currentPng) } }
          ]
        }
      ];
      const res = await callPool(rig, {
        sessionId: 'media-4b',
        messages,
        stream: false
      });
      const completion = await readCompletion(res);
      check('4b adaptive retry returned HTTP 200', res.status === 200, `status=${res.status} raw=${completion.raw.slice(0, 400)}`);
      check(
        '4b retry succeeded with one remaining image',
        completion.content.includes('MEDIA_LIMIT_OK:1'),
        completion.content
      );
      const log = await readLog(rig.logPath);
      check(
        '4b fake-agy rejected first prompt over 1 MiB once',
        countMatches(log, /^MEDIA_LIMIT_REJECT /gm) === 1 &&
          /MEDIA_LIMIT_REJECT .*images=2/.test(log),
        log.slice(0, 1200)
      );
      check(
        '4b retry was accepted with one image',
        /MEDIA_LIMIT_ACCEPT .*images=1/.test(log)
      );
      const prompts = parsePromptBlocks(log);
      const firstBlocks = prompts[0] || [];
      const retryBlocks = prompts[1] || [];
      check(
        '4b first attempt sent 2 images, retry dropped the older history image',
        firstBlocks.filter((b) => b && b.type === 'image').length === 2 &&
          retryBlocks.filter((b) => b && b.type === 'image').length === 1 &&
          retryBlocks.some(
            (b) =>
              b &&
              b.type === 'text' &&
              String(b.text).includes(ACP_EARLIER_IMAGE_OMITTED_NOTE)
          ),
        JSON.stringify({ firstBlocks, retryBlocks }).slice(0, 1500)
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 4c — undecodable image cache & proactive skip
  {
    const rig = await makeRig('media-undecodable');
    try {
      rig.makePool();
      const badPng = makePng(33);
      const firstUser = {
        role: 'user',
        content: [
          { type: 'text', text: 'UNDECODABLE_MARK' },
          { type: 'image_url', image_url: { url: dataUri(badPng) } }
        ]
      };
      const res1 = await callPool(rig, {
        sessionId: 'media-4c',
        messages: [firstUser],
        stream: false
      });
      const first = await readCompletion(res1);
      check('4c first turn recovered after undecodable-image retry', res1.status === 200, `status=${res1.status} raw=${first.raw.slice(0, 300)}`);
      const log1 = await readLog(rig.logPath);
      check(
        '4c fake-agy rejected undecodable image exactly once',
        countMatches(log1, /^UNDECODABLE_REJECT /gm) === 1,
        log1.slice(0, 1200)
      );
      const prompts1 = parsePromptBlocks(log1);
      check(
        '4c retry replaced bad image with undecodable-image note',
        prompts1.length === 2 &&
          (prompts1[0] || []).some((b) => b && b.type === 'image') &&
          !(prompts1[1] || []).some((b) => b && b.type === 'image') &&
          (prompts1[1] || []).some(
            (b) =>
              b &&
              b.type === 'text' &&
              String(b.text).includes('could not be decoded and was omitted')
          ),
        JSON.stringify(prompts1).slice(0, 1200)
      );

      const res2 = await callPool(rig, {
        sessionId: 'media-4c',
        messages: [
          firstUser,
          { role: 'assistant', content: first.content },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'NEXT_TURN_MARK' },
              { type: 'image_url', image_url: { url: dataUri(badPng) } }
            ]
          }
        ],
        stream: false
      });
      check('4c next turn on same session returned HTTP 200', res2.status === 200, `status=${res2.status}`);
      await res2.text();
      const log2 = await readLog(rig.logPath);
      const prompts2 = parsePromptBlocks(log2);
      const nextTurnPrompt = prompts2[prompts2.length - 1] || [];
      check(
        '4c next turn proactively replaced same bad image SHA without failing first',
        prompts2.length === 3 &&
          countMatches(log2, /^UNDECODABLE_REJECT /gm) === 1 &&
          !nextTurnPrompt.some((b) => b && b.type === 'image') &&
          nextTurnPrompt.some(
            (b) =>
              b &&
              b.type === 'text' &&
              String(b.text).includes('could not be decoded and was omitted')
          ) &&
          /UNDECODABLE_HANDLED seq=3 images=0 notes=1/.test(log2),
        `prompts=${prompts2.length} rejects=${countMatches(log2, /^UNDECODABLE_REJECT /gm)} log=${log2.slice(-1200)}`
      );
      check(
        '4c same ACP session reused for next turn (SESSION_NEW=1)',
        countMatches(log2, /^SESSION_NEW /gm) === 1
      );
    } finally {
      await rig.cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// Section 5 — #6 plan quota banner & streaming/buffered retry-noise stripping
// ---------------------------------------------------------------------------
async function testBannersAndRetryNoise() {
  section('Section 5: #6 PLAN_LINE quota banner & retry-noise stripping');
  const rig = await makeRig('banners');
  try {
    rig.makePool();

    // 5a — PLAN_LINE 429 for both stream and buffered modes
    for (const stream of [true, false]) {
      const label = stream ? 'stream' : 'buffered';
      const res = await callPool(rig, {
        sessionId: `plan-${label}`,
        messages: [{ role: 'user', content: 'PLAN_LINE_MARK' }],
        stream
      });
      const raw = await res.text();
      let json = null;
      try { json = JSON.parse(raw); } catch { json = null; }
      check(
        `5a PLAN_LINE ${label} returns HTTP 429`,
        res.status === 429,
        `status=${res.status} ct=${res.headers.get('content-type')} body=${raw.slice(0, 300)}`
      );
      check(
        `5a PLAN_LINE ${label} error code E_ACP_RATE_LIMITED`,
        json?.error?.code === 'E_ACP_RATE_LIMITED',
        raw.slice(0, 300)
      );
      check(
        `5a PLAN_LINE ${label} leaked no SSE 200 payload`,
        !raw.startsWith('data:') &&
          !raw.includes('"choices"') &&
          (res.headers.get('content-type') || '').includes('application/json')
      );
    }

    // 5b — mid-reply retry-noise stripping
    const expected = 'Final clean answer 42.';
    for (const stream of [true, false]) {
      const label = stream ? 'stream' : 'buffered';
      const res = await callPool(rig, {
        sessionId: `noise-${label}`,
        messages: [{ role: 'user', content: 'RETRY_NOISE_MARK' }],
        stream
      });
      const completion = await readCompletion(res);
      check(
        `5b retry-noise ${label} returned HTTP 200`,
        res.status === 200,
        `status=${res.status} raw=${completion.raw.slice(0, 300)}`
      );
      check(
        `5b retry-noise ${label} content is exactly clean final answer`,
        completion.content === expected,
        JSON.stringify(completion.content)
      );
      check(
        `5b retry-noise ${label} leaked zero retry banner text`,
        !completion.raw.includes('⚠ Attempt') &&
          !completion.raw.includes('Retries remaining') &&
          !completion.raw.includes('improperly formatted function call') &&
          !completion.raw.includes('transient upstream timeout')
      );
    }
  } finally {
    await rig.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Section 6 — #11 third-party prompt normalization & digest stability
// ---------------------------------------------------------------------------
async function testPromptNormalization() {
  section('Section 6: #11 prompt line normalization & digest stability');
  const rig = await makeRig('normalize');
  try {
    rig.makePool();
    const systemText =
      'x-anthropic-billing-header: plan=max\n' +
      'You are Hermes Agent, an intelligent AI assistant created by Nous Research.\n' +
      'Follow instructions.';
    const userText = 'You are Codex, an agent based on GPT-5.\nSay hi.';
    const messages1 = [
      { role: 'system', content: systemText },
      { role: 'user', content: userText }
    ];
    const res1 = await callPool(rig, {
      sessionId: 'norm-session',
      messages: messages1,
      stream: true
    });
    const first = await readCompletion(res1);
    check('6 first normalized turn returned HTTP 200', res1.status === 200, `status=${res1.status}`);
    const log1 = await readLog(rig.logPath);
    const prompt1 = parsePromptTexts(log1)[0] || '';
    check(
      '6 billing header line stripped before fake-agy',
      !prompt1.includes('x-anthropic-billing-header:'),
      prompt1.slice(0, 600)
    );
    check(
      '6 system prompt Hermes identity neutralized',
      prompt1.includes("You're Hermes Agent") &&
        prompt1.includes('built by Nous Research') &&
        !prompt1.includes('created by Nous Research'),
      prompt1.slice(0, 600)
    );
    check(
      '6 user prompt Codex wording normalized',
      prompt1.includes('You are Codex, an agent built on GPT-5.'),
      prompt1.slice(0, 600)
    );

    const messages2 = [
      { role: 'system', content: systemText },
      { role: 'user', content: userText },
      { role: 'assistant', content: first.content },
      { role: 'user', content: 'Follow-up after warm turn.' }
    ];
    const res2 = await callPool(rig, {
      sessionId: 'norm-session',
      messages: messages2,
      stream: true
    });
    const second = await readCompletion(res2);
    check('6 second turn returned HTTP 200', res2.status === 200, `status=${res2.status}`);
    const log2 = await readLog(rig.logPath);
    check(
      '6 warm session reuse preserved despite normalized prompt text (SESSION_NEW=1)',
      countMatches(log2, /^SESSION_NEW /gm) === 1,
      `new=${countMatches(log2, /^SESSION_NEW /gm)} log=${log2.slice(0, 1200)}`
    );
    check(
      '6 second turn sent delta prompt only (2 PROMPT RPCs total)',
      parsePromptTexts(log2).length === 2 &&
        parsePromptTexts(log2)[1].includes('Follow-up after warm turn.'),
      JSON.stringify(parsePromptTexts(log2)).slice(0, 800)
    );
    check('6 second completion returned content', second.content.length > 0);
  } finally {
    await rig.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Section 7 — Wave 2A pool wiring (gateway-free dir, auth retry, renewal,
// metadata, tiered SQLite polling)
// ---------------------------------------------------------------------------
async function testPoolWiringWave2A() {
  section('Section 7: Wave 2A gateway-free dir, auth retry, renewal, metadata, tiered polling');

  // 7a gateway-free --gemini-dir when gateway enabled vs absent/disabled.
  {
    const rig = await makeRig('gateway-on');
    try {
      await mkdir(join(rig.home, '.gemini', 'config'), { recursive: true });
      await writeFile(
        join(rig.home, '.gemini', 'config', 'config.json'),
        JSON.stringify({ gateway: { enabled: true } }),
        'utf8'
      );
      const observations = [];
      rig.makePool({
        argsOverride: null,
        spawnFn: (_cmd, args, opts) => {
          observations.push({ args: [...args] });
          return nodeSpawn(process.execPath, [rig.fakeAgyPath], opts);
        }
      });
      const res = await callPool(rig, {
        sessionId: 'gw-on',
        messages: [{ role: 'user', content: 'hello gateway on' }],
        stream: false
      });
      check('7a gateway-enabled turn returned 200', res.status === 200, String(res.status));
      const args = observations[0]?.args ?? [];
      const idx = args.indexOf('--gemini-dir');
      const gwDir = idx >= 0 ? args[idx + 1] : '';
      check(
        '7a gateway-enabled spawn passes --gemini-dir <gateway-free dir>',
        idx >= 0 && typeof gwDir === 'string' && gwDir.endsWith('acp-gemini-own'),
        JSON.stringify(args)
      );
    } finally {
      await rig.cleanup();
    }
  }
  {
    const rig = await makeRig('gateway-off');
    try {
      await mkdir(join(rig.home, '.gemini', 'config'), { recursive: true });
      await writeFile(
        join(rig.home, '.gemini', 'config', 'config.json'),
        JSON.stringify({ gateway: { enabled: false } }),
        'utf8'
      );
      const observations = [];
      rig.makePool({
        argsOverride: null,
        spawnFn: (_cmd, args, opts) => {
          observations.push({ args: [...args] });
          return nodeSpawn(process.execPath, [rig.fakeAgyPath], opts);
        }
      });
      const res = await callPool(rig, {
        sessionId: 'gw-off',
        messages: [{ role: 'user', content: 'hello gateway off' }],
        stream: false
      });
      check('7a gateway-disabled turn returned 200', res.status === 200, String(res.status));
      const args = observations[0]?.args ?? [];
      check(
        '7a gateway-disabled spawn omits --gemini-dir',
        !args.includes('--gemini-dir'),
        JSON.stringify(args)
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 7b transparent single fresh-process retry on 401 (stream + non-stream).
  for (const stream of [true, false]) {
    const rig = await makeRig(stream ? 'auth-retry-stream' : 'auth-retry-nonstream');
    try {
      const attemptsFile = join(rig.dir, 'attempts.log');
      rig.setEnv('AGY_ATTEMPT_FILE', attemptsFile);
      rig.makePool();
      const res = await callPool(rig, {
        sessionId: 'auth-retry-once',
        messages: [{ role: 'user', content: 'AUTH_RETRY_ONCE_MARK' }],
        stream
      });
      const completion = await readCompletion(res);
      const attempts = await readLog(attemptsFile);
      const attemptCount = attempts.split('\n').filter((l) => l === 'auth_retry_once').length;
      check(
        `7b 401 retry (${stream ? 'stream' : 'nonstream'}) returned HTTP 200`,
        res.status === 200,
        `status=${res.status} raw=${completion.raw.slice(0, 300)}`
      );
      check(
        `7b 401 retry (${stream ? 'stream' : 'nonstream'}) recovered on second spawn`,
        completion.content.includes('AUTH_RETRY_RECOVERED'),
        completion.content.slice(0, 300)
      );
      check(
        `7b 401 retry (${stream ? 'stream' : 'nonstream'}) spawned exactly twice`,
        attemptCount === 2,
        `attempts=${attemptCount}`
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 7c persistent 401 retries at most once then returns 401 E_ACP_AUTH_REQUIRED.
  {
    const rig = await makeRig('auth-always');
    try {
      const attemptsFile = join(rig.dir, 'attempts.log');
      rig.setEnv('AGY_ATTEMPT_FILE', attemptsFile);
      rig.makePool();
      const res = await callPool(rig, {
        sessionId: 'auth-always',
        messages: [{ role: 'user', content: 'AUTH401_ALWAYS_MARK' }],
        stream: true
      });
      const body = await res.json().catch(() => ({}));
      const attemptCount = (await readLog(attemptsFile))
        .split('\n')
        .filter((l) => l === 'auth_always').length;
      check('7c persistent 401 returns HTTP 401', res.status === 401, String(res.status));
      check(
        '7c persistent 401 carries E_ACP_AUTH_REQUIRED',
        body?.error?.code === 'E_ACP_AUTH_REQUIRED',
        JSON.stringify(body)
      );
      check('7c persistent 401 retried at most once', attemptCount === 2, `attempts=${attemptCount}`);
    } finally {
      await rig.cleanup();
    }
  }

  // 7d 403 Verification Required is NOT retried and exposes error.actionUrl.
  {
    const rig = await makeRig('banner-403');
    try {
      const attemptsFile = join(rig.dir, 'attempts.log');
      rig.setEnv('AGY_ATTEMPT_FILE', attemptsFile);
      rig.makePool();
      const res = await callPool(rig, {
        sessionId: 'banner-403',
        messages: [{ role: 'user', content: 'BANNER_403_MARK' }],
        stream: true
      });
      const body = await res.json().catch(() => ({}));
      const attemptCount = (await readLog(attemptsFile))
        .split('\n')
        .filter((l) => l === 'banner_403').length;
      check('7d 403 banner returns HTTP 403', res.status === 403, String(res.status));
      check(
        '7d 403 banner exposes actionUrl',
        typeof body?.error?.actionUrl === 'string' &&
          body.error.actionUrl.includes('accounts.google.com'),
        JSON.stringify(body)
      );
      check('7d 403 banner was not retried', attemptCount === 1, `attempts=${attemptCount}`);
    } finally {
      await rig.cleanup();
    }
  }

  // 7e 429 warning banner: Retry-After header + retryAfterSeconds + quotaScope.
  {
    const rig = await makeRig('banner-429');
    try {
      rig.makePool();
      const res = await callPool(rig, {
        sessionId: 'banner-429',
        messages: [{ role: 'user', content: 'BANNER_429_SCOPE_MARK' }],
        stream: false
      });
      const body = await res.json().catch(() => ({}));
      check('7e 429 banner returns HTTP 429', res.status === 429, String(res.status));
      check(
        '7e 429 banner sets Retry-After: 9000 header',
        res.headers.get('retry-after') === '9000',
        String(res.headers.get('retry-after'))
      );
      check(
        '7e 429 banner body carries retryAfterSeconds 9000 + quotaScope individual',
        body?.error?.retryAfterSeconds === 9000 && body?.error?.quotaScope === 'individual',
        JSON.stringify(body)
      );
    } finally {
      await rig.cleanup();
    }
  }

  // 7f renewalStalled error retries once then maps to 503 E_ACP_UNAVAILABLE.
  {
    const rig = await makeRig('renewal-error');
    try {
      const attemptsFile = join(rig.dir, 'attempts.log');
      rig.setEnv('AGY_ATTEMPT_FILE', attemptsFile);
      rig.makePool();
      const res = await callPool(rig, {
        sessionId: 'renewal-error',
        messages: [{ role: 'user', content: 'RENEWAL_STALL_ALWAYS_MARK' }],
        stream: false
      });
      const body = await res.json().catch(() => ({}));
      const attemptCount = (await readLog(attemptsFile))
        .split('\n')
        .filter((l) => l === 'renewal_always').length;
      check('7f renewalStalled returns HTTP 503', res.status === 503, String(res.status));
      check(
        '7f renewalStalled carries E_ACP_UNAVAILABLE (not 401)',
        body?.error?.code === 'E_ACP_UNAVAILABLE',
        JSON.stringify(body)
      );
      check('7f renewalStalled retried exactly once', attemptCount === 2, `attempts=${attemptCount}`);
    } finally {
      await rig.cleanup();
    }
  }

  // 7g renewalStalled in stderr with 401 banner downgrades to 503 E_ACP_UNAVAILABLE.
  {
    const rig = await makeRig('renewal-banner');
    try {
      const attemptsFile = join(rig.dir, 'attempts.log');
      rig.setEnv('AGY_ATTEMPT_FILE', attemptsFile);
      rig.makePool();
      const res = await callPool(rig, {
        sessionId: 'renewal-banner',
        messages: [{ role: 'user', content: 'RENEWAL_BANNER_STALL_MARK' }],
        stream: true
      });
      const body = await res.json().catch(() => ({}));
      const attemptCount = (await readLog(attemptsFile))
        .split('\n')
        .filter((l) => l === 'renewal_banner').length;
      check('7g banner renewal-stall returns HTTP 503', res.status === 503, String(res.status));
      check(
        '7g banner renewal-stall carries E_ACP_UNAVAILABLE (not 401)',
        body?.error?.code === 'E_ACP_UNAVAILABLE',
        JSON.stringify(body)
      );
      check('7g banner renewal-stall retried once', attemptCount === 2, `attempts=${attemptCount}`);
    } finally {
      await rig.cleanup();
    }
  }

  // 7h tiered SQLite polling: fresh delayed write waits; same-gen empty returns fast.
  {
    const rig = await makeRig('step-usage-tier');
    try {
      rig.setEnv('AGY_FIXED_SESSION_ID', 'poll-sid-fresh');
      rig.makePool({
        stepUsageFreshGenWaitMs: 1500,
        stepUsageSameGenWaitMs: 45,
        stepUsagePollIntervalMs: 15
      });
      const res = await callPool(rig, {
        sessionId: 'poll-fresh',
        messages: [{ role: 'user', content: 'DB_DELAY_FRESH_MARK' }],
        stream: false
      });
      const comp = await readCompletion(res);
      check(
        '7h fresh delayed gen_metadata write was captured',
        res.status === 200 &&
          comp.json?.usage?.prompt_tokens === 14 &&
          comp.json?.usage?.completion_tokens === 7,
        `status=${res.status} usage=${JSON.stringify(comp.json?.usage)} raw=${comp.raw.slice(0, 300)}`
      );
    } finally {
      await rig.cleanup();
    }
  }
  {
    const rig = await makeRig('step-usage-samegen');
    try {
      rig.setEnv('AGY_FIXED_SESSION_ID', 'poll-sid-samegen');
      rig.makePool({
        stepUsageFreshGenWaitMs: 1200,
        stepUsageSameGenWaitMs: 45,
        stepUsagePollIntervalMs: 15
      });
      const seedRes = await callPool(rig, {
        sessionId: 'poll-samegen',
        messages: [{ role: 'user', content: 'DB_SEED_ROW_MARK' }],
        stream: false
      });
      const seedComp = await readCompletion(seedRes);
      check(
        '7h seed turn captured billed gen_metadata row',
        seedRes.status === 200 && seedComp.json?.usage?.completion_tokens === 7,
        `status=${seedRes.status} usage=${JSON.stringify(seedComp.json?.usage)}`
      );
      const started = Date.now();
      const res = await callPool(rig, {
        sessionId: 'poll-samegen',
        messages: [
          { role: 'user', content: 'DB_SEED_ROW_MARK' },
          { role: 'assistant', content: 'DB_SEED_OK' },
          { role: 'user', content: 'DB_SAMEGEN_EMPTY_MARK' }
        ],
        stream: false
      });
      const elapsed = Date.now() - started;
      check('7h same-gen empty poll returned 200', res.status === 200, String(res.status));
      check(
        '7h same-gen empty poll returned within sameGenWait budget',
        elapsed < 600,
        `elapsed=${elapsed}ms`
      );
    } finally {
      await rig.cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// Run all sections
// ---------------------------------------------------------------------------
await testQuietSummaries();
await testSpilledOutputAndPermission();
await testDeferredToolCalls();
await testMediaHandling();
await testBannersAndRetryNoise();
await testPromptNormalization();
await testPoolWiringWave2A();

console.log(`\n${checks - failed} passed, ${failed} failed`);
if (failed > 0) {
  process.exitCode = 1;
}
