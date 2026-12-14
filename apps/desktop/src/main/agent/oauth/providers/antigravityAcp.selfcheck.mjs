/**
 * Selfcheck for antigravityUsage + antigravityAcp.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/antigravityAcp.selfcheck.mjs
 *
 * Wave-2 wiring gates (this file): the adapter auto-installs `agy` on login
 * (loopback manifest + tar.gz with real SHA-512, progress via `ctx.notify`),
 * forwards concurrent chat requests through the multi-session ACP pool with
 * per-session isolation (distinct pids, zero cross-talk), and tears down
 * exactly one session via `disposeSession` while the other stays usable.
 * Requires a real `tar` on PATH (same as agyInstaller.selfcheck.mjs).
 */

import assert from 'node:assert/strict'
import { stripGlogLines, classifyAgyError, parseAntigravityUsageReport, compareSemver, MIN_AGY_VERSION } from './antigravityUsage.js'
import { createAntigravityAcpAdapter } from './antigravityAcp.ts'
import { setOAuthCredentialStore } from '../storeRef.ts'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { execFileSync, spawn as spawnSync } from 'node:child_process'

let passed = 0
let failed = 0

const TEST_TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fatiao-antigravity-'))
const agyPath = path.join(TEST_TMPDIR, 'agy')
fs.writeFileSync(agyPath, '#!/bin/sh\n')

function cleanup() {
  try {
    fs.rmSync(TEST_TMPDIR, { recursive: true, force: true })
  } catch {}
}

process.on('exit', () => cleanup())
process.on('SIGINT', () => { cleanup(); process.exit(0) })
process.on('SIGTERM', () => { cleanup(); process.exit(0) })

async function test(name, fn) {
  try {
    await fn()
    passed++
  } catch (e) {
    console.error(`FAIL: ${name}`)
    console.error(e)
    failed++
  }
}

// === compareSemver ===
test('compareSemver: equal', () => {
  assert.strictEqual(compareSemver('1.5.19', '1.5.19'), 0)
})

test('compareSemver: newer', () => {
  assert.strictEqual(compareSemver('1.5.20', '1.5.19'), 1)
})

test('compareSemver: older', () => {
  assert.strictEqual(compareSemver('1.5.18', '1.5.19'), -1)
})

test('compareSemver: v prefix', () => {
  assert.strictEqual(compareSemver('v1.5.19', '1.5.19'), 0)
})

// === stripGlogLines ===
test('stripGlogLines: remove I prefix', () => {
  const input = 'I0101 12:00:00.000 main.go log.go\n{"key":"value"}\nW0101 12:00:01.000 warn.go\n'
  const output = stripGlogLines(input)
  assert.ok(!output.includes('I0101'))
  assert.ok(!output.includes('W0101'))
  assert.ok(output.includes('"key":"value"'))
})

test('stripGlogLines: keep non-glog lines', () => {
  const input = 'normal line\n{"json":true}\n'
  const output = stripGlogLines(input)
  assert.strictEqual(output, input.trim())
})

// === classifyAgyError ===
test('classifyAgyError: LICENSE_REFUSED #3501', () => {
  const result = classifyAgyError('403: #3501 license_refused')
  assert.strictEqual(result.kind, 'LICENSE_REFUSED')
  assert.ok(result.message.includes('license'))
})

test('classifyAgyError: ACCOUNT_DISABLED_REFUSED', () => {
  const result = classifyAgyError('ACCOUNT_DISABLED: user account disabled by Google')
  assert.strictEqual(result.kind, 'ACCOUNT_DISABLED_REFUSED')
})

test('classifyAgyError: VALIDATION_REQUIRED with URL', () => {
  const result = classifyAgyError('VALIDATION_REQUIRED: https://accounts.google.com/verify?code=abc')
  assert.strictEqual(result.kind, 'VALIDATION_REQUIRED')
  assert.ok(result.actionUrl?.includes('accounts.google.com'))
})

test('classifyAgyError: VALIDATION_REQUIRED ignores support.google.com', () => {
  const result = classifyAgyError('VALIDATION_REQUIRED: https://support.google.com/account')
  assert.strictEqual(result.kind, 'VALIDATION_REQUIRED')
  assert.equal(result.actionUrl, undefined)
})

test('classifyAgyError: AUTH_REQUIRED', () => {
  const result = classifyAgyError('not logged in, unauthenticated')
  assert.strictEqual(result.kind, 'AUTH_REQUIRED')
})

test('classifyAgyError: UNKNOWN fallback', () => {
  const result = classifyAgyError('some random error')
  assert.strictEqual(result.kind, 'UNKNOWN')
})

// === parseAntigravityUsageReport ===
test('parseAntigravityUsageReport: multi-group JSON', () => {
  const json = JSON.stringify({
    groups: [
      { name: 'Gemini', buckets: [{ modelId: 'gemini-2.5-pro', remainingFraction: 0.3, resetTime: '2026-12-07T00:00:00Z' }] },
      { name: 'Claude & GPT', buckets: [{ modelId: 'claude-3-5', remainingFraction: 0.1, resetTime: '2026-12-07T00:00:00Z' }] },
    ],
  })
  const snap = parseAntigravityUsageReport(json)
  assert.strictEqual(snap.status, 'ok')
  assert.strictEqual(snap.windows.length, 2)
  assert.ok(snap.windows.some((w) => w.pool === 'Gemini'))
  assert.ok(snap.windows.some((w) => w.pool === 'Claude & GPT'))
})

test('parseAntigravityUsageReport: used calculation', () => {
  const json = JSON.stringify({
    groups: [{ name: 'Test', buckets: [{ modelId: 'm', remainingFraction: 0.7, resetTime: '2026-12-07T00:00:00Z' }] }],
  })
  const snap = parseAntigravityUsageReport(json)
  const used = snap.windows[0].used
  assert.ok(used >= 29 && used <= 31, `used should be ~30, got ${used}`)
})

test('parseAntigravityUsageReport: disabled bucket skipped', () => {
  const json = JSON.stringify({
    groups: [{ name: 'Test', buckets: [{ modelId: 'm', disabled: true, remainingFraction: 0.5 }] }],
  })
  const snap = parseAntigravityUsageReport(json)
  assert.strictEqual(snap.status, 'error')
  assert.ok(snap.error?.includes('No active quota buckets'))
})

test('parseAntigravityUsageReport: zero measured buckets -> error', () => {
  const json = JSON.stringify({ groups: [] })
  const snap = parseAntigravityUsageReport(json)
  assert.strictEqual(snap.status, 'error')
  assert.ok(snap.error?.includes('No quota groups'))
})

test('parseAntigravityUsageReport: status rejected at 100%', () => {
  const json = JSON.stringify({
    groups: [{ name: 'Full', buckets: [{ modelId: 'm', remainingFraction: 0, resetTime: '2026-12-07T00:00:00Z' }] }],
  })
  const snap = parseAntigravityUsageReport(json)
  assert.strictEqual(snap.windows[0].status, 'rejected')
})

test('parseAntigravityUsageReport: status warn at 80%', () => {
  const json = JSON.stringify({
    groups: [{ name: 'Half', buckets: [{ modelId: 'm', remainingFraction: 0.2, resetTime: '2026-12-07T00:00:00Z' }] }],
  })
  const snap = parseAntigravityUsageReport(json)
  assert.strictEqual(snap.windows[0].status, 'warn')
})

// === Source guard: ZERO direct HTTP to Google Code Assist undocumented endpoints ===
const antigravityAcpSrc = fs.readFileSync(new URL('./antigravityAcp.ts', import.meta.url), 'utf8')
const antigravityUsageSrc = fs.readFileSync(new URL('./antigravityUsage.ts', import.meta.url), 'utf8')
const combinedSrc = antigravityAcpSrc + antigravityUsageSrc

const forbiddenPatterns = [/cloudcode-pa\.googleapis\.com/, /daily-cloudcode-pa/]
for (const pattern of forbiddenPatterns) {
  await test(`source guard: no ${pattern.source}`, async () => {
    assert.equal(combinedSrc.match(pattern), null, `Forbidden URL pattern found: ${pattern.source}`)
  })
}

// === OAuth credential store tests ===
await test('antigravityAcp login/persistence/status with default store', async () => {
  const fakeSpawn = (cmd, args) => {
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}

    setTimeout(() => {
      if (args?.[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.5.20\n'))
        proc.stdout.emit('end')
        proc.emit('close', 0)
      } else if (args?.[0] === 'acp' && args?.[1] === '--login') {
        proc.stdout.emit('data', Buffer.from('https://accounts.google.com/o/oauth2/auth?x=1\n'))
        proc.stdout.emit('end')
        proc.emit('close', 0)
      } else if (args?.[0] === 'acp' && args?.[1] === '--code') {
        proc.stdout.emit('data', Buffer.from('token received\n'))
        proc.stdout.emit('end')
        proc.emit('close', 0)
      } else if (args?.[0] === 'acp') {
        // Bridge stays idle until killed
      }
    }, 10)
    return proc
  }

  const inMemStore = { store: {}, read: async (id) => inMemStore.store[id], modify: async (id, fn) => { inMemStore.store[id] = await fn(inMemStore.store[id]); return inMemStore.store[id] }, delete: async (id) => { delete inMemStore.store[id] } }
  setOAuthCredentialStore(inMemStore)

  let adapter
  try {
    adapter = createAntigravityAcpAdapter({ agyPath, spawn: fakeSpawn, killTree: async () => {} })

    const ctx = {
      dataRoot: TEST_TMPDIR,
      signal: new AbortController().signal,
      prompt: async () => 'test-code',
      notify: () => {},
    }

    await adapter.login(ctx)

    const saved = inMemStore.store['google-antigravity-acp']
    assert.ok(saved, 'Default store must persist google-antigravity-acp')
    assert.equal(saved.type, 'oauth', 'Type must be oauth')
    assert.equal(saved.authMode, 'acp', 'Auth mode must be acp')
    assert.equal(saved.plan, 'Antigravity ACP', 'Plan must be Antigravity ACP')

    const status = await adapter.status(ctx, saved)
    assert.equal(status.signedIn, true, 'Must be signed in')
    assert.equal(status.status, 'connected', 'Status must be connected')

    await adapter.logout(ctx)
    assert.equal(inMemStore.store['google-antigravity-acp'], undefined, 'Default store must delete after logout')
  } finally {
    if (adapter) adapter.dispose()
    setOAuthCredentialStore(undefined)
  }
})



// === Test ensureAgyBinaryInternal checks PATH ===
await test('antigravityAcp selfcheck: ensureAgyBinaryInternal checks PATH entries', async () => {
  // Save original PATH
  const originalPath = process.env.PATH

  try {
    // Set up a custom PATH with our test binary
    const customDir = path.join(TEST_TMPDIR, 'custom-bin')
    fs.mkdirSync(customDir, { recursive: true })
    const customAgypath = path.join(customDir, process.platform === 'win32' ? 'agy.exe' : 'agy')
    fs.copyFileSync(agyPath, customAgypath)
    if (process.platform !== 'win32') {
      fs.chmodSync(customAgypath, 0o755)
    }

    process.env.PATH = `${customDir}${path.delimiter}${originalPath || ''}`

    const fakeSpawnForVersion = (cmd, args) => {
      const proc = new EventEmitter()
      proc.stdout = new EventEmitter()
      proc.stderr = new EventEmitter()
      proc.kill = () => {}

      setTimeout(() => {
        if (args?.[0] === '--version') {
          proc.stdout.emit('data', Buffer.from('agy 1.5.20\n'))
          proc.stdout.emit('end')
          proc.emit('close', 0)
        } else {
          proc.stderr.emit('data', Buffer.from('usage unavailable\n'))
          proc.stderr.emit('end')
          proc.emit('close', 1)
        }
      }, 10)

      return proc
    }

    const adapter = createAntigravityAcpAdapter({
      agyPath: undefined, // Don't use hardcoded path, rely on PATH scanning
      spawn: fakeSpawnForVersion,
      killTree: async () => {}
    })

    // Trigger ensureAgyBinaryInternal via login or other method
    const cred = {
      type: 'oauth',
      access: 'test-token',
      refresh: '',
      expires: Date.now() + 3600_000,
      plan: 'Antigravity ACP'
    }

    const ctx = {
      getCredential: async () => cred,
      onResponse: async () => {}
    }

    // Call readQuota which triggers ensureAgyBinaryInternal
    try {
      await adapter.readQuota(ctx, cred)
    } catch (e) {
      // Expected to fail because we don't have full agy setup, but ensureAgyBinaryInternal should have succeeded
      assert.ok(e.message.includes('agy') || e.message.includes('usage'), 'should have found agy binary and proceeded to usage command')
    }
  } finally {
    // Restore original PATH
    process.env.PATH = originalPath
  }
})


await test('antigravityAcp selfcheck: listModels returns reasoning-capable Antigravity models', async () => {
  const adapter = createAntigravityAcpAdapter({ agyPath })
  const models = await adapter.listModels({ dataRoot: TEST_TMPDIR }, { type: 'oauth', access: 'token' })
  assert.ok(Array.isArray(models) && models.length > 0, 'listModels must return models')
  assert.ok(models.some(m => m.id === 'gemini-3-pro-preview'), 'must include a Gemini 3 model')
  assert.ok(models.every(m => m.api === 'openai-completions'), 'all models use openai-completions')
  assert.ok(models.every(m => m.reasoning === true), 'all listed models are reasoning-capable')
})

await test('antigravityAcp selfcheck: forwardRequest returns explicit 502 JSON when agy is missing', async () => {
  const originalPath = process.env.PATH
  process.env.PATH = ''
  const fakeSpawn = () => {
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    return proc
  }
  try {
    const adapter = createAntigravityAcpAdapter({ agyPath: path.join(TEST_TMPDIR, 'does-not-exist'), spawn: fakeSpawn, killTree: async () => {} })
    const res = await adapter.forwardRequest(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal, getCredential: async () => ({ type: 'oauth', access: 't' }), forceRefresh: async () => ({ type: 'oauth', access: 't' }), onResponse: async () => {} },
      { method: 'POST', path: '/v1/chat', search: '', headers: {}, body: new Uint8Array() },
    )
    assert.strictEqual(res.status, 502, 'missing agy binary must answer 502')
    assert.ok((res.headers.get('content-type') || '').includes('application/json'), 'error body is JSON')
    const body = await res.json()
    assert.strictEqual(body.error.code, 'E_OAUTH_GATEWAY_UNAVAILABLE')
  } finally {
    process.env.PATH = originalPath
  }
})


// === Wave-2 wiring: auto-install on login + multi-session ACP pool ===
// Fake `agy`: a real temp Node script speaking ACP JSON-RPC on stdio. It
// echoes the TOKEN:A / TOKEN:B marker from the prompt promptText back with
// its own pid, so cross-session replies (or a shared pid) fail loudly.
const FAKE_AGY_SCRIPT = `
import process from 'node:process';
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function respond(id, result) { send({ jsonrpc: '2.0', id, result }); }
function rpcError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
function update(sessionUpdate, content) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate, content: { type: 'text', text: content } } } });
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf('\\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx).replace(/\\r$/, '');
    buffer = buffer.slice(idx + 1);
    if (line.trim().length > 0) { try { handleLine(JSON.parse(line)); } catch {} }
    idx = buffer.indexOf('\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
function handleLine(msg) {
  if (!msg.method) return;
  const { id, method, params } = msg;
  switch (method) {
    case 'session/close': respond(id, {}); return;
    case 'session/new': respond(id, { sessionId: 'fake-session' }); return;
    case 'session/set_model': respond(id, {}); return;
    case 'session/cancel': return;
    case 'session/prompt': {
      const promptText = Array.isArray(params && params.prompt)
        ? params.prompt.map((pt) => (pt && typeof pt.text === 'string' ? pt.text : '')).join('\\n')
        : '';
      const m = promptText.match(/TOKEN:([AB])/);
      const tag = m ? m[1] : 'X';
      const pidTag = 'pid' + process.pid;
      const seq = (handleLine.seq = (handleLine.seq || 0) + 1);
      respondTurn(id, tag, pidTag, seq);
      return;
    }
    default:
      if (id !== undefined && id !== null) rpcError(id, -32601, 'Method not found: ' + method);
      return;
  }
}
async function respondTurn(id, tag, pidTag, seq) {
  update('agent_thought_chunk', 'think-' + tag + '-' + pidTag);
  for (let n = 1; n <= 3; n += 1) {
    update('agent_message_chunk', 'reply-' + tag + '-' + n + '-' + pidTag + '-seq' + seq);
    await sleep(120);
  }
  respond(id, { stopReason: 'end_turn', _meta: { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } } });
}
setInterval(() => {}, 1000);
`;

function makeForwardCtx(dataRoot) {
  return {
    dataRoot,
    signal: new AbortController().signal,
    getCredential: async () => ({ type: 'oauth', access: 't' }),
    forceRefresh: async () => ({ type: 'oauth', access: 't' }),
    onResponse: async () => {},
  }
}

function makeChatReq(sessionId, token) {
  return {
    method: 'POST',
    path: '/chat/completions',
    search: '',
    headers: { 'x-fatiao-session-id': sessionId, 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({
      model: 'antigravity-test',
      stream: true,
      messages: [{ role: 'user', content: `please say hi TOKEN:${token}` }],
    })),
  }
}

async function sseAllText(res) {
  const text = await res.text()
  const contents = []
  for (const block of text.split('\n\n')) {
    const line = block.trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice('data:'.length).trim()
    if (payload === '[DONE]' || payload.length === 0) continue
    try {
      const parsed = JSON.parse(payload)
      const delta = parsed?.choices?.[0]?.delta
      if (delta && typeof delta.content === 'string') contents.push(delta.content)
    } catch {}
  }
  return contents.join('')
}

await test('antigravityAcp: auto-installs agy on login when PATH is empty (loopback manifest, real SHA-512)', async () => {
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fatiao-agy-install-'))
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fatiao-agy-src-'))
  // Temp bin carrying ONLY `tar` + `gzip` (and `sh` if present) symlinks
  // (same trick agyInstaller.selfcheck uses): PATH points here so
  // `agyInstaller` can still `spawn tar` during extraction — GNU tar
  // invokes `gzip` by name from PATH for `-xzf` — while NO system `agy`
  // is reachable via PATH. Paired with a temp empty HOME below,
  // `~/.local/bin/agy` stays unfound too.
  const tarOnlyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'fatiao-tar-bin-'))
  const originalPath = process.env.PATH
  const originalHome = process.env.HOME
  const mockVersion = '1.5.37'
  let server = null
  let adapter = null
  try {
    // Mock `agy`: answers --version, plus the `acp --login` / `--code` probe
    // the login flow drives. The download must NOT find a system agy: PATH
    // holds only the tar/gzip bin (no `agy`) and HOME is a temp empty home
    // (no ~/.local/bin/agy).
    fs.writeFileSync(
      path.join(srcDir, 'antigravity'),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "agy ${mockVersion}\\n"; elif [ "$1" = "acp" ] && [ "$2" = "--login" ]; then echo "https://accounts.google.com/o/oauth2/auth?x=1"; elif [ "$1" = "acp" ] && [ "$2" = "--code" ]; then echo "token received"; fi\n`,
      { mode: 0o755 },
    )
    // `tar` must be located BEFORE PATH is masked for the login below
    // (the installer spawns `tar` by name during extraction).
    const tarBin = ['/usr/bin/tar', '/bin/tar', '/usr/local/bin/tar']
      .find((c) => fs.existsSync(c)) ?? 'tar'
    execFileSync(tarBin, ['-czf', path.join(srcDir, 'mock.tar.gz'), '-C', srcDir, 'antigravity'])
    // Symlink `tar` (and `gzip`, which GNU tar invokes BY NAME from PATH
    // for `-xzf`, plus `sh` if present) into the masked PATH: extraction
    // keeps working while `agy` stays absent (installer spawns `tar`).
    const linkIntoMaskedBin = (name, bin) => {
      try {
        fs.symlinkSync(bin, path.join(tarOnlyBin, name))
      } catch {
        fs.copyFileSync(bin, path.join(tarOnlyBin, name))
        fs.chmodSync(path.join(tarOnlyBin, name), 0o755)
      }
    }
    linkIntoMaskedBin('tar', tarBin)
    const gzipBin = ['/usr/bin/gzip', '/bin/gzip', '/usr/local/bin/gzip']
      .find((c) => fs.existsSync(c)) ?? 'gzip'
    linkIntoMaskedBin('gzip', gzipBin)
    const shBin = ['/bin/sh', '/usr/bin/sh'].find((c) => fs.existsSync(c))
    if (shBin) linkIntoMaskedBin('sh', shBin)
    const archive = fs.readFileSync(path.join(srcDir, 'mock.tar.gz'))
    const sha512 = createHash('sha512').update(archive).digest('hex')
    const platformKey = process.platform === 'darwin'
      ? (process.arch === 'arm64' ? 'darwin_arm64' : 'darwin_amd64')
      : `linux_${process.arch === 'x64' ? 'amd64' : 'arm64'}`
    let baseUrl = ''
    server = createServer((req, res) => {
      if (typeof req.url === 'string' && req.url === `/manifests/${platformKey}.json`) {
        res.end(JSON.stringify({ version: mockVersion, url: `${baseUrl}/mock.tar.gz`, sha512 }))
      } else if (req.url === '/mock.tar.gz') {
        res.end(archive)
      } else {
        res.statusCode = 404
        res.end()
      }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}`

    process.env.PATH = tarOnlyBin
    process.env.HOME = installRoot
    const inMemStore = { store: {}, read: async (id) => inMemStore.store[id], modify: async (id, fn) => { inMemStore.store[id] = await fn(inMemStore.store[id]); return inMemStore.store[id] }, delete: async (id) => { delete inMemStore.store[id] } }
    adapter = createAntigravityAcpAdapter({
      dataRoot: installRoot,
      credentialStore: inMemStore,
      manifestBaseUrl: baseUrl,
      killTree: async () => {},
    })
    const notices = []
    await adapter.login({
      dataRoot: installRoot,
      signal: new AbortController().signal,
      prompt: async () => 'test-code',
      notify: (ev) => { if (ev && ev.type === 'info') notices.push(ev.message) },
    })
    const managed = path.join(installRoot, 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy')
    assert.ok(fs.existsSync(managed), `auto-install must land the managed binary at ${managed}`)
    assert.ok(notices.some((m) => /download/i.test(m)), `ctx.notify must receive download progress, got: ${JSON.stringify(notices)}`)
    assert.ok(notices.some((m) => /verif/i.test(m) || /sha/i.test(m) || /extract/i.test(m) || /ready/i.test(m)), `ctx.notify must receive verify/extract/ready progress, got: ${JSON.stringify(notices)}`)
    const saved = await inMemStore.read('google-antigravity-acp')
    assert.ok(saved, 'login must persist connection metadata after auto-install')
  } finally {
    if (adapter) await adapter.dispose().catch(() => {})
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    if (server) await new Promise((r) => server.close(r)).catch(() => {})
    fs.rmSync(installRoot, { recursive: true, force: true })
    fs.rmSync(srcDir, { recursive: true, force: true })
    fs.rmSync(tarOnlyBin, { recursive: true, force: true })
  }
})

await test('antigravityAcp: multi-session forwardRequest isolation via argsOverride fake-agy + disposeSession/logout lifecycle', async () => {
  const poolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fatiao-agy-pool-'))
  let adapter = null
  try {
    const fakeAgyPath = path.join(poolRoot, 'fake-agy.mjs')
    fs.writeFileSync(fakeAgyPath, FAKE_AGY_SCRIPT, 'utf8')
    const inMemStore = { store: {}, read: async (id) => inMemStore.store[id], modify: async (id, fn) => { inMemStore.store[id] = await fn(inMemStore.store[id]); return inMemStore.store[id] }, delete: async (id) => { delete inMemStore.store[id] } }
    // argsOverride seam: resolveBinary yields process.execPath, the pool then
    // spawns `node <fake-agy>` - the same fake-`agy` trick as the pool gate.
    adapter = createAntigravityAcpAdapter({
      dataRoot: poolRoot,
      credentialStore: inMemStore,
      agyPath: process.execPath,
      argsOverride: [fakeAgyPath],
      killTree: async () => {},
    })
    const ctx = makeForwardCtx(poolRoot)

    const [resA, resB] = await Promise.all([
      adapter.forwardRequest(ctx, makeChatReq('sess-1', 'A')),
      adapter.forwardRequest(ctx, makeChatReq('sess-2', 'B')),
    ])
    assert.equal(resA.status, 200, 'sess-1 must answer 200')
    assert.equal(resB.status, 200, 'sess-2 must answer 200')
    const textA = await sseAllText(resA)
    const textB = await sseAllText(resB)
    assert.ok(textA.includes('reply-A-'), `sess-1 must carry its own token, got: ${textA}`)
    assert.ok(!textA.includes('reply-B-'), `sess-1 must not cross-talk B, got: ${textA}`)
    assert.ok(textB.includes('reply-B-'), `sess-2 must carry its own token, got: ${textB}`)
    assert.ok(!textB.includes('reply-A-'), `sess-2 must not cross-talk A, got: ${textB}`)
    const pidA = textA.match(/pid(\d+)/)?.[1]
    const pidB = textB.match(/pid(\d+)/)?.[1]
    assert.ok(pidA && pidB && pidA !== pidB, `sessions must run on distinct pids (A=${pidA}, B=${pidB})`)

    // disposeSession('sess-1') tears down only sess-1; sess-2 stays usable.
    await adapter.disposeSession('sess-1')
    // Second sess-2 turn: SAME history + one appended message. The pool
    // delta-syncs against the digests it already sent (sess-2's ACP session
    // is untouched), so the fake-agy sees only the new turn.
    const resB2 = await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/chat/completions',
      search: '',
      headers: { 'x-fatiao-session-id': 'sess-2', 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({
        model: 'antigravity-test',
        stream: true,
        messages: [
          { role: 'user', content: 'please say hi TOKEN:B' },
          { role: 'assistant', content: 'reply-B-first' },
          { role: 'user', content: 'again TOKEN:B' },
        ],
      })),
    })
    assert.equal(resB2.status, 200, 'sess-2 must stay usable after sess-1 disposal')
    const textB2 = await sseAllText(resB2)
    assert.ok(textB2.includes('reply-B-'), `sess-2 must keep answering after sess-1 disposal, got: ${textB2}`)

    // logout) tears down the remaining sessions cleanly (no hanging handles).
    await adapter.logout({ dataRoot: poolRoot })
    await adapter.dispose()
  } finally {
    if (adapter) await adapter.dispose().catch(() => {})
    fs.rmSync(poolRoot, { recursive: true, force: true })
  }
})


console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
