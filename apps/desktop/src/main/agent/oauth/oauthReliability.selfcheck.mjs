/**
 * oauthReliability.selfcheck.mjs — regression gates for Lane W1-B reliability fixes.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/oauth/oauthReliability.selfcheck.mjs
 *
 * Why this gate exists: each assertion pins a defect that shipped before this
 * lane (frozen '.' dataRoot, unstripped MCP tool prefix, dead ACP process
 * leaving the client "open", swallowed prompt errors, session reuse across a
 * model switch, duplicate rotating refresh-token requests, unbounded refresh
 * sockets, missing/non-OAuth credentials classified as `expired`, and passive
 * quota snapshots resurrecting after logout). Every positive assertion has a
 * negative control (the unique marker/absent prefix/abort/timeout/logout path
 * would fail on the old behaviour).
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startAcpMcpBridge } from '../acp/acpMcpBridge.ts'
import { AcpStdioClient } from '../acp/acpClient.ts'
import { createAcpSessionPool } from '../acp/acpSessionPool.ts'
import { singleFlightRefresh } from './providers/claude.ts'
import { createClaudeOAuthAdapter } from './providers/claude.ts'
import { createChatgptSiwcAdapter } from './providers/chatgptSiwc.ts'
import { createOAuthQuotaService } from './quotaService.ts'
import { registerOAuthAdapter, clearOAuthAdapters, unregisterOAuthAdapter } from './registry.ts'

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(err)
  }
}

function makeTemp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeStore(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    async read(id) { return map.get(id) },
    async modify(id, fn) {
      const next = await fn(map.get(id))
      if (next !== undefined) map.set(id, next)
      return next
    },
    async delete(id) { map.delete(id) },
  }
}

function makeFakeAgyScript() {
  return `
import { appendFileSync } from 'node:fs';
import process from 'node:process';
const logPath = process.env.AGY_TEST_LOG || '';
function log(line) { if (!logPath) return; try { appendFileSync(logPath, line + '\\n'); } catch {} }
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function respond(id, result) { send({ jsonrpc: '2.0', id, result }); }
function rpcError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
function update(text) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf('\\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx).replace(/\\r$/, '');
    buffer = buffer.slice(idx + 1);
    if (line.trim()) { try { handle(JSON.parse(line)); } catch {} }
    idx = buffer.indexOf('\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
function handle(msg) {
  if (!msg.method) return;
  const { id, method, params } = msg;
  switch (method) {
    case 'session/close': log('CLOSE'); respond(id, {}); return;
    case 'session/new': log('NEW'); respond(id, { sessionId: 'fake' }); return;
    case 'session/set_model': log('SET_MODEL ' + (params && params.model)); respond(id, {}); return;
    case 'session/cancel': log('CANCEL'); return;
    case 'session/prompt': {
      const text = Array.isArray(params && params.prompt)
        ? params.prompt.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\\n')
        : '';
      log('PROMPT ' + JSON.stringify(text));
      if (text.includes('PROMPT_ERROR_MARK')) {
        rpcError(id, -32001, 'FAKE_PROMPT_FAILURE_DETAIL');
        return;
      }
      update('ok-reply');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    default:
      if (id !== undefined && id !== null) respond(id, {});
      return;
  }
}
setInterval(() => {}, 1000);
`
}

async function callPool(pool, { sessionId, model, messages, stream = false, signal }) {
  const req = {
    method: 'POST',
    path: '/chat/completions',
    search: '',
    headers: { 'x-fatiao-session-id': sessionId, 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ model, stream, messages })),
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('selfcheck call timeout')), 15000)
  timer.unref?.()
  try {
    return await pool.handleChatCompletions({ dataRoot: pool.__dataRoot, signal: signal ?? ac.signal }, req)
  } finally {
    clearTimeout(timer)
  }
}

const main = async () => {
  const roots = []
  const cleanupDirs = () => {
    for (const dir of roots) {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  }
  try {
    // ── 1. Antigravity ACP runtime dataRoot (not import-time '.') ──────────
    await test('antigravityAcp resolves ctx.dataRoot lazily (singleton + new adapter)', async () => {
      const savedEnv = process.env.FATIAO_DATA_ROOT
      delete process.env.FATIAO_DATA_ROOT
      const runtimeRoot = makeTemp('fatiao-agy-runtime-root-')
      const runtimeRoot2 = makeTemp('fatiao-agy-runtime-root2-')
      const decoyRoot = makeTemp('fatiao-agy-decoy-root-')
      roots.push(runtimeRoot, runtimeRoot2, decoyRoot)
      const makeManagedAgy = (root, modelId) => {
        const binDir = join(root, 'bin')
        mkdirSync(binDir, { recursive: true })
        const bin = join(binDir, process.platform === 'win32' ? 'agy.exe' : 'agy')
        writeFileSync(
          bin,
          `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "agy 1.5.37"; exit 0; fi\n` +
            `if [ "$1" = "models" ]; then printf '%s\\n' '{"models":[{"slug":"${modelId}","display_name":"${modelId}"}]}'; exit 0; fi\nexit 0\n`,
        )
        chmodSync(bin, 0o755)
      }
      makeManagedAgy(runtimeRoot, 'runtime-root-model')
      makeManagedAgy(runtimeRoot2, 'runtime-root2-model')
      // Decoy has no binary: a frozen '.' / import-time root must NOT find one.
      try {
        const mod = await import('./providers/antigravityAcp.ts')
        const models = await mod.antigravityAcpAdapter.listModels(
          { dataRoot: runtimeRoot },
          { type: 'oauth', access: 'token' },
        )
        assert.ok(
          models.some((m) => m.id === 'runtime-root-model'),
          `singleton must use ctx.dataRoot; got ${models.map((m) => m.id).join(',')}`,
        )
        const local = mod.createAntigravityAcpAdapter() // no opts.dataRoot, no import-time freeze
        const models2 = await local.listModels(
          { dataRoot: runtimeRoot2 },
          { type: 'oauth', access: 'token' },
        )
        assert.ok(
          models2.some((m) => m.id === 'runtime-root2-model'),
          `new adapter must use ctx.dataRoot; got ${models2.map((m) => m.id).join(',')}`,
        )
        // Negative control: the decoy root has no managed binary, so the dynamic
        // model list must not appear when ctx.dataRoot is the decoy.
        const decoyModels = await local.listModels(
          { dataRoot: decoyRoot },
          { type: 'oauth', access: 'token' },
        )
        assert.ok(
          !decoyModels.some((m) => m.id === 'runtime-root2-model'),
          'previous dataRoot binary/model must not leak into a different ctx.dataRoot',
        )
        await local.dispose()
        await mod.antigravityAcpAdapter.dispose()
      } finally {
        if (savedEnv === undefined) delete process.env.FATIAO_DATA_ROOT
        else process.env.FATIAO_DATA_ROOT = savedEnv
      }
    })

    // ── 2. MCP bridge strips fatiao_client_tools__ prefix ──────────────────
    await test('acpMcpBridge strips fatiao_client_tools__ from captured tool name', async () => {
      const bridge = await startAcpMcpBridge()
      try {
        bridge.setTools([
          { type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } } },
        ])
        bridge.beginTurn()
        const res = await fetch(bridge.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.bearer}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'fatiao_client_tools__bash', arguments: { command: 'echo hi' } },
          }),
        })
        assert.equal(res.status, 200)
        const calls = bridge.takeCapturedToolCalls()
        assert.equal(calls.length, 1)
        assert.equal(calls[0].name, 'bash')
        // Negative control: the raw prefixed name must not survive anywhere.
        assert.ok(!calls[0].name.includes('fatiao_client_tools__'))
      } finally {
        await bridge.close()
      }
    })

    // ── 3a. acpClient exit marks closed + rejects pending RPC ──────────────
    await test('acpClient exit marks closed and rejects pending + later requests', async () => {
      const dir = makeTemp('fatiao-acp-client-exit-')
      roots.push(dir)
      const script = `process.stdin.once('data', () => process.exit(1)); setTimeout(() => {}, 10000);`
      const client = new AcpStdioClient(process.execPath, dir, {
        argsOverride: ['-e', script],
        env: { PATH: process.env.PATH ?? '' },
      })
      try {
        await assert.rejects(
          () => client.request('session/prompt', {}, { timeoutMs: 5000 }),
          /exited|closed/i,
        )
        await client.exited
        assert.equal(client.isClosed, true, 'child exit must mark the client closed immediately')
        await assert.rejects(
          () => client.request('ping', {}, { timeoutMs: 200 }),
          /closed/i,
          'requests after exit must reject as closed (not time out)',
        )
      } finally {
        await client.close().catch(() => {})
      }
    })

    // ── 3b. acpSessionPool prompt error propagation + digest only on success
    await test('acpSessionPool propagates prompt errors as non-200 and keeps history replayable', async () => {
      const dir = makeTemp('fatiao-acp-pool-error-')
      roots.push(dir)
      const scriptPath = join(dir, 'fake-agy.mjs')
      const logPath = join(dir, 'agy.log')
      writeFileSync(scriptPath, makeFakeAgyScript())
      const prevLog = process.env.AGY_TEST_LOG
      process.env.AGY_TEST_LOG = logPath
      const pool = createAcpSessionPool({
        dataRoot: dir,
        resolveBinary: async () => process.execPath,
        argsOverride: [scriptPath],
        killTreeFn: async () => {},
      })
      pool.__dataRoot = dir
      try {
        const req = {
          sessionId: 'sess-error',
          model: 'model-a',
          messages: [{ role: 'user', content: 'hello PROMPT_ERROR_MARK' }],
        }
        const res1 = await callPool(pool, req)
        assert.notEqual(res1.status, 200, 'prompt failure must not become HTTP 200')
        assert.ok(res1.status >= 500, `expected 5xx, got ${res1.status}`)
        const body1 = await res1.json()
        assert.ok(
          JSON.stringify(body1).includes('FAKE_PROMPT_FAILURE_DETAIL'),
          `error body must carry details, got ${JSON.stringify(body1)}`,
        )
        const res2 = await callPool(pool, req)
        assert.notEqual(res2.status, 200, 'retry must fail again, not return an empty 200')
        const { readFileSync } = await import('node:fs')
        const log = readFileSync(logPath, 'utf8')
        const prompts = log.split('\n').filter((l) => l.startsWith('PROMPT '))
        assert.equal(prompts.length, 2, `failed turn must not advance sentMessageDigests; prompts=${prompts.length}`)
        assert.ok(prompts[1].includes('PROMPT_ERROR_MARK'), 'failed history must be replayed in full on retry')
      } finally {
        await pool.disposeAll().catch(() => {})
        if (prevLog === undefined) delete process.env.AGY_TEST_LOG
        else process.env.AGY_TEST_LOG = prevLog
      }
    })

    // ── 3c. acpSessionPool model-switch invalidates existing ACP session ───
    await test('acpSessionPool opens a fresh ACP session when the model changes', async () => {
      const dir = makeTemp('fatiao-acp-pool-model-')
      roots.push(dir)
      const scriptPath = join(dir, 'fake-agy.mjs')
      const logPath = join(dir, 'agy.log')
      writeFileSync(scriptPath, makeFakeAgyScript())
      const prevLog = process.env.AGY_TEST_LOG
      process.env.AGY_TEST_LOG = logPath
      const pool = createAcpSessionPool({
        dataRoot: dir,
        resolveBinary: async () => process.execPath,
        argsOverride: [scriptPath],
        killTreeFn: async () => {},
      })
      pool.__dataRoot = dir
      try {
        const res1 = await callPool(pool, {
          sessionId: 'sess-model',
          model: 'model-a',
          messages: [{ role: 'user', content: 'first turn' }],
        })
        assert.equal(res1.status, 200)
        await res1.text()
        const res2 = await callPool(pool, {
          sessionId: 'sess-model',
          model: 'model-b',
          messages: [
            { role: 'user', content: 'first turn' },
            { role: 'assistant', content: 'ok-reply' },
            { role: 'user', content: 'second turn' },
          ],
        })
        assert.equal(res2.status, 200)
        await res2.text()
        const { readFileSync } = await import('node:fs')
        const log = readFileSync(logPath, 'utf8')
        const newCount = (log.match(/^NEW$/gm) ?? []).length
        assert.equal(newCount, 2, `model switch must open a fresh session; NEW count=${newCount}\n${log}`)
        assert.ok(log.includes('SET_MODEL model-b'), `new model must be set on the fresh session\n${log}`)
      } finally {
        await pool.disposeAll().catch(() => {})
        if (prevLog === undefined) delete process.env.AGY_TEST_LOG
        else process.env.AGY_TEST_LOG = prevLog
      }
    })

    // ── 4. Unified single-flight refresh + caller abort + timeout ──────────
    await test('singleFlightRefresh coalesces callers and survives first-caller abort', async () => {
      let runs = 0
      let release
      const gate = new Promise((r) => { release = r })
      const c1 = new AbortController()
      const p1 = singleFlightRefresh(
        'reliability-sf-direct',
        async (signal) => {
          runs += 1
          assert.ok(signal instanceof AbortSignal)
          await gate
          return 'shared-value'
        },
        c1.signal,
      )
      const p2 = singleFlightRefresh(
        'reliability-sf-direct',
        async () => { runs += 1; return 'duplicate' },
      )
      const p3 = singleFlightRefresh(
        'reliability-sf-direct',
        async () => { runs += 1; return 'duplicate' },
      )
      await sleep(10)
      c1.abort(new Error('first caller cancelled'))
      await assert.rejects(p1, /first caller cancelled/)
      release()
      assert.equal(await p2, 'shared-value')
      assert.equal(await p3, 'shared-value')
      assert.equal(runs, 1, `only one refresh run expected, got ${runs}`)

      // Negative control: after a failed refresh the slot must be cleared so a
      // later caller can refresh again instead of deadlocking/joining forever.
      let failRuns = 0
      await assert.rejects(
        () => singleFlightRefresh('reliability-sf-fail', async () => { failRuns += 1; throw new Error('boom') }),
        /boom/,
      )
      assert.equal(
        await singleFlightRefresh('reliability-sf-fail', async () => { failRuns += 1; return 'recovered' }),
        'recovered',
      )
      assert.equal(failRuns, 2)
    })

    await test('claude adapter refreshes once under concurrent callers and ignores first-caller abort', async () => {
      const dir = makeTemp('fatiao-claude-sf-')
      roots.push(dir)
      const cred = { type: 'oauth', access: 'old', refresh: 'r1', expires: Date.now() + 3600_000 }
      const store = makeStore({ 'claude-oauth': cred })
      let fetchCount = 0
      let release
      const gate = new Promise((r) => { release = r })
      let fetchStartedResolve
      const fetchStarted = new Promise((r) => { fetchStartedResolve = r })
      let seenSignal
      const adapter = createClaudeOAuthAdapter({
        credentialStore: store,
        tokenUrl: 'https://claude.example/oauth/token',
        fetchFn: async (_url, init) => {
          fetchCount += 1
          seenSignal = init?.signal
          fetchStartedResolve()
          await gate
          return new Response(
            JSON.stringify({ access_token: 'new-access', refresh_token: 'r2', expires_in: 3600 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
      })
      const c1 = new AbortController()
      const p1 = adapter.refresh({ dataRoot: dir, signal: c1.signal }, cred)
      const p2 = adapter.refresh({ dataRoot: dir }, cred)
      const p3 = adapter.refresh({ dataRoot: dir }, cred)
      await fetchStarted
      c1.abort(new Error('claude caller1 abort'))
      await assert.rejects(p1, /claude caller1 abort/)
      assert.ok(seenSignal, 'refresh fetch must carry a signal')
      assert.equal(seenSignal.aborted, false, 'first caller abort must not abort the shared refresh fetch')
      release()
      const [v2, v3] = await Promise.all([p2, p3])
      assert.equal(fetchCount, 1, `concurrent refresh must hit token endpoint once, got ${fetchCount}`)
      assert.equal(v2.access, 'new-access')
      assert.equal(v3.access, 'new-access')
    })

    await test('claude + chatgpt refresh fetches time out cleanly and do not deadlock single-flight', async () => {
      const dir = makeTemp('fatiao-refresh-timeout-')
      roots.push(dir)
      const origTimeout = AbortSignal.timeout
      const seenTimeouts = []
      AbortSignal.timeout = (ms) => {
        seenTimeouts.push(ms)
        return origTimeout.call(AbortSignal, 60)
      }
      const rejectOnAbort = (signal) =>
        new Promise((_resolve, reject) => {
          if (!signal) return reject(new Error('missing refresh signal'))
          if (signal.aborted) return reject(signal.reason ?? new Error('aborted'))
          signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
        })
      try {
        // Claude
        {
          const cred = { type: 'oauth', access: 'old', refresh: 'r1', expires: Date.now() + 3600_000 }
          const store = makeStore({ 'claude-oauth': cred })
          let hang = true
          const adapter = createClaudeOAuthAdapter({
            credentialStore: store,
            tokenUrl: 'https://claude.example/oauth/token',
            fetchFn: async (_url, init) => {
              if (hang) return rejectOnAbort(init?.signal)
              return new Response(
                JSON.stringify({ access_token: 'after-timeout', refresh_token: 'r2', expires_in: 3600 }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              )
            },
          })
          seenTimeouts.length = 0
          await assert.rejects(
            () => adapter.refresh({ dataRoot: dir }, cred),
            /abort|timeout/i,
          )
          assert.ok(
            seenTimeouts.some((ms) => ms > 0 && ms <= 20_000),
            `claude refresh must use a bounded timeout, saw ${seenTimeouts.join(',')}`,
          )
          hang = false
          const recovered = await adapter.refresh({ dataRoot: dir }, cred)
          assert.equal(recovered.access, 'after-timeout', 'subsequent refresh must work after timeout')
        }
        // ChatGPT
        {
          const cred = { type: 'oauth', access: 'old', refresh: 'r1', expires: Date.now() + 3600_000 }
          const store = makeStore({ 'chatgpt-api': cred })
          let hang = true
          const adapter = createChatgptSiwcAdapter({
            credentialStore: store,
            authBaseUrl: 'https://auth.example',
            fetchFn: async (_url, init) => {
              if (hang) return rejectOnAbort(init?.signal)
              return new Response(
                JSON.stringify({ access_token: 'after-timeout', refresh_token: 'r2', expires_in: 3600 }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              )
            },
          })
          seenTimeouts.length = 0
          await assert.rejects(
            () => adapter.refresh({ dataRoot: dir }, cred),
            /abort|timeout/i,
          )
          assert.ok(
            seenTimeouts.some((ms) => ms > 0 && ms <= 20_000),
            `chatgpt refresh must use a bounded timeout, saw ${seenTimeouts.join(',')}`,
          )
          hang = false
          const recovered = await adapter.refresh({ dataRoot: dir }, cred)
          assert.equal(recovered.access, 'after-timeout', 'subsequent refresh must work after timeout')
        }
      } finally {
        AbortSignal.timeout = origTimeout
      }
    })

    // ── 5. QuotaService credential classification + logout races ───────────
    await test('QuotaService missing/non-OAuth credential is unavailable (not expired) and keeps usageUrl', async () => {
      const dir = makeTemp('fatiao-quota-missing-')
      roots.push(dir)
      const providerId = 'reliability-missing-cred'
      const adapter = {
        id: providerId,
        displayName: 'Missing Cred',
        authKinds: ['pkce'],
        quotaSupport: 'active',
        usageUrl: 'https://usage.example/missing',
        defaultApi: 'openai-completions',
        async login() {},
        async logout() {},
        async forwardRequest() { return new Response('{}') },
        async readQuota() {
          throw new Error('readQuota must not run without an OAuth credential')
        },
      }
      registerOAuthAdapter(adapter)
      const emitted = []
      // first call passes the refreshProvider gate, second (inside doReadQuota)
      // supplies a non-OAuth credential, third confirms still connected.
      let call = 0
      const creds = [
        { type: 'oauth', access: 'tok' },
        { type: 'api_key', key: 'not-oauth' },
        { type: 'oauth', access: 'tok' },
      ]
      const svc = createOAuthQuotaService({
        dataRoot: dir,
        getCredential: async () => creds[call++],
        onSnapshotUpdated: (snap) => emitted.push(snap),
      })
      try {
        await svc.refreshProvider(providerId, { force: true })
        const snap = svc.snapshots.get(providerId)
        assert.ok(snap, 'non-OAuth credential must yield an unavailable snapshot')
        assert.notEqual(snap.status, 'expired', 'missing/non-OAuth must never be marked expired')
        assert.equal(snap.status, 'unavailable')
        assert.equal(snap.usageUrl, 'https://usage.example/missing', 'usageUrl must be preserved')
        assert.ok(!snap.error || !/Credential expired/i.test(snap.error))

        // Negative control: no credential at all must not create an expired snapshot.
        svc.clearProvider(providerId)
        const noneSvc = createOAuthQuotaService({
          dataRoot: dir,
          getCredential: async () => undefined,
          onSnapshotUpdated: (s) => emitted.push(s),
        })
        await noneSvc.refreshProvider(providerId, { force: true })
        const noneSnap = noneSvc.snapshots.get(providerId)
        assert.ok(!noneSnap || (noneSnap.status !== 'expired' && !/Credential expired/i.test(noneSnap.error ?? '')))
        noneSvc.dispose()
      } finally {
        svc.dispose()
        unregisterOAuthAdapter(providerId)
      }
    })

    await test('QuotaService guards inFlight before credential await and cannot resurrect after logout', async () => {
      const dir = makeTemp('fatiao-quota-inflight-')
      roots.push(dir)
      const providerId = 'reliability-inflight-logout'
      const adapter = {
        id: providerId,
        displayName: 'In-flight Logout',
        authKinds: ['pkce'],
        quotaSupport: 'active',
        usageUrl: 'https://usage.example/inflight',
        defaultApi: 'openai-completions',
        async login() {},
        async logout() {},
        async forwardRequest() { return new Response('{}') },
        async readQuota() {
          return {
            providerId,
            status: 'ok',
            windows: [{ id: 'w', name: 'live', used: 1 }],
            source: 'active',
            readAt: 'inflight',
          }
        },
      }
      registerOAuthAdapter(adapter)
      let credentialCalls = 0
      let releaseCred
      const credGate = new Promise((r) => { releaseCred = r })
      const emitted = []
      const svc = createOAuthQuotaService({
        dataRoot: dir,
        getCredential: async () => {
          credentialCalls += 1
          await credGate
          return { type: 'oauth', access: 'tok' }
        },
        onSnapshotUpdated: (snap) => emitted.push(snap),
      })
      try {
        const p1 = svc.refreshProvider(providerId, { force: true })
        const p2 = svc.refreshProvider(providerId, { force: true })
        await sleep(10)
        assert.equal(credentialCalls, 1, 'concurrent refresh must coalesce before awaiting getCredential')
        svc.clearProvider(providerId)
        releaseCred()
        await Promise.allSettled([p1, p2])
        assert.equal(svc.snapshots.has(providerId), false, 'logout during pending credential read must block snapshot write-back')
        assert.equal(emitted.length, 0, 'no snapshot event for a read invalidated by logout')
      } finally {
        svc.dispose()
        unregisterOAuthAdapter(providerId)
      }
    })

    await test('QuotaService blocks passive snapshot resurrection after logout', async () => {
      const dir = makeTemp('fatiao-quota-passive-')
      roots.push(dir)
      const providerId = 'reliability-passive-logout'
      const adapter = {
        id: providerId,
        displayName: 'Passive Logout',
        authKinds: ['pkce'],
        quotaSupport: 'hybrid',
        usageUrl: 'https://usage.example/passive',
        defaultApi: 'openai-completions',
        async login() {},
        async logout() {},
        async forwardRequest() { return new Response('{}') },
        async readQuota() { return { providerId, status: 'ok', windows: [], source: 'unavailable' } },
      }
      registerOAuthAdapter(adapter)
      let connected = true
      let delayNextCred = false
      let releaseCred
      const credGate = new Promise((r) => { releaseCred = r })
      const emitted = []
      const svc = createOAuthQuotaService({
        dataRoot: dir,
        getCredential: async () => {
          if (delayNextCred) {
            delayNextCred = false
            await credGate
          }
          return connected ? { type: 'oauth', access: 'tok' } : undefined
        },
        onSnapshotUpdated: (snap) => emitted.push(snap),
      })
      try {
        await svc.recordPassiveSnapshot({
          providerId,
          status: 'ok',
          windows: [{ id: 'w', name: 'live', used: 1 }],
          source: 'passive',
          readAt: 'before',
        })
        assert.equal(svc.snapshots.get(providerId)?.readAt, 'before', 'connected passive snapshot records')

        // Logout: provider disconnected + clearProvider bumps generation.
        connected = false
        svc.clearProvider(providerId)
        emitted.length = 0
        await svc.recordPassiveSnapshot({
          providerId,
          status: 'ok',
          windows: [{ id: 'w', name: 'resurrected', used: 2 }],
          source: 'passive',
          readAt: 'after-logout',
        })
        assert.equal(svc.snapshots.has(providerId), false, 'passive snapshot after logout must not resurrect quota')
        assert.equal(emitted.length, 0, 'no snapshot broadcast after logout')

        // Race: passive callback started while connected, logout happens during
        // the async credential check -> generation mismatch blocks commit.
        connected = true
        delayNextCred = true
        emitted.length = 0
        const pending = svc.recordPassiveSnapshot({
          providerId,
          status: 'ok',
          windows: [{ id: 'w', name: 'raced', used: 3 }],
          source: 'passive',
          readAt: 'raced',
        })
        await sleep(10)
        svc.clearProvider(providerId)
        releaseCred()
        await pending
        assert.equal(svc.snapshots.has(providerId), false, 'in-flight passive snapshot must not write back after clearProvider')
        assert.equal(emitted.length, 0, 'no broadcast for racy passive snapshot after logout')
      } finally {
        svc.dispose()
        unregisterOAuthAdapter(providerId)
      }
    })
  } finally {
    clearOAuthAdapters()
    cleanupDirs()
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
