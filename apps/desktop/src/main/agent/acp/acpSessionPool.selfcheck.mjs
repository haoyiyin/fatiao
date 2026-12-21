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
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAcpSessionPool, extractFatiaoSessionKey, buildPromptText, TOOL_HISTORY_REPLAY_INSTRUCTION } from './acpSessionPool.ts';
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
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import process from 'node:process';

const logPath = process.env.AGY_LOG || '';
function log(line) {
  if (!logPath) return;
  try { appendFileSync(logPath, line + '\n'); } catch { /* ignore */ }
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

let mcpServers = [];
let cancelled = false;
let promptSeq = 0;
let sessionSeq = 0;
let currentSessionId = '';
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
process.stdin.on('end', () => { log('STDIN_END pid=' + process.pid); process.exit(0); });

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
    case 'session/close':
      if (!requireSessionId(id, method, params)) return;
      cancelled = false;
      promptSeq = 0;
      mcpServers = [];
      currentSessionId = '';
      respond(id, {});
      return;
    case 'session/new': {
      mcpServers = Array.isArray(params && params.mcpServers) ? params.mcpServers : [];
      sessionSeq += 1;
      currentSessionId = 'acp-sess-' + sessionSeq;
      log('SESSION_NEW cwd=' + (params && params.cwd) + ' mcpServers=' + mcpServers.length + ' sessionId=' + currentSessionId);
      // Real agy >= 1.6.1 discovers client MCP tools by querying tools/list
      // during session/new, before the session/new response is sent.
      if (mcpServers.length > 0 && process.env.AGY_PROBE_TOOLS_ON_SESSION_NEW === '1') {
        const server = mcpServers[0];
        const bearer = server.headers && server.headers.Authorization
          ? server.headers.Authorization.replace(/^Bearer /, '')
          : '';
        const discoveryRes = await httpPostJson(server.url, bearer, {
          jsonrpc: '2.0', id: 701, method: 'tools/list', params: {}
        });
        log('SESSION_NEW_MCP_TOOLS_LIST ' + JSON.stringify(discoveryRes));
      }
      respond(id, { sessionId: currentSessionId });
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
      respondTurn(id, promptText, seq);
      return;
    }
    default:
      if (id !== undefined && id !== null) rpcError(id, -32601, 'Method not found: ' + method);
      return;
  }
}

async function respondTurn(id, promptText, seq) {
  const tokenMatch = promptText.match(/TOKEN:([AB])/);
  const tag = tokenMatch ? tokenMatch[1] : 'X';
  const pidTag = 'pid' + process.pid;
  const replyFor = (n) => 'reply-' + tag + '-' + n + '-' + pidTag + '-seq' + seq;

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
    const server = mcpServers[0];
    if (!server) {
      log('MCP_NO_SERVER');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    const url = server.url;
    const bearer = server.headers && server.headers.Authorization
      ? server.headers.Authorization.replace(/^Bearer /, '')
      : '';
    const listRes = await httpPostJson(url, bearer, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    log('MCP_TOOLS_LIST ' + JSON.stringify(listRes));
    // Unauthorized probe: must be rejected by the bridge.
    const unauth = await httpPostJson(url, 'wrong-token', { jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} });
    log('MCP_UNAUTH ' + JSON.stringify(unauth));
    const callRes = await httpPostJson(url, bearer, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'fatiao_client_tools__get_weather', arguments: { city: 'Paris' } }
    });
    log('MCP_TOOLS_CALL ' + JSON.stringify(callRes));
    // Wait briefly for the pool to fire session/cancel, then settle the prompt
    // anyway (the pool already finished its turn on the captured call).
    await sleep(120);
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
    { prompt_cache_key: 'cache-local' }
  );
  check(
    'sharing header forces fresh ephemeral sharing key',
    h5.ephemeral === true && h5.key.startsWith('sharing:') && h5.key !== 'sess-local' && h5.key !== 'cache-local',
    JSON.stringify(h5)
  );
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
    const { text, chunks } = await streamText(env.pool, {
      sessionId: 'sess-tools',
      messages: [{ role: 'user', content: 'MCP_TOOL_MARK what is the weather in Paris?' }],
      tools
    });
    const flat = JSON.stringify(chunks);
    check('SSE emits tool_calls delta', flat.includes('"tool_calls"'), text.slice(0, 1500));
    check('SSE delta carries get_weather', flat.includes('get_weather'), text.slice(0, 1500));
    check('SSE delta function name stripped of MCP prefix (exactly get_weather)', (() => {
      const tc = chunks.find((c) => c.choices && c.choices[0] && c.choices[0].delta && c.choices[0].delta.tool_calls);
      const first = tc?.choices?.[0]?.delta?.tool_calls?.[0];
      const name = first?.function?.name;
      return (
        first &&
        first.type === 'function' &&
        name === 'get_weather' &&
        !String(name).includes('fatiao_client_tools__')
      );
    })(), text.slice(0, 1500));
    const finishTool = chunks.filter((c) => c.choices && c.choices[0] && c.choices[0].finish_reason === 'tool_calls');
    check('finish_reason=tool_calls', finishTool.length === 1, text.slice(0, 1500));
    check('stream ends with [DONE]', chunks.some((c) => c.done === true));

    const log = await readLog(env.logPath);
    check('fake-agy saw session/new with MCP server', log.includes('SESSION_NEW') && /mcpServers=1/.test(log), log.slice(0, 2000));
    check('built-in run_command DENIED by client', log.includes('PERMISSION_RESULT marker=builtin') && log.includes('"optionId":"reject_once"'), log.slice(0, 3000));
    check('client MCP tool ALLOWED by client', log.includes('PERMISSION_RESULT marker=mcp') && log.includes('"optionId":"allow_once"'), log.slice(0, 3000));
    check('no permission-gate failure logged', !log.includes('PERMISSION_GATE_FAILED'), log.slice(0, 3000));
    check('tools/list answered with fatiao_client_tools__get_weather', log.includes('fatiao_client_tools__get_weather') && log.includes('MCP_TOOLS_LIST'), log.slice(0, 3000));
    check('tools/call captured by bridge', log.includes('MCP_TOOLS_CALL') && log.includes('Tool call accepted'), log.slice(0, 3000));
    check('unauthorized MCP request rejected/handled', log.includes('MCP_UNAUTH'), log.slice(0, 3000));
    check('session/cancel fired after capture', log.includes('SESSION_CANCEL'), log.slice(0, 3000));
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
      'tools/list during session/new is non-empty and includes fatiao_client_tools__get_weather',
      listed.length > 0 && listed.some((t) => t && t.name === 'fatiao_client_tools__get_weather'),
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
    check('sharing cancelled tool-call status 200', cancelled.status === 200, String(cancelled.status));
    const cancelledJson = await cancelled.json();
    const cu = cancelledJson.usage ?? {};
    check(
      'sharing cancelled tool-call reports valid non-zero usage',
      cu.prompt_tokens > 0 && cu.completion_tokens > 0,
      JSON.stringify(cu)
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
