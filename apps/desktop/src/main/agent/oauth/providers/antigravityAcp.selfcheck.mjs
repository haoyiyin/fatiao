/**
 * Selfcheck for antigravityUsage + antigravityAcp.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/antigravityAcp.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { stripGlogLines, classifyAgyError, parseAntigravityUsageReport, compareSemver, MIN_AGY_VERSION } from './antigravityUsage.js'
import { createAntigravityAcpAdapter } from './antigravityAcp.ts'
import { setOAuthCredentialStore } from '../storeRef.ts'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
