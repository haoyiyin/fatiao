#!/usr/bin/env node
/**
 * acpP1Capabilities.selfcheck — Wave-2 integration gate for Warm Spare process
 * adoption, idle donor in-place reuse, tail-incremental parkRebase +
 * holder_alive safety, orchestrator plan-mode gating, and scoped Gemini media
 * attachment staging.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/acp/acpP1Capabilities.selfcheck.mjs
 *
 * Pure Node (zero Electron). Spawns a real temp Node fake-`agy` speaking
 * line-delimited ACP JSON-RPC 2.0 on stdio and drives the real pool through
 * `createAcpSessionPool`. Every temp directory and child process is cleaned up
 * in `finally` blocks.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAcpSessionPool } from './acpSessionPool.ts';
import { computeRebaseRequestDigest } from './acpRebase.ts';
import { ACP_PARKED_SESSIONS_FILENAME } from './acpParkedStore.ts';

const FAKE_AGY_SCRIPT = String.raw`
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import process from 'node:process';

const args = process.argv.slice(2);
const logIdx = args.indexOf('--log-file');
const agyLogPath = logIdx >= 0 && typeof args[logIdx + 1] === 'string' ? args[logIdx + 1] : '';
const envLog = process.env.AGY_LOG || '';
function log(line) {
  if (!envLog) return;
  try { appendFileSync(envLog, line + '\n'); } catch {}
}
function agyLog(line) {
  if (!agyLogPath) return;
  try { appendFileSync(agyLogPath, line + '\n'); } catch {}
}
log('BOOT pid=' + process.pid);

let sessionSeq = 0;
let currentSid = '';
let promptSeq = 0;
let nextPermId = 9000;
const pendingPerms = new Map();

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && msg.id !== null && !msg.method && pendingPerms.has(msg.id)) {
    const resolve = pendingPerms.get(msg.id);
    pendingPerms.delete(msg.id);
    resolve(msg.result && msg.result.outcome ? msg.result.outcome : {});
    return;
  }
  if (msg.method) {
    void handleRpc(msg).catch((err) => log('ERR ' + String(err)));
  }
});
rl.on('close', () => process.exit(0));

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function respond(id, result) { if (id !== undefined && id !== null) send({ jsonrpc: '2.0', id, result }); }
function rpcError(id, code, message) { if (id !== undefined && id !== null) send({ jsonrpc: '2.0', id, error: { code, message } }); }
function update(sessionUpdate, content) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: currentSid, update: { sessionUpdate, content: { type: 'text', text: content } } } });
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function askPermission(tag, toolCall) {
  return new Promise((resolve) => {
    const id = nextPermId++;
    pendingPerms.set(id, resolve);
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
  });
}
function allowOf(outcome) {
  return !!(outcome && outcome.outcome === 'selected' && String(outcome.optionId || '').includes('allow'));
}
async function askAndLog(tag, toolCall) {
  const out = await askPermission(tag, toolCall);
  const allow = allowOf(out);
  log('PERMISSION tag=' + tag + ' allow=' + allow + ' outcome=' + JSON.stringify(out));
  return allow;
}

async function handleRpc(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    log('RPC pid=' + process.pid + ' method=initialize');
    const caps = {};
    if (process.env.AGY_SESSION_RESUME !== '0') caps.sessionCapabilities = { resume: true };
    if (process.env.AGY_IMAGE_PROMPT === '1') caps.promptCapabilities = { image: true };
    respond(id, { protocolVersion: 1, agentCapabilities: caps, agentInfo: { name: 'fake-agy', version: '1.6.4' } });
    return;
  }
  if (method === 'session/new') {
    sessionSeq += 1;
    currentSid = 'acp-sess-' + process.pid + '-' + sessionSeq;
    log('RPC pid=' + process.pid + ' method=session/new sid=' + currentSid + ' cwd=' + String(params && params.cwd ? params.cwd : ''));
    respond(id, { sessionId: currentSid });
    return;
  }
  if (method === 'session/resume') {
    const sid = String(params && params.sessionId ? params.sessionId : '');
    log('RPC pid=' + process.pid + ' method=session/resume sid=' + sid + ' cwd=' + String(params && params.cwd ? params.cwd : ''));
    if (process.env.AGY_SESSION_RESUME_FAIL === '1') {
      rpcError(id, -32000, 'resume failed');
      return;
    }
    currentSid = sid || ('acp-resumed-' + process.pid);
    respond(id, { sessionId: currentSid });
    return;
  }
  if (method === 'session/close') {
    log('RPC pid=' + process.pid + ' method=session/close sid=' + String(params && params.sessionId ? params.sessionId : ''));
    respond(id, {});
    return;
  }
  if (method === 'session/cancel') {
    log('RPC pid=' + process.pid + ' method=session/cancel');
    return;
  }
  if (method === 'session/set_config_option' || method === 'session/set_model') {
    log('RPC pid=' + process.pid + ' method=' + method);
    respond(id, method === 'session/set_config_option' ? { configOptions: [] } : {});
    return;
  }
  if (method === 'session/prompt') {
    const texts = Array.isArray(params && params.prompt)
      ? params.prompt.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n')
      : '';
    promptSeq += 1;
    log('PROMPT pid=' + process.pid + ' sid=' + currentSid + ' text=' + JSON.stringify(texts));
    await handlePrompt(id, texts);
    return;
  }
  rpcError(id, -32601, 'Method not found: ' + method);
}

async function handlePrompt(id, text) {
  if (text.includes('ORCH_PERMISSION_MARK')) {
    const enter = await askAndLog('enter_plan_mode', { name: 'enter_plan_mode', title: 'Run enter_plan_mode' });
    const exit = await askAndLog('exit_plan_mode', { name: 'exit_plan_mode', title: 'Run exit_plan_mode' });
    const run = await askAndLog('run_command', { name: 'run_command', title: 'run_command' });
    const read = await askAndLog('read_file', { name: 'read_file', title: 'read_file' });
    update('agent_message_chunk', 'ORCH_PERMS enter=' + enter + ' exit=' + exit + ' run=' + run + ' read=' + read);
    respond(id, { stopReason: 'end_turn' });
    return;
  }
  if (text.includes('MEDIA_PERMISSION_MARK')) {
    const matches = [...text.matchAll(/(\/[^\s\]]*?attachments\/[0-9a-f]{64}\.(?:pdf|wav))/g)].map((m) => m[1]);
    const unique = [...new Set(matches)];
    const pdfPath = unique.find((p) => p.endsWith('.pdf')) || '';
    const wavPath = unique.find((p) => p.endsWith('.wav')) || '';
    const sibMatch = text.match(/SIB=([^\s\]]+)/);
    const sib = sibMatch ? sibMatch[1] : '';
    const pdf = pdfPath ? await askAndLog('pdf', { name: 'read_file', rawInput: { Path: pdfPath } }) : false;
    const wav = wavPath ? await askAndLog('wav', { name: 'read_file', rawInput: { Path: wavPath } }) : false;
    const etc = await askAndLog('etc', { name: 'read_file', rawInput: { Path: '/etc/hosts' } });
    const sibling = sib ? await askAndLog('sibling', { name: 'read_file', rawInput: { Path: sib } }) : false;
    update('agent_message_chunk', 'MEDIA_PERMS pdf=' + pdf + ' wav=' + wav + ' etc=' + etc + ' sibling=' + sibling);
    respond(id, { stopReason: 'end_turn' });
    return;
  }
  if (text.includes('CLAUDE_MEDIA_MARK')) {
    const fakeAttachment = process.cwd() + '/attachments/' + 'a'.repeat(64) + '.pdf';
    const allowed = await askAndLog('claude_att', { name: 'read_file', rawInput: { Path: fakeAttachment } });
    update('agent_message_chunk', 'CLAUDE_PERMS read=' + allowed);
    respond(id, { stopReason: 'end_turn' });
    return;
  }
  if (text.includes('WRITE_LOG_NOISE_MARK')) {
    agyLog('I1226 03:19:39.000000 1 machine_generate.go:599] Run: attempt 1 failed (transport error (ResourceExhausted, HTTP 429): Resource has been exhausted)');
    agyLog("Failed to preload the session's MCP servers");
    agyLog('I1226 03:19:39.000001 1 machine_generate.go:599] Run: attempt 2 failed (transport error (ResourceExhausted, HTTP 429): Resource has been exhausted)');
  }
  update('agent_message_chunk', 'reply-' + process.pid + '-' + promptSeq);
  respond(id, { stopReason: 'end_turn' });
}
`;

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
function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}
function digestMessage(msg) {
  const role = typeof msg?.role === 'string' ? msg.role : '';
  const name = typeof msg?.name === 'string' ? msg.name : '';
  const toolCallId = typeof msg?.tool_call_id === 'string' ? msg.tool_call_id : '';
  const toolCalls = msg?.tool_calls ? JSON.stringify(msg.tool_calls) : '';
  const content = typeof msg?.content === 'string' ? msg.content : '';
  return sha256Hex(JSON.stringify({ role, name, toolCallId, toolCalls, content, images: [] }));
}
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}
async function waitFor(predicate, timeoutMs = 5000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(stepMs);
  }
  return await predicate();
}
async function exists(path) {
  try {
    await statSync(path);
    return true;
  } catch {
    return false;
  }
}

async function makePool(label, extra = {}, beforePool) {
  const dir = await mkdtemp(join(tmpdir(), `fatiao-p1-${label}-`));
  const dataRoot = join(dir, 'data');
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const fakeAgyPath = join(dir, 'fake-agy.mjs');
  const logPath = join(dir, 'agy.log');
  await writeFile(fakeAgyPath, FAKE_AGY_SCRIPT, 'utf8');
  process.env.AGY_LOG = logPath;
  if (beforePool) await beforePool(dataRoot);
  const spawnFn = (_cmd, args, spawnOpts) => {
    const logIdx = args.indexOf('--log-file');
    const logFilePath = logIdx >= 0 ? args[logIdx + 1] : '';
    return nodeSpawn(process.execPath, [fakeAgyPath, '--log-file', logFilePath], spawnOpts);
  };
  const pool = createAcpSessionPool({
    dataRoot,
    resolveBinary: async () => process.execPath,
    spawnFn,
    ...extra
  });
  pool.__dataRoot = dataRoot;
  return {
    dir,
    dataRoot,
    logPath,
    pool,
    async readLog() {
      try {
        return await readFile(logPath, 'utf8');
      } catch {
        return '';
      }
    },
    async cleanup() {
      await pool.disposeAll().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

async function callTurn(pool, opts) {
  const headers = { 'content-type': 'application/json' };
  if (opts.sessionId) headers['x-fatiao-session-id'] = opts.sessionId;
  if (opts.sharing) headers['x-fatiao-sharing'] = '1';
  if (opts.headers) Object.assign(headers, opts.headers);
  const body = {
    model: opts.model ?? 'gemini-4-neon-high',
    stream: false,
    messages: opts.messages
  };
  if (opts.tools) body.tools = opts.tools;
  if (opts.cacheKey) body.prompt_cache_key = opts.cacheKey;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('selfcheck request timeout')), 25000);
  timer.unref?.();
  try {
    const res = await pool.handleChatCompletions(
      { dataRoot: pool.__dataRoot, signal: ac.signal },
      { method: 'POST', path: '/chat/completions', headers, body: new TextEncoder().encode(JSON.stringify(body)) }
    );
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { res, text, json };
  } finally {
    clearTimeout(timer);
  }
}

function replyText(result) {
  return result?.json?.choices?.[0]?.message?.content ?? result?.text ?? '';
}

function bootPids(log) {
  const pids = new Set();
  for (const line of log.split('\n')) {
    if (!line.startsWith('BOOT ')) continue;
    const m = line.match(/pid=(\d+)/);
    if (m) pids.add(m[1]);
  }
  return [...pids];
}

function linesForPid(log, pid, needle) {
  return log.split('\n').filter((line) => line.includes(`pid=${pid} `) && (!needle || line.includes(needle)));
}

function makeMediaInput() {
  const pdfBytes = Buffer.from('%PDF-1.4\nfake pdf payload for staging gate\n');
  const wavBytes = Buffer.from('RIFFxxxxWAVEfake-audio-payload');
  const mediaMessage = {
    role: 'user',
    content: [
      { type: 'text', text: 'MEDIA_PERMISSION_MARK SIB=__SIBLING__' },
      {
        type: 'document',
        title: 'doc.pdf',
        source: { type: 'base64', media_type: 'application/pdf', data: pdfBytes.toString('base64') }
      },
      {
        type: 'input_audio',
        input_audio: { data: wavBytes.toString('base64'), format: 'wav' }
      }
    ]
  };
  return {
    pdfBytes,
    wavBytes,
    mediaMessage,
    pdfSha: createHash('sha256').update(pdfBytes).digest('hex'),
    wavSha: createHash('sha256').update(wavBytes).digest('hex')
  };
}

// ---------------------------------------------------------------------------
async function testWarmSparePool() {
  section('1. Warm Spare pool: initialize-only spare, adoption, disable, dispose');
  process.env.AGY_SESSION_RESUME = '1';
  process.env.AGY_IMAGE_PROMPT = '1';
  delete process.env.FATIAO_ACP_SPARE;

  const env = await makePool('spare', { maxSpares: 1, maxProcesses: 4 });
  try {
    const r1 = await callTurn(env.pool, {
      sessionId: 'sess-1',
      messages: [{ role: 'user', content: 'Reply HI session one' }]
    });
    check('1 sess-1 turn answered 200', r1.res.status === 200 && replyText(r1).includes('reply-'), r1.text.slice(0, 300));
    const entry1 = env.pool.sessions.get('sess-1');
    const pid1 = entry1?.client.pid;
    check('1 sess-1 spawned process', typeof pid1 === 'number' && pid1 > 0, String(pid1));

    const warmed = await waitFor(async () => {
      if (env.pool.stats().spares !== 1) return false;
      const log = await env.readLog();
      const pids = bootPids(log);
      let idleSpare = 0;
      for (const pid of pids) {
        if (Number(pid) === pid1) continue;
        const initCount = linesForPid(log, pid, 'method=initialize').length;
        const newCount = linesForPid(log, pid, 'method=session/new').length;
        const resumeCount = linesForPid(log, pid, 'method=session/resume').length;
        const promptCount = linesForPid(log, pid, 'PROMPT pid=').length;
        if (initCount === 1 && newCount === 0 && resumeCount === 0 && promptCount === 0) idleSpare += 1;
      }
      return idleSpare === 1;
    }, 5000);
    check('1 stats().spares reaches 1 with an initialize-only background spare', warmed, JSON.stringify(env.pool.stats()));

    const logBefore = await env.readLog();
    const sparePid = bootPids(logBefore).find((pid) => Number(pid) !== pid1);
    check('1 distinct spare process exists', Boolean(sparePid) && Number(sparePid) !== pid1, String(sparePid));
    const spareInit = sparePid ? linesForPid(logBefore, sparePid, 'method=initialize') : [];
    const spareNew = sparePid ? linesForPid(logBefore, sparePid, 'method=session/new') : [];
    check('1 spare ran initialize only (zero session/new)', spareInit.length === 1 && spareNew.length === 0, JSON.stringify({ spareInit, spareNew }));
    let spareDirs = [];
    try { spareDirs = await readdir(join(env.dataRoot, 'acp-spares')); } catch { spareDirs = []; }
    check('1 exactly one neutral spare dir exists before adoption', spareDirs.length === 1, JSON.stringify(spareDirs));

    const r2 = await callTurn(env.pool, {
      sessionId: 'sess-2',
      messages: [{ role: 'user', content: 'Reply HI session two' }]
    });
    check('1 sess-2 turn answered 200', r2.res.status === 200 && replyText(r2).includes('reply-'), r2.text.slice(0, 300));
    const entry2 = env.pool.sessions.get('sess-2');
    check(
      '1 sess-2 adopted spare exact PID',
      Boolean(entry2) && String(entry2.client.pid) === sparePid,
      JSON.stringify({ got: entry2?.client.pid, sparePid })
    );
    const logAfter = await env.readLog();
    const spareInitAfter = linesForPid(logAfter, sparePid, 'method=initialize');
    const spareNewAfter = linesForPid(logAfter, sparePid, 'method=session/new');
    check(
      '1 adopted spare did NOT re-run initialize',
      spareInitAfter.length === 1,
      JSON.stringify(spareInitAfter)
    );
    check(
      '1 adopted spare ran session/new with sess-2 cwd',
      spareNewAfter.length === 1 &&
        spareNewAfter[0].includes(`cwd=${entry2?.cwd}`) &&
        Number(env.pool.sessions.get('sess-1')?.client.pid) === pid1,
      JSON.stringify({ spareNewAfter, cwd: entry2?.cwd })
    );
    const adoptedSpareDir = spareDirs[0];
    const spareCleaned = await waitFor(async () => {
      return !existsSync(join(env.dataRoot, 'acp-spares', adoptedSpareDir));
    }, 2000);
    check('1 adopted spare neutral dir cleaned after adoption', spareCleaned, String(adoptedSpareDir));
  } finally {
    await env.cleanup();
  }

  process.env.FATIAO_ACP_SPARE = '0';
  const envDisabled = await makePool('spare-disabled', { maxSpares: 1, maxProcesses: 4 });
  try {
    const r = await callTurn(envDisabled.pool, {
      sessionId: 'sess-disabled',
      messages: [{ role: 'user', content: 'Reply HI disabled spare' }]
    });
    check('1 FATIAO_ACP_SPARE=0 still answers turn', r.res.status === 200 && replyText(r).includes('reply-'));
    await sleep(180);
    check('1 FATIAO_ACP_SPARE=0 keeps stats().spares at 0', envDisabled.pool.stats().spares === 0, JSON.stringify(envDisabled.pool.stats()));
    const log = await envDisabled.readLog();
    check('1 FATIAO_ACP_SPARE=0 spawns no spare process', bootPids(log).length === 1, JSON.stringify(bootPids(log)));
  } finally {
    await envDisabled.cleanup();
    delete process.env.FATIAO_ACP_SPARE;
  }

  const envDispose = await makePool('spare-dispose', { maxSpares: 1, maxProcesses: 4 });
  try {
    await callTurn(envDispose.pool, {
      sessionId: 'sess-dispose',
      messages: [{ role: 'user', content: 'Reply HI dispose spare' }]
    });
    let sparePid = null;
    const warmed = await waitFor(async () => {
      if (envDispose.pool.stats().spares !== 1) return false;
      const log = await envDispose.readLog();
      const activePid = String(envDispose.pool.sessions.get('sess-dispose')?.client.pid);
      sparePid = bootPids(log).find((pid) => pid !== activePid) ?? null;
      return Boolean(sparePid);
    }, 5000);
    check('1 dispose scenario spare warmed', warmed && Boolean(sparePid), JSON.stringify({ warmed, sparePid }));
    await envDispose.pool.disposeAll();
    const closed = await waitFor(() => !isProcessAlive(Number(sparePid)), 3000);
    check('1 disposeAll closes spare process cleanly', closed);
    let leftover = [];
    try { leftover = await readdir(join(envDispose.dataRoot, 'acp-spares')); } catch { leftover = []; }
    check('1 disposeAll leaves zero dirs under acp-spares', leftover.length === 0, JSON.stringify(leftover));
  } finally {
    await envDispose.cleanup();
  }
}

// ---------------------------------------------------------------------------
async function testIdleDonorReuse() {
  section('2. Idle donor in-place process reuse + local-first + resume + log offsets');
  process.env.AGY_SESSION_RESUME = '1';

  const env = await makePool('idle-basic', { maxProcesses: 4, reuseIdleMs: 50, maxSpares: 0 });
  try {
    const r1 = await callTurn(env.pool, {
      sessionId: 'idle-1',
      messages: [{ role: 'user', content: 'first idle turn' }]
    });
    check('2 idle-1 turned 200', r1.res.status === 200 && replyText(r1).includes('reply-'));
    const entry1 = env.pool.sessions.get('idle-1');
    const pid1 = entry1?.client.pid;
    const sid1 = entry1?.acpSessionId;
    const cwd1 = entry1?.cwd;
    await sleep(80);
    const r2 = await callTurn(env.pool, {
      sessionId: 'idle-2',
      messages: [{ role: 'user', content: 'second idle turn' }]
    });
    check('2 idle-2 turned 200', r2.res.status === 200 && replyText(r2).includes('reply-'));
    const entry2 = env.pool.sessions.get('idle-2');
    check(
      '2 idle-2 reuses idle-1 exact PID without spawning new process',
      Boolean(entry2) && entry2.client.pid === pid1 && entry2.cwd !== cwd1,
      JSON.stringify({ pid1, pid2: entry2?.client.pid, cwd1, cwd2: entry2?.cwd })
    );
    const log = await env.readLog();
    check(
      '2 reuse calls session/close(sid1) + session/new(cwd2) on same PID',
      linesForPid(log, String(pid1), `method=session/close sid=${sid1}`).length === 1 &&
        linesForPid(log, String(pid1), `method=session/new`).length === 2 &&
        linesForPid(log, String(pid1), 'method=initialize').length === 1,
      log.slice(0, 2500)
    );
    check('2 donor reuse spawned zero extra processes', bootPids(log).length === 1, JSON.stringify(bootPids(log)));
  } finally {
    await env.cleanup();
  }

  const envIso = await makePool('idle-isolation', { maxProcesses: 4, reuseIdleMs: 50, maxSpares: 0 });
  try {
    await callTurn(envIso.pool, {
      sessionId: 'local-donor',
      messages: [{ role: 'user', content: 'local donor turn' }]
    });
    const localEntry = envIso.pool.sessions.get('local-donor');
    const localPid = localEntry?.client.pid;
    await sleep(80);
    const sharingRes = await callTurn(envIso.pool, {
      sharing: true,
      cacheKey: 'share-cache-key',
      messages: [{ role: 'user', content: 'sharing request must not steal local' }]
    });
    check('2 sharing request answered 200', sharingRes.res.status === 200 && replyText(sharingRes).includes('reply-'));
    const sharingEntry = [...envIso.pool.sessions.values()].find((e) => e.origin === 'sharing');
    check(
      '2 sharing request does NOT reuse idle local donor',
      Boolean(sharingEntry) &&
        sharingEntry.client.pid !== localPid &&
        envIso.pool.sessions.has('local-donor') &&
        !localEntry.client.isClosed,
      JSON.stringify({ localPid, sharingPid: sharingEntry?.client.pid, keys: [...envIso.pool.sessions.keys()] })
    );
  } finally {
    await envIso.cleanup();
  }

  const envResume = await makePool('idle-resume', { maxProcesses: 1, reuseIdleMs: 30, maxSpares: 0, resumeTtlMs: 60000 });
  try {
    process.env.AGY_SESSION_RESUME = '1';
    const r1 = await callTurn(envResume.pool, {
      sessionId: 'res-key',
      messages: [{ role: 'user', content: 'resume base turn U1' }]
    });
    check('2 resume base answered', r1.res.status === 200 && replyText(r1).includes('reply-'));
    const resEntry = envResume.pool.sessions.get('res-key');
    const resPid = resEntry?.client.pid;
    const resSid = resEntry?.acpSessionId;
    const resCwd = resEntry?.cwd;

    const donor = await callTurn(envResume.pool, {
      sessionId: 'donor-key',
      messages: [{ role: 'user', content: 'donor takes over at capacity' }]
    });
    check('2 at-capacity donor turn answered', donor.res.status === 200 && replyText(donor).includes('reply-'));
    const donorEntry = envResume.pool.sessions.get('donor-key');
    check('2 at-capacity request adopted idle donor PID', donorEntry?.client.pid === resPid, JSON.stringify({ resPid, donorPid: donorEntry?.client.pid }));
    await sleep(60);

    const resumeRes = await callTurn(envResume.pool, {
      sessionId: 'res-key',
      messages: [
        { role: 'user', content: 'resume base turn U1' },
        { role: 'assistant', content: 'old reply' },
        { role: 'user', content: 'resume follow-up U2' }
      ]
    });
    check('2 resumed follow-up answered 200', resumeRes.res.status === 200 && replyText(resumeRes).includes('reply-'), resumeRes.text.slice(0, 400));
    const resumedEntry = envResume.pool.sessions.get('res-key');
    const log = await envResume.readLog();
    check(
      '2 session/resume does NOT reuse idle donor process',
      Boolean(resumedEntry) &&
        resumedEntry.client.pid !== resPid &&
        resumedEntry.cwd === resCwd &&
        linesForPid(log, String(resumedEntry.client.pid), `method=session/resume sid=${resSid} cwd=${resCwd}`).length === 1,
      JSON.stringify({ resPid, newPid: resumedEntry?.client.pid, resSid, resCwd, log: log.slice(0, 3500) })
    );
  } finally {
    await envResume.cleanup();
  }

  const envLog = await makePool('idle-log-offset', { maxProcesses: 4, reuseIdleMs: 30, maxSpares: 0, rateLimitPollIntervalMs: 10000 });
  try {
    const r1 = await callTurn(envLog.pool, {
      sessionId: 'log-1',
      messages: [{ role: 'user', content: 'WRITE_LOG_NOISE_MARK first turn' }]
    });
    check('2 log-noise first turn answered', r1.res.status === 200 && replyText(r1).includes('reply-'));
    const entry1 = envLog.pool.sessions.get('log-1');
    const logPath1 = entry1?.logFilePath;
    const noiseSize = statSync(logPath1).size;
    const noiseText = readFileSync(logPath1, 'utf8');
    check(
      '2 first turn wrote stale 429/preload noise to donor log',
      noiseText.includes('HTTP 429') && noiseText.includes("Failed to preload the session's MCP servers"),
      noiseText
    );
    await sleep(60);
    const r2 = await callTurn(envLog.pool, {
      sessionId: 'log-2',
      messages: [{ role: 'user', content: 'clean adopting turn after idle' }]
    });
    check('2 adopting turn answered 200 with no false 429/preload failure', r2.res.status === 200 && replyText(r2).includes('reply-'), r2.text.slice(0, 500));
    const entry2 = envLog.pool.sessions.get('log-2');
    check(
      '2 adopting entry keeps donor log file and advances offsets past stale noise',
      Boolean(entry2) &&
        entry2.client.pid === entry1.client.pid &&
        entry2.logFilePath === logPath1 &&
        entry2.logReadOffset >= noiseSize &&
        entry2.sessionMcpLogOffset >= noiseSize,
      JSON.stringify({ logPath1, gotLog: entry2?.logFilePath, noiseSize, readOffset: entry2?.logReadOffset, mcpOffset: entry2?.sessionMcpLogOffset })
    );
  } finally {
    await envLog.cleanup();
  }
}

// ---------------------------------------------------------------------------
async function testParkRebaseAndHolderAlive() {
  section('3. Tail-incremental parkRebase + holder_alive safety');
  process.env.AGY_SESSION_RESUME = '1';
  const extra = { model: 'gemini-4-neon-high' };

  const env = await makePool('rebase-tail', { resumeTtlMs: 60000, maxProcesses: 4, maxSpares: 0 });
  try {
    const u1 = { role: 'user', content: 'UNIQUE_U1_TOKEN shared start' };
    const a1 = { role: 'assistant', content: 'ASSIST_A1_VALUE' };
    const u2 = { role: 'user', content: 'DROPPED_U2_TOKEN' };
    const r1 = await callTurn(env.pool, { sessionId: 'rebase-A', model: extra.model, messages: [u1] });
    check('3 warm base turn1 answered', r1.res.status === 200 && replyText(r1).includes('reply-'));
    const r2 = await callTurn(env.pool, {
      sessionId: 'rebase-A',
      model: extra.model,
      messages: [u1, a1, u2]
    });
    check('3 warm turn2 answered', r2.res.status === 200 && replyText(r2).includes('reply-'));
    const before = env.pool.sessions.get('rebase-A');
    const oldPid = before?.client.pid;
    const oldSid = before?.acpSessionId;
    const oldCwd = before?.cwd;
    const logBefore = await env.readLog();
    const newCountBefore = (logBefore.match(/method=session\/new/g) ?? []).length;

    const r3 = await callTurn(env.pool, {
      sessionId: 'rebase-A',
      model: extra.model,
      messages: [u1, a1, { role: 'user', content: 'U2_EDITED_TOKEN' }]
    });
    check('3 diverged tail turn answered 200', r3.res.status === 200 && replyText(r3).includes('reply-'), r3.text.slice(0, 500));
    const after = env.pool.sessions.get('rebase-A');
    const log = await env.readLog();
    const resumeLines = log.split('\n').filter((l) => l.includes('method=session/resume'));
    const lastPrompt = log.split('\n').filter((l) => l.startsWith('PROMPT ')).map((l) => l.slice(l.indexOf(' text=') + 6)).at(-1) ?? '';
    check(
      '3 parkRebase closes old holder and resumes sid on new process with zero new session/new',
      Boolean(after) &&
        after.client.pid !== oldPid &&
        after.cwd === oldCwd &&
        (log.match(/method=session\/new/g) ?? []).length === newCountBefore &&
        resumeLines.length === 1 &&
        resumeLines[0].includes(`sid=${oldSid}`) &&
        resumeLines[0].includes(`cwd=${oldCwd}`),
      JSON.stringify({ oldPid, newPid: after?.client.pid, oldSid, oldCwd, newCountBefore, resumeLines })
    );
    let promptText = '';
    try { promptText = JSON.parse(lastPrompt); } catch { promptText = lastPrompt; }
    check(
      '3 rebased prompt is anchor note + only u2_edited (no full replay)',
      promptText.includes('Everything in this session after') &&
        promptText.includes('U2_EDITED_TOKEN') &&
        !promptText.includes('UNIQUE_U1_TOKEN') &&
        !promptText.includes('DROPPED_U2_TOKEN'),
      promptText.slice(0, 1200)
    );
  } finally {
    await env.cleanup();
  }

  const envMid = await makePool('rebase-intermediate', { resumeTtlMs: 60000, maxProcesses: 4, maxSpares: 0 });
  try {
    const u1 = { role: 'user', content: 'MID_U1_TOKEN shared' };
    const a1 = { role: 'assistant', content: 'MID_A1_VALUE' };
    const u2 = { role: 'user', content: 'MID_ORIGINAL_U2' };
    await callTurn(envMid.pool, { sessionId: 'rebase-B', messages: [u1] });
    await callTurn(envMid.pool, { sessionId: 'rebase-B', messages: [u1, a1, u2] });
    const r = await callTurn(envMid.pool, {
      sessionId: 'rebase-B',
      messages: [
        u1,
        a1,
        { role: 'user', content: 'MID_ALT_U2_TOKEN' },
        { role: 'assistant', content: 'MID_ALT_A2_TOKEN' },
        { role: 'user', content: 'MID_CURRENT_U3_TOKEN' }
      ]
    });
    check('3 intermediate tail divergence answered 200', r.res.status === 200 && replyText(r).includes('reply-'));
    const log = await envMid.readLog();
    const lastPrompt = log.split('\n').filter((l) => l.startsWith('PROMPT ')).map((l) => l.slice(l.indexOf(' text=') + 6)).at(-1) ?? '';
    let promptText = '';
    try { promptText = JSON.parse(lastPrompt); } catch { promptText = lastPrompt; }
    check(
      '3 intermediate divergence replays only <conversation_history> tail + <current_turn>',
      promptText.includes('Everything in this session after') &&
        promptText.includes('<conversation_history>') &&
        promptText.includes('MID_ALT_U2_TOKEN') &&
        promptText.includes('MID_ALT_A2_TOKEN') &&
        promptText.includes('<current_turn>') &&
        promptText.includes('MID_CURRENT_U3_TOKEN') &&
        !promptText.includes('MID_U1_TOKEN') &&
        !promptText.includes('MID_ORIGINAL_U2'),
      promptText.slice(0, 1600)
    );
  } finally {
    await envMid.cleanup();
  }

  const envBig = await makePool('rebase-oversize', { resumeTtlMs: 60000, maxProcesses: 4, maxSpares: 0, rebaseTailMaxBytes: 256 });
  try {
    const u1 = { role: 'user', content: 'BIG_U1_TOKEN shared' };
    const a1 = { role: 'assistant', content: 'BIG_A1_VALUE' };
    const u2 = { role: 'user', content: 'BIG_ORIGINAL_U2' };
    await callTurn(envBig.pool, { sessionId: 'rebase-big', messages: [u1] });
    await callTurn(envBig.pool, { sessionId: 'rebase-big', messages: [u1, a1, u2] });
    const huge = 'X'.repeat(2048);
    const r = await callTurn(envBig.pool, {
      sessionId: 'rebase-big',
      messages: [
        u1,
        a1,
        { role: 'user', content: 'BIG_ALT_U2 ' + huge },
        { role: 'assistant', content: 'BIG_ALT_A2 ' + huge },
        { role: 'user', content: 'BIG_CURRENT_U3_TOKEN' }
      ]
    });
    check('3 oversized tail still answers 200', r.res.status === 200 && replyText(r).includes('reply-'));
    const log = await envBig.readLog();
    const resumeCount = log.split('\n').filter((l) => l.includes('method=session/resume')).length;
    const newCount = log.split('\n').filter((l) => l.includes('method=session/new')).length;
    const lastPrompt = log.split('\n').filter((l) => l.startsWith('PROMPT ')).map((l) => l.slice(l.indexOf(' text=') + 6)).at(-1) ?? '';
    let promptText = '';
    try { promptText = JSON.parse(lastPrompt); } catch { promptText = lastPrompt; }
    check(
      '3 oversized tail skips rebase and falls back to session/new full replay',
      resumeCount === 0 &&
        newCount === 2 &&
        promptText.includes('BIG_U1_TOKEN') &&
        promptText.includes('BIG_CURRENT_U3_TOKEN'),
      JSON.stringify({ resumeCount, newCount, promptHead: promptText.slice(0, 800) })
    );
  } finally {
    await envBig.cleanup();
  }

  const holderU1 = { role: 'user', content: 'HOLDER_U1_TOKEN' };
  const holderA1 = { role: 'assistant', content: 'HOLDER_A1_VALUE' };
  const holderU2 = { role: 'user', content: 'HOLDER_U2_NEW_TOKEN' };
  const incomingDigests = [holderU1, holderA1, holderU2].map(digestMessage);
  let holderCwd = '';
  const envHolder = await makePool('rebase-holder-alive', { resumeTtlMs: 60000, maxProcesses: 4, maxSpares: 0, rebaseHolderWaitMs: 120 }, async (dataRoot) => {
    holderCwd = join(dataRoot, 'holder-cwd');
    mkdirSync(holderCwd, { recursive: true, mode: 0o700 });
    const parkedRecord = {
      key: 'holder-live',
      baseKey: 'holder-live',
      acpSessionId: 's-live-holder',
      cwd: holderCwd,
      origin: 'local',
      sentMessageDigests: incomingDigests.slice(0, 2),
      currentSystemDigest: sha256Hex(''),
      currentToolsDigest: sha256Hex('[]'),
      parkedAt: Date.now(),
      holderPid: process.pid,
      rebase: true,
      rebaseBeyond: true,
      rebaseRequestDigest: computeRebaseRequestDigest(incomingDigests),
      rebaseRequestCount: incomingDigests.length,
      orchestratorMode: false,
      mediaMode: false
    };
    writeFileSync(
      join(dataRoot, ACP_PARKED_SESSIONS_FILENAME),
      JSON.stringify({ version: 1, sessions: [parkedRecord] }) + '\n',
      { encoding: 'utf8', mode: 0o600 }
    );
  });
  try {
    const started = Date.now();
    const r = await callTurn(envHolder.pool, {
      sessionId: 'holder-live',
      messages: [holderU1, holderA1, holderU2]
    });
    const elapsed = Date.now() - started;
    check('3 holder_alive request answered 200 via fallback', r.res.status === 200 && replyText(r).includes('reply-'), r.text.slice(0, 500));
    const log = await envHolder.readLog();
    const resumeCount = log.split('\n').filter((l) => l.includes('method=session/resume')).length;
    const newLine = log.split('\n').find((l) => l.includes('method=session/new')) ?? '';
    const lastPrompt = log.split('\n').filter((l) => l.startsWith('PROMPT ')).map((l) => l.slice(l.indexOf(' text=') + 6)).at(-1) ?? '';
    let promptText = '';
    try { promptText = JSON.parse(lastPrompt); } catch { promptText = lastPrompt; }
    check(
      '3 live holder blocks session/resume, waits, falls back to session/new full replay',
      resumeCount === 0 &&
        newLine.includes(`cwd=${holderCwd}`) &&
        elapsed >= 90 &&
        promptText.includes('HOLDER_U1_TOKEN') &&
        promptText.includes('HOLDER_U2_NEW_TOKEN'),
      JSON.stringify({ resumeCount, newLine, elapsed, promptHead: promptText.slice(0, 600) })
    );
  } finally {
    await envHolder.cleanup();
  }
}

// ---------------------------------------------------------------------------
async function testOrchestratorPlanMode() {
  section('4. Orchestrator plan-mode tool gating + model switch reopens');
  process.env.AGY_SESSION_RESUME = '1';

  const env = await makePool('orch', { maxProcesses: 4, maxSpares: 0, resumeTtlMs: 60000 });
  try {
    const rOrch = await callTurn(env.pool, {
      sessionId: 'orch-session',
      model: 'gemini-pro-orchestrator-neon',
      messages: [{ role: 'user', content: 'ORCH_PERMISSION_MARK check tools' }]
    });
    check('4 orchestrator turn answered 200', rOrch.res.status === 200);
    const permsOrch = Object.fromEntries(
      rOrch.text.match(/ORCH_PERMS[^"]*/)?.[0]?.split(' ').slice(1).map((kv) => kv.split('=')) ?? []
    );
    check(
      '4 orchestrator allows enter_plan_mode/exit_plan_mode and denies run_command/read_file',
      permsOrch.enter === 'true' && permsOrch.exit === 'true' && permsOrch.run === 'false' && permsOrch.read === 'false',
      JSON.stringify({ permsOrch, text: rOrch.text.slice(0, 500) })
    );
    const orchEntry = env.pool.sessions.get('orch-session');
    const orchAgents = await readFile(join(orchEntry.cwd, 'AGENTS.md'), 'utf8');
    const orchHooks = await readFile(join(orchEntry.cwd, '.agents', 'hooks.json'), 'utf8');
    const orchGate = await readFile(join(orchEntry.cwd, '.agents', 'tool-gate.cjs'), 'utf8');
    check(
      '4 orchestrator workspace writes AGENTS/hooks/gate plan-mode config',
      orchAgents.includes('enter_plan_mode') &&
        orchAgents.includes('exit_plan_mode') &&
        orchHooks.includes('tool-gate') &&
        orchGate.includes('enter_plan_mode') === false &&
        orchGate.includes('FATIAO_ACP_ATTACHMENTS_DIR') &&
        !orchEntry.mediaMode,
      JSON.stringify({ agentsHead: orchAgents.slice(0, 200), hooksHead: orchHooks.slice(0, 200) })
    );

    const rPlain = await callTurn(env.pool, {
      sessionId: 'plain-session',
      model: 'gemini-4-neon-high',
      messages: [{ role: 'user', content: 'ORCH_PERMISSION_MARK check tools' }]
    });
    check('4 non-orchestrator turn answered 200', rPlain.res.status === 200);
    const permsPlain = Object.fromEntries(
      rPlain.text.match(/ORCH_PERMS[^"]*/)?.[0]?.split(' ').slice(1).map((kv) => kv.split('=')) ?? []
    );
    check(
      '4 non-orchestrator denies plan-mode tools (enter/exit false)',
      permsPlain.enter === 'false' && permsPlain.exit === 'false' && permsPlain.run === 'false' && permsPlain.read === 'false',
      JSON.stringify({ permsPlain, text: rPlain.text.slice(0, 500) })
    );
    const plainEntry = env.pool.sessions.get('plain-session');
    const plainAgents = await readFile(join(plainEntry.cwd, 'AGENTS.md'), 'utf8');
    check('4 non-orchestrator AGENTS omits plan-mode enablement', !plainAgents.includes('enter_plan_mode'), plainAgents.slice(0, 200));

    // Switch existing session non-orch -> orch -> non-orch.
    const switch1 = await callTurn(env.pool, {
      sessionId: 'switch-session',
      model: 'gemini-4-neon-high',
      messages: [{ role: 'user', content: 'SWITCH_TURN_ONE plain' }]
    });
    check('4 switch baseline answered', switch1.res.status === 200);
    const switch2 = await callTurn(env.pool, {
      sessionId: 'switch-session',
      model: 'gemini-pro-orchestrator-neon',
      messages: [
        { role: 'user', content: 'SWITCH_TURN_ONE plain' },
        { role: 'assistant', content: 'old reply' },
        { role: 'user', content: 'ORCH_PERMISSION_MARK switch to orchestrator' }
      ]
    });
    check('4 switch to orchestrator answered', switch2.res.status === 200);
    const permsSwitchOrch = Object.fromEntries(
      switch2.text.match(/ORCH_PERMS[^"]*/)?.[0]?.split(' ').slice(1).map((kv) => kv.split('=')) ?? []
    );
    const switchEntry = env.pool.sessions.get('switch-session');
    const switchAgentsOrch = await readFile(join(switchEntry.cwd, 'AGENTS.md'), 'utf8');
    check(
      '4 switch to orchestrator updates workspace and allows plan-mode tools',
      switchEntry.orchestratorMode === true &&
        switchAgentsOrch.includes('enter_plan_mode') &&
        permsSwitchOrch.enter === 'true' &&
        permsSwitchOrch.exit === 'true' &&
        permsSwitchOrch.run === 'false',
      JSON.stringify({ permsSwitchOrch, agentsHead: switchAgentsOrch.slice(0, 200), text: switch2.text.slice(0, 500) })
    );
    const switch3 = await callTurn(env.pool, {
      sessionId: 'switch-session',
      model: 'gemini-4-neon-high',
      messages: [
        { role: 'user', content: 'SWITCH_TURN_ONE plain' },
        { role: 'assistant', content: 'old reply' },
        { role: 'user', content: 'ORCH_PERMISSION_MARK back to plain' }
      ]
    });
    check('4 switch back to non-orchestrator answered', switch3.res.status === 200);
    const permsSwitchPlain = Object.fromEntries(
      switch3.text.match(/ORCH_PERMS[^"]*/)?.[0]?.split(' ').slice(1).map((kv) => kv.split('=')) ?? []
    );
    const switchAgentsPlain = await readFile(join(switchEntry.cwd, 'AGENTS.md'), 'utf8');
    check(
      '4 switch back revokes plan-mode tools and updates workspace',
      switchEntry.orchestratorMode === false &&
        !switchAgentsPlain.includes('enter_plan_mode') &&
        permsSwitchPlain.enter === 'false' &&
        permsSwitchPlain.exit === 'false',
      JSON.stringify({ permsSwitchPlain, agentsHead: switchAgentsPlain.slice(0, 200), text: switch3.text.slice(0, 500) })
    );
  } finally {
    await env.cleanup();
  }
}

// ---------------------------------------------------------------------------
async function testScopedGeminiMediaStaging() {
  section('5. Scoped Gemini media staging + enforcement + non-Gemini placeholders');
  process.env.AGY_SESSION_RESUME = '1';

  const media = makeMediaInput();
  const env = await makePool('media', { maxProcesses: 4, maxSpares: 0 });
  try {
    const sibling = join(env.dataRoot, 'outside-' + 'b'.repeat(64) + '.pdf');
    await writeFile(sibling, Buffer.from('outside sibling'), { mode: 0o600 });
    const message = {
      role: 'user',
      content: media.mediaMessage.content.map((part) =>
        part.type === 'text'
          ? { ...part, text: part.text.replace('__SIBLING__', sibling) }
          : part
      )
    };
    const rGem = await callTurn(env.pool, {
      sessionId: 'media-gemini',
      model: 'gemini-4-neon-high',
      messages: [message]
    });
    check('5 Gemini media turn answered 200', rGem.res.status === 200, rGem.text.slice(0, 500));
    const gemEntry = env.pool.sessions.get('media-gemini');
    const attachmentsDir = join(gemEntry.cwd, 'attachments');
    const pdfPath = join(attachmentsDir, `${media.pdfSha}.pdf`);
    const wavPath = join(attachmentsDir, `${media.wavSha}.wav`);
    check(
      '5 Gemini media stages pdf + wav under <cwd>/attachments/<sha256>.<ext>',
      existsSync(pdfPath) &&
        existsSync(wavPath) &&
        readFileSync(pdfPath).equals(media.pdfBytes) &&
        readFileSync(wavPath).equals(media.wavBytes),
      JSON.stringify({ attachmentsDir, files: existsSync(attachmentsDir) ? await readdir(attachmentsDir) : [] })
    );
    const logGem = await env.readLog();
    const gemPromptLine = logGem.split('\n').filter((l) => l.startsWith('PROMPT ')).at(-1) ?? '';
    const gemPrompt = JSON.parse(gemPromptLine.slice(gemPromptLine.indexOf(' text=') + 6));
    check(
      '5 prompt references exact staged attachment paths',
      gemPrompt.includes(pdfPath) && gemPrompt.includes(wavPath),
      gemPrompt.slice(0, 1200)
    );
    const permRefs = rGem.text.match(/MEDIA_PERMS[^"]*/)?.[0] ?? '';
    const perms = Object.fromEntries(permRefs.split(' ').slice(1).map((kv) => kv.split('=')));
    check(
      '5 permission gate allows staged pdf+wav reads only, denies /etc/hosts and sibling',
      perms.pdf === 'true' &&
        perms.wav === 'true' &&
        perms.etc === 'false' &&
        perms.sibling === 'false',
      JSON.stringify({ permRefs, text: rGem.text.slice(0, 800), log: logGem.slice(-2500) })
    );
    check(
      '5 media mode recorded on entry and tool-gate baked configured attachments dir',
      gemEntry.mediaMode === true &&
        readFileSync(join(gemEntry.cwd, '.agents', 'tool-gate.cjs'), 'utf8').includes(JSON.stringify(attachmentsDir)),
      JSON.stringify({ mediaMode: gemEntry.mediaMode })
    );
  } finally {
    await env.cleanup();
  }

  const envClaude = await makePool('media-claude', { maxProcesses: 4, maxSpares: 0 });
  try {
    const rClaude = await callTurn(envClaude.pool, {
      sessionId: 'media-claude',
      model: 'claude-sonnet-5-5-medium',
      messages: [{ role: 'user', content: media.mediaMessage.content.map((p) => ({ ...p })).map((p) => p.type === 'text' ? { ...p, text: 'CLAUDE_MEDIA_MARK plain model' } : p) }]
    });
    check('5 non-Gemini media turn answered 200', rClaude.res.status === 200, rClaude.text.slice(0, 500));
    const claudeEntry = envClaude.pool.sessions.get('media-claude');
    check(
      '5 non-Gemini does not create attachments/ directory',
      Boolean(claudeEntry) && !existsSync(join(claudeEntry.cwd, 'attachments')),
      JSON.stringify({ cwd: claudeEntry?.cwd, entries: claudeEntry ? await readdir(claudeEntry.cwd) : [] })
    );
    const claudePerm = rClaude.text.match(/CLAUDE_PERMS[^"]*/)?.[0] ?? '';
    check(
      '5 non-Gemini denies read_file for attachment path',
      claudePerm.includes('read=false'),
      JSON.stringify({ claudePerm, text: rClaude.text.slice(0, 500) })
    );
    const logClaude = await envClaude.readLog();
    const lastPromptLine = logClaude.split('\n').filter((l) => l.startsWith('PROMPT ')).at(-1) ?? '';
    const promptText = JSON.parse(lastPromptLine.slice(lastPromptLine.indexOf(' text=') + 6));
    check(
      '5 non-Gemini sends safe text placeholders for pdf/audio',
      promptText.includes('[Audio omitted: inline audio attachments are only supported on Gemini models]') &&
        /\[Document omitted:[^\]]*application\/pdf/.test(promptText),
      promptText.slice(0, 1200)
    );
  } finally {
    await envClaude.cleanup();
  }
}

// ---------------------------------------------------------------------------
async function main() {
  try {
    await testWarmSparePool();
    await testIdleDonorReuse();
    await testParkRebaseAndHolderAlive();
    await testOrchestratorPlanMode();
    await testScopedGeminiMediaStaging();
  } finally {
    delete process.env.AGY_LOG;
  }
  console.log(`\nacpP1Capabilities.selfcheck: ${checks - failed} passed, ${failed} failed (${checks} checks)`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('SELFCHECK CRASH:', err);
  console.log(`\nacpP1Capabilities.selfcheck: ${checks - failed} passed, ${failed + 1} failed`);
  process.exit(1);
});
