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
import { stripGlogLines, classifyAgyError, parseAntigravityUsageReport, parseAntigravityModelsOutput, ANTIGRAVITY_FALLBACK_MODELS, compareSemver, MIN_AGY_VERSION } from './antigravityUsage.js'
import { createAntigravityAcpAdapter } from './antigravityAcp.ts'
import { isFallbackModelList } from './shared.ts'
import { setOAuthCredentialStore } from '../storeRef.ts'
import { clearDeadAgySignIns, isAgySignInDead, markAgySignInDead } from '../../acp/acpRuntimeDirs.js'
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
const ISOLATED_HOME = path.join(TEST_TMPDIR, 'isolated-home')
fs.mkdirSync(ISOLATED_HOME, { recursive: true })
const missingSignInReader = async () => ({ state: 'missing' })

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

test('classifyAgyError: AUTH_REQUIRED for agy 1.5.30 sign-in prompt', () => {
  const result = classifyAgyError('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.')
  assert.strictEqual(result.kind, 'AUTH_REQUIRED')
  for (const variant of ['not signed in', 'sign-in required', 'sign in required', 'please sign in', 'sign in to continue']) {
    assert.strictEqual(classifyAgyError(variant).kind, 'AUTH_REQUIRED', `expected AUTH_REQUIRED for: ${variant}`)
  }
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

test('parseAntigravityUsageReport: agy usage --json envelope with 5h/weekly windows', () => {
  const json = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', remaining_fraction: 0.75, reset_time: '2026-12-07T05:00:00Z' },
              { id: 'gemini-weekly', remaining_fraction: 0.25, reset_time: '2026-12-14T00:00:00Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { window: '5h', remaining_fraction: 0.4, reset_time: '2026-12-07T05:00:00Z' },
              { window: 'weekly', remaining_fraction: 0.1, reset_time: '2026-12-14T00:00:00Z' },
              { window: '5h', disabled: true, remaining_fraction: 0, reset_time: '2026-12-07T05:00:00Z' },
            ],
          },
        ],
      },
    },
  })
  const snap = parseAntigravityUsageReport(json)
  assert.strictEqual(snap.status, 'ok')
  assert.strictEqual(snap.windows.length, 4, `expected 4 windows (disabled skipped), got ${JSON.stringify(snap.windows)}`)
  const names = snap.windows.map((w) => w.name)
  for (const expected of ['Gemini · 5h', 'Gemini · 7d', 'Claude/GPT · 5h', 'Claude/GPT · 7d']) {
    assert.ok(names.includes(expected), `expected ${expected} in ${JSON.stringify(names)}`)
  }
  const g5 = snap.windows.find((w) => w.name === 'Gemini · 5h')
  assert.strictEqual(g5.id, 'gemini-5h')
  assert.strictEqual(g5.used, 25)
  assert.strictEqual(g5.limit, 100)
  assert.strictEqual(g5.spanSeconds, 18000)
  assert.strictEqual(g5.status, 'ok')
  const g7 = snap.windows.find((w) => w.name === 'Gemini · 7d')
  assert.strictEqual(g7.used, 75)
  assert.strictEqual(g7.spanSeconds, 604800)
  const c5 = snap.windows.find((w) => w.name === 'Claude/GPT · 5h')
  assert.strictEqual(c5.id, 'pool-claude-and-gpt-models-5h')
  assert.strictEqual(c5.used, 60)
  const c7 = snap.windows.find((w) => w.name === 'Claude/GPT · 7d')
  assert.strictEqual(c7.used, 90)
  assert.strictEqual(c7.status, 'warn')
})

test('parseAntigravityUsageReport: ERROR envelope is classified', () => {
  const json = JSON.stringify({ status: 'ERROR', error: 'not logged in' })
  const snap = parseAntigravityUsageReport(json)
  assert.strictEqual(snap.status, 'error')
  assert.ok(snap.error && snap.error.includes('Authentication required'), `got: ${snap.error}`)
})

// === parseAntigravityModelsOutput ===
test('parseAntigravityModelsOutput: columnar text output', () => {
  const raw = [
    'I0101 12:00:00.000 main.go log.go',
    'Fetching available models...',
    'MODEL                     DISPLAY NAME',
    '----------------------------------------',
    'gemini-4-neon-xhigh  Gemini 4 Neon (XHigh)',
    'claude-sonnet-5-5-medium  Claude Sonnet 5.5 (Medium)',
    'gemini-4-neon-xhigh  Gemini 4 Neon (XHigh)',
    'Error: some warning',
    'This is just prose with words',
  ].join('\n')
  const models = parseAntigravityModelsOutput(raw)
  assert.deepStrictEqual(models.map((m) => m.id), ['gemini-4-neon-xhigh', 'claude-sonnet-5-5-medium'])
  assert.strictEqual(models[0].name, 'Gemini 4 Neon (XHigh)')
  assert.strictEqual(models[0].api, 'openai-completions')
  assert.strictEqual(models[0].reasoning, true)
  assert.deepStrictEqual(models[0].input, ['text', 'image'])
  assert.strictEqual(models[0].contextWindow, 1_048_576)
  assert.strictEqual(models[0].maxTokens, 65_536)
  assert.strictEqual(models[1].contextWindow, 1_000_000)
  assert.strictEqual(models[1].maxTokens, 64_000)
  const extra = parseAntigravityModelsOutput([
    'claude-sonnet-4-6  Claude Sonnet 4.6',
    'gemini-4-carbon-high  Gemini 4 Carbon (High)',
    'gpt-oss-120b  GPT OSS 120B',
  ].join('\n'))
  assert.strictEqual(extra.find((m) => m.id === 'claude-sonnet-4-6')?.contextWindow, 250_000)
  assert.strictEqual(extra.find((m) => m.id === 'gemini-4-carbon-high')?.maxTokens, 262_144)
  assert.strictEqual(extra.find((m) => m.id === 'gpt-oss-120b')?.contextWindow, 131_072)
})

test('parseAntigravityModelsOutput: JSON shapes', () => {
  const envelope = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'models',
      data: {
        models: [
          { slug: 'gemini-4-neon-high', display_name: 'Gemini 4 Neon (High)' },
          { id: 'gpt-oss-120b', name: 'GPT OSS 120B' },
        ],
      },
    },
  })
  const fromEnvelope = parseAntigravityModelsOutput(envelope)
  assert.deepStrictEqual(fromEnvelope.map((m) => m.id), ['gemini-4-neon-high', 'gpt-oss-120b'])
  assert.strictEqual(fromEnvelope[0].name, 'Gemini 4 Neon (High)')
  assert.strictEqual(fromEnvelope[1].contextWindow, 131_072)

  const directArray = parseAntigravityModelsOutput(JSON.stringify([{ id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5' }]))
  assert.strictEqual(directArray.length, 1)
  assert.strictEqual(directArray[0].contextWindow, 1_000_000)

  const wrappedModels = parseAntigravityModelsOutput(JSON.stringify({ models: [{ slug: 'gemini-2.5-pro' }] }))
  assert.strictEqual(wrappedModels.length, 1)
  assert.strictEqual(wrappedModels[0].name, 'gemini-2.5-pro')

  const wrappedData = parseAntigravityModelsOutput(JSON.stringify({ data: [{ slug: 'gemini-2.5-flash' }] }))
  assert.strictEqual(wrappedData.length, 1)
})

test('parseAntigravityModelsOutput: rejects error-only output', () => {
  assert.deepStrictEqual(parseAntigravityModelsOutput('Error: not logged in'), [])
  assert.deepStrictEqual(parseAntigravityModelsOutput('Fetching available models...\n'), [])
  assert.deepStrictEqual(parseAntigravityModelsOutput(''), [])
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
      homeDir: ISOLATED_HOME,
      signInReader: missingSignInReader,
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
      dataRoot: TEST_TMPDIR,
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

await test('antigravityAcp selfcheck: readQuota returns expired (not a JSON parse error) on agy sign-in prompt', async () => {
  const signInMsg = 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.'
  const makeAdapter = (stderrMsg) => {
    const fakeSpawn = (_cmd, args) => {
      const proc = new EventEmitter()
      proc.stdout = new EventEmitter()
      proc.stderr = new EventEmitter()
      proc.kill = () => {}
      setTimeout(() => {
        if (args[0] === '--version') {
          proc.stdout.emit('data', Buffer.from('agy 1.5.30\n'))
          proc.emit('close', 0)
        } else if (args[0] === 'usage' && args[1] === '--json') {
          proc.stderr.emit('data', Buffer.from(`${stderrMsg}\n`))
          proc.emit('close', 1)
        } else {
          proc.stderr.emit('data', Buffer.from(`${stderrMsg}\n`))
          proc.emit('close', 1)
        }
      }, 5)
      return proc
    }
    return createAntigravityAcpAdapter({ agyPath, homeDir: ISOLATED_HOME, signInReader: missingSignInReader, spawn: fakeSpawn, killTree: async () => {} })
  }
  const adapter = makeAdapter(signInMsg)
  try {
    const snap = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(snap.status, 'expired', `expected expired, got ${snap.status}: ${snap.error}`)
    assert.ok(snap.error?.includes('Authentication required'), `got: ${snap.error}`)
    assert.ok(!snap.error?.includes('Failed to parse'), `must not surface a JSON parse error, got: ${snap.error}`)
    assert.ok(snap.readAt, 'expired snapshot must carry readAt')
    assert.strictEqual(snap.source, 'unavailable')
    assert.deepStrictEqual(snap.windows, [])
  } finally {
    await adapter.dispose()
  }
  // Non-auth classes stay `error` (only AUTH_REQUIRED maps to expired).
  const licenseAdapter = makeAdapter('403: #3501 license_refused')
  try {
    const snap = await licenseAdapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(snap.status, 'error', `LICENSE_REFUSED must stay error, got ${snap.status}`)
    assert.ok(snap.readAt)
  } finally {
    await licenseAdapter.dispose()
  }
})

await test('antigravityAcp selfcheck: readQuota invokes usage --json', async () => {
  const calls = []
  const report = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', remaining_fraction: 0.5, reset_time: '2026-12-07T05:00:00Z' }] },
        ],
      },
    },
  })
  const fakeSpawn = (_cmd, args) => {
    calls.push(args)
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    setTimeout(() => {
      if (args[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.5.22\n'))
        proc.emit('close', 0)
      } else if (args[0] === 'usage' && args[1] === '--json') {
        proc.stdout.emit('data', Buffer.from(report))
        proc.emit('close', 0)
      } else {
        proc.stderr.emit('data', Buffer.from('unexpected args\n'))
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }
  const adapter = createAntigravityAcpAdapter({ agyPath, homeDir: ISOLATED_HOME, signInReader: missingSignInReader, spawn: fakeSpawn, killTree: async () => {} })
  try {
    const snap = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(snap.status, 'ok')
    assert.strictEqual(snap.windows.length, 1)
    assert.ok(calls.some((a) => a[0] === 'usage' && a[1] === '--json'), `expected usage --json, got ${JSON.stringify(calls)}`)
  } finally {
    await adapter.dispose()
  }
})

await test('antigravityAcp selfcheck: readQuota falls back to -p /usage --output-format json on unknown flag', async () => {
  const calls = []
  const report = JSON.stringify({
    groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0.5, reset_time: '2026-12-07T05:00:00Z' }] }],
  })
  const fakeSpawn = (_cmd, args) => {
    calls.push(args)
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    setTimeout(() => {
      if (args[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.5.20\n'))
        proc.emit('close', 0)
      } else if (args[0] === 'usage') {
        proc.stderr.emit('data', Buffer.from('Error: unknown flag: --json\n'))
        proc.emit('close', 1)
      } else if (args[0] === '-p' && args[1] === '/usage') {
        proc.stdout.emit('data', Buffer.from(report))
        proc.emit('close', 0)
      } else {
        proc.stderr.emit('data', Buffer.from('unexpected args\n'))
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }
  const adapter = createAntigravityAcpAdapter({ agyPath, homeDir: ISOLATED_HOME, signInReader: missingSignInReader, spawn: fakeSpawn, killTree: async () => {} })
  try {
    const snap = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(snap.status, 'ok')
    assert.strictEqual(snap.windows.length, 1)
    assert.ok(
      calls.some((a) => a[0] === '-p' && a[1] === '/usage' && a[2] === '--output-format' && a[3] === 'json'),
      `expected -p /usage fallback, got ${JSON.stringify(calls)}`,
    )
  } finally {
    await adapter.dispose()
  }
})

await test('antigravityAcp selfcheck: listModels uses dynamic agy models output', async () => {
  const calls = []
  const fakeSpawn = (_cmd, args) => {
    calls.push(args)
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    setTimeout(() => {
      if (args[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.5.22\n'))
        proc.emit('close', 0)
      } else if (args.length >= 3 && args[args.length - 3] === '--settings' && args[args.length - 2] === '{"modelProvider":""}' && args[args.length - 1] === 'models') {
        proc.stdout.emit('data', Buffer.from('gemini-4-neon-xhigh  Gemini 4 Neon (XHigh)\nclaude-sonnet-5-5-medium  Claude Sonnet 5.5 (Medium)\n'))
        proc.emit('close', 0)
      } else {
        proc.stderr.emit('data', Buffer.from('unexpected args\n'))
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }
  const adapter = createAntigravityAcpAdapter({ agyPath, homeDir: ISOLATED_HOME, spawn: fakeSpawn, killTree: async () => {} })
  try {
    const models = await adapter.listModels({ dataRoot: TEST_TMPDIR }, { type: 'oauth', access: 'token' })
    assert.deepStrictEqual(models.map((m) => m.id), ['gemini-4-neon-xhigh', 'claude-sonnet-5-5-medium'])
    assert.ok(models.every((m) => m.api === 'openai-completions' && m.reasoning === true))
    assert.ok(calls.some((a) => a.length === 3 && a[0] === '--settings' && a[1] === '{"modelProvider":""}' && a[2] === 'models'), `expected agy --settings models call, got ${JSON.stringify(calls)}`)
    assert.ok(!calls.some((a) => a.length === 1 && a[0] === 'models'), 'supported binary must not need plain models fallback')
  } finally {
    await adapter.dispose()
  }
})

await test('antigravityAcp selfcheck: listModels falls back when agy is missing or fails', async () => {
  const fallbackIds = ANTIGRAVITY_FALLBACK_MODELS.map((m) => m.id)
  const missingAdapter = createAntigravityAcpAdapter({
    agyPath: path.join(TEST_TMPDIR, 'missing-agy'),
    spawn: () => { throw new Error('spawn should not be called for missing path') },
    killTree: async () => {},
  })
  try {
    const models = await missingAdapter.listModels({ dataRoot: TEST_TMPDIR }, { type: 'oauth', access: 'token' })
    assert.deepStrictEqual(models.map((m) => m.id), fallbackIds)
  } finally {
    await missingAdapter.dispose()
  }

  const failingSpawn = (_cmd, args) => {
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    setTimeout(() => {
      if (args[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.5.22\n'))
        proc.emit('close', 0)
      } else {
        proc.stderr.emit('data', Buffer.from('Error: not logged in\n'))
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }
  const failingAdapter = createAntigravityAcpAdapter({ agyPath, spawn: failingSpawn, killTree: async () => {} })
  try {
    const models = await failingAdapter.listModels({ dataRoot: TEST_TMPDIR }, { type: 'oauth', access: 'token' })
    assert.deepStrictEqual(models.map((m) => m.id), fallbackIds)
  } finally {
    await failingAdapter.dispose()
  }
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


// === Issue #56: interactive single-process login (agy >= 1.6.1) + legacy fallback ===
function makeInMemStore() {
  const inMemStore = {
    store: {},
    read: async (id) => inMemStore.store[id],
    modify: async (id, fn) => { inMemStore.store[id] = await fn(inMemStore.store[id]); return inMemStore.store[id] },
    delete: async (id) => { delete inMemStore.store[id] },
  }
  return inMemStore
}

function makeInteractiveFakeSpawn({ promptExitCode = 0, successText = 'Success: logged in\n' } = {}) {
  const spawnedArgs = []
  const receivedStdin = []
  let loginProc = null
  const fakeSpawn = (_cmd, args) => {
    spawnedArgs.push([...args])
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.pid = 4242
    proc.kill = () => {}
    if (args[0] === '--version') {
      setTimeout(() => {
        proc.stdout.emit('data', Buffer.from('agy 1.6.1\n'))
        proc.emit('close', 0)
      }, 5)
      return proc
    }
    if (args[0] === 'acp' && args[1] === '--login') {
      const stdin = new EventEmitter()
      stdin.writable = true
      stdin.destroyed = false
      stdin.writableEnded = false
      let input = ''
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        stdin.writable = false
        stdin.writableEnded = true
        proc.stdout.emit('data', Buffer.from(successText))
        proc.emit('close', promptExitCode)
      }
      stdin.write = (chunk) => {
        input += String(chunk)
        receivedStdin.push(String(chunk))
        if (input.includes('\n')) {
          setTimeout(finish, 5)
        }
        return true
      }
      stdin.end = () => {
        stdin.writableEnded = true
      }
      proc.stdin = stdin
      loginProc = proc
      setTimeout(() => {
        proc.stdout.emit(
          'data',
          Buffer.from('Open this URL to sign in: https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz\n')
        )
      }, 5)
      return proc
    }
    // Any --code call in an interactive test is unexpected: fail loudly.
    setTimeout(() => {
      proc.stderr.emit('data', Buffer.from('unexpected args: ' + args.join(' ') + '\n'))
      proc.emit('close', 1)
    }, 5)
    return proc
  }
  return { fakeSpawn, spawnedArgs, receivedStdin, getLoginProc: () => loginProc }
}

for (const scenario of [
  {
    label: 'callback URL ?code=',
    promptValue: 'https://localhost:1234/callback?code=4%2Ftest_code&scope=email%20profile',
    expectedCode: '4/test_code',
  },
  {
    label: 'callback URL #code=',
    promptValue: 'https://localhost:1234/callback#code=4%2Ffrag_code&state=abc',
    expectedCode: '4/frag_code',
  },
  {
    label: 'raw code',
    promptValue: '  4/raw_code  ',
    expectedCode: '4/raw_code',
  },
]) {
  await test(`antigravityAcp: interactive agy 1.6.1 login via stdin (${scenario.label})`, async () => {
    const { fakeSpawn, spawnedArgs, receivedStdin } = makeInteractiveFakeSpawn()
    const store = makeInMemStore()
    const adapter = createAntigravityAcpAdapter({
      agyPath,
      credentialStore: store,
      spawn: fakeSpawn,
      killTree: async () => {},
    })
    const notices = []
    const openedUrls = []
    try {
      await adapter.login({
        dataRoot: TEST_TMPDIR,
        signal: new AbortController().signal,
        prompt: async () => scenario.promptValue,
        notify: (ev) => notices.push(ev),
        openExternal: async (url) => { openedUrls.push(url); return true },
      })
      assert.ok(notices.some((n) => n && n.type === 'auth_url' && n.url.includes('accounts.google.com')), 'must notify auth_url')
      assert.deepStrictEqual(openedUrls, [notices.find((n) => n && n.type === 'auth_url').url])
      assert.ok(spawnedArgs.some((a) => a[0] === 'acp' && a[1] === '--login'), 'must spawn acp --login')
      assert.ok(!spawnedArgs.some((a) => a[0] === 'acp' && a[1] === '--code'), 'interactive login must NOT spawn acp --code')
      assert.ok(receivedStdin.length >= 1, 'must write code to login process stdin')
      assert.strictEqual(receivedStdin.join(''), `${scenario.expectedCode}\n`, 'must submit extracted raw code')
      assert.ok(await store.read('google-antigravity-acp'), 'login must persist connection metadata')
    } finally {
      await adapter.dispose().catch(() => {})
    }
  })
}

await test('antigravityAcp: cancellation during promptForCode kills running agy acp --login process', async () => {
  const { fakeSpawn, spawnedArgs } = makeInteractiveFakeSpawn()
  const killedPids = []
  const adapter = createAntigravityAcpAdapter({
    agyPath,
    credentialStore: makeInMemStore(),
    spawn: fakeSpawn,
    killTree: async (pid) => { killedPids.push(pid) },
  })
  const controller = new AbortController()
  try {
    await assert.rejects(
      () => adapter.login({
        dataRoot: TEST_TMPDIR,
        signal: controller.signal,
        prompt: (req) => new Promise((_resolve, reject) => {
          const abort = () => reject(req.signal.reason instanceof Error ? req.signal.reason : new Error('aborted'))
          if (req.signal.aborted) { abort(); return }
          req.signal.addEventListener('abort', abort, { once: true })
          setTimeout(() => controller.abort(new Error('Login cancelled by user')), 10)
        }),
        notify: () => {},
      }),
      /cancel/i
    )
    assert.ok(spawnedArgs.some((a) => a[0] === 'acp' && a[1] === '--login'), 'must have spawned acp --login')
    assert.ok(killedPids.includes(4242), `must kill running login process tree, killed=${JSON.stringify(killedPids)}`)
  } finally {
    await adapter.dispose().catch(() => {})
  }
})

await test('antigravityAcp: legacy two-step fallback when acp --login exits 0 immediately', async () => {
  const calls = []
  const fakeSpawn = (_cmd, args) => {
    calls.push([...args])
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    proc.pid = 5151
    setTimeout(() => {
      if (args[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.6.0\n'))
        proc.emit('close', 0)
      } else if (args[0] === 'acp' && args[1] === '--login') {
        proc.stdout.emit('data', Buffer.from('https://accounts.google.com/o/oauth2/auth?x=1\n'))
        proc.emit('close', 0)
      } else if (args[0] === 'acp' && args[1] === '--code') {
        proc.stdout.emit('data', Buffer.from('token received\n'))
        proc.emit('close', 0)
      } else {
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }
  const store = makeInMemStore()
  const adapter = createAntigravityAcpAdapter({
    agyPath,
    credentialStore: store,
    spawn: fakeSpawn,
    killTree: async () => {},
  })
  try {
    await adapter.login({
      dataRoot: TEST_TMPDIR,
      signal: new AbortController().signal,
      prompt: async () => 'https://localhost/cb?code=4%2Flegacy_code&scope=x',
      notify: () => {},
    })
    assert.ok(calls.some((a) => a[0] === 'acp' && a[1] === '--login'), 'must attempt acp --login')
    const codeCall = calls.find((a) => a[0] === 'acp' && a[1] === '--code')
    assert.ok(codeCall, 'legacy fallback must spawn acp --code')
    assert.strictEqual(codeCall[2], '4/legacy_code', 'fallback must pass extracted code')
    assert.ok(await store.read('google-antigravity-acp'), 'legacy fallback must persist metadata')
  } finally {
    await adapter.dispose().catch(() => {})
  }
})

await test('antigravityAcp selfcheck: listModels fallback is marked via markFallbackModelList', async () => {
  const adapter = createAntigravityAcpAdapter({
    agyPath: path.join(TEST_TMPDIR, 'missing-agy-fallback-mark'),
    spawn: () => { throw new Error('spawn should not be called for missing path') },
    killTree: async () => {},
  })
  try {
    const models = await adapter.listModels({ dataRoot: TEST_TMPDIR }, { type: 'oauth', access: 'token' })
    assert.strictEqual(isFallbackModelList(models), true, 'offline fallback must be marked')
  } finally {
    await adapter.dispose().catch(() => {})
  }
})

await test('antigravityAcp selfcheck: agy spawns default-disable auto-updater and honor explicit override', async () => {
  const originalDisable = process.env.AGY_CLI_DISABLE_AUTO_UPDATE
  const makeFakeSpawn = (captured) => (_cmd, args, opts) => {
    captured.push({ args: [...args], env: opts?.env })
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    proc.pid = 6001
    setTimeout(() => {
      if (args[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.5.30\n'))
        proc.emit('close', 0)
      } else if (args[0] === 'acp' && args[1] === '--login') {
        proc.stdout.emit('data', Buffer.from('https://accounts.google.com/o/oauth2/auth?x=1\n'))
        proc.emit('close', 0)
      } else if (args[0] === 'acp' && args[1] === '--code') {
        proc.stdout.emit('data', Buffer.from('token received\n'))
        proc.emit('close', 0)
      } else if (args[0] === 'usage' && args[1] === '--json') {
        const report = JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', remaining_fraction: 0.5, reset_time: '2026-12-07T05:00:00Z' }] }] },
          },
        })
        proc.stdout.emit('data', Buffer.from(report))
        proc.emit('close', 0)
      } else if (args[args.length - 1] === 'models') {
        proc.stdout.emit('data', Buffer.from('gemini-4-neon-xhigh  Gemini 4 Neon (XHigh)\n'))
        proc.emit('close', 0)
      } else {
        proc.stderr.emit('data', Buffer.from('unexpected args\n'))
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }

  try {
    for (const scenario of [
      { label: 'default', processValue: undefined, expected: 'true' },
      { label: 'override', processValue: 'false', expected: 'false' },
    ]) {
      if (scenario.processValue === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE
      else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = scenario.processValue

      const captured = []
      const adapter = createAntigravityAcpAdapter({
        agyPath,
        homeDir: ISOLATED_HOME,
        signInReader: missingSignInReader,
        credentialStore: makeInMemStore(),
        spawn: makeFakeSpawn(captured),
        killTree: async () => {},
      })
      try {
        await adapter.login({
          dataRoot: TEST_TMPDIR,
          signal: new AbortController().signal,
          prompt: async () => 'https://localhost/cb?code=4%2Fenv_code&scope=x',
          notify: () => {},
        })
        const loginCall = captured.find((c) => c.args[0] === 'acp' && c.args[1] === '--login')
        assert.ok(loginCall, `${scenario.label}: expected acp --login spawn`)
        assert.equal(loginCall.env?.AGY_CLI_DISABLE_AUTO_UPDATE, scenario.expected, `${scenario.label}: login env`)

        captured.length = 0
        await adapter.readQuota(
          { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
          { type: 'oauth', access: 'token' },
        )
        const usageCall = captured.find((c) => c.args[0] === 'usage' && c.args[1] === '--json')
        assert.ok(usageCall, `${scenario.label}: expected usage --json spawn`)
        assert.equal(usageCall.env?.AGY_CLI_DISABLE_AUTO_UPDATE, scenario.expected, `${scenario.label}: readQuota env`)

        captured.length = 0
        await adapter.listModels({ dataRoot: TEST_TMPDIR }, { type: 'oauth', access: 'token' })
        const modelsCall = captured.find((c) => c.args[c.args.length - 1] === 'models')
        assert.ok(modelsCall, `${scenario.label}: expected models spawn`)
        assert.ok(modelsCall.args.includes('--settings'), `${scenario.label}: listModels must pass --settings before models`)
        assert.equal(modelsCall.env?.AGY_CLI_DISABLE_AUTO_UPDATE, scenario.expected, `${scenario.label}: listModels env`)
      } finally {
        await adapter.dispose().catch(() => {})
      }
    }
  } finally {
    if (originalDisable === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE
    else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = originalDisable
  }
})


// === Wave-2B: background quota guard, dirs, renewal stall, temp isolation, updater/freshen ===
const USAGE_REPORT_JSON = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-5h', remaining_fraction: 0.5, reset_time: '2026-12-07T05:00:00Z' }],
        },
      ],
    },
  },
})
const MODELS_TEXT = 'gemini-4-neon-xhigh  Gemini 4 Neon (XHigh)\n'

function makeFakeProc() {
  const proc = new EventEmitter()
  proc.stdout = new EventEmitter()
  proc.stderr = new EventEmitter()
  proc.kill = () => {}
  return proc
}

function makeReportSpawn({ captures = [], onSpawn = null, report = USAGE_REPORT_JSON, models = MODELS_TEXT } = {}) {
  return (_cmd, args, opts = {}) => {
    const proc = makeFakeProc()
    captures.push({ args: [...args], env: opts?.env })
    if (onSpawn) onSpawn({ args, opts, proc })
    setTimeout(() => {
      if (args[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.5.37\n'))
        proc.emit('close', 0)
      } else if (args[args.length - 2] === 'usage' && args[args.length - 1] === '--json') {
        proc.stdout.emit('data', Buffer.from(report))
        proc.emit('close', 0)
      } else if (args[args.length - 1] === 'models') {
        proc.stdout.emit('data', Buffer.from(models))
        proc.emit('close', 0)
      } else {
        proc.stderr.emit('data', Buffer.from(`unexpected args: ${args.join(' ')}\n`))
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }
}

const presentSignIn = (fp, overrides = {}) => ({
  state: 'present',
  fp,
  canRenew: true,
  expiresAt: Date.now() + 3600_000,
  expired: false,
  nearExpiry: false,
  renewDue: false,
  unified: false,
  ...overrides,
})

await test('antigravityAcp: listModels falls back to plain models when older agy rejects --settings', async () => {
  const calls = []
  const fakeSpawn = (_cmd, args) => {
    calls.push([...args])
    const proc = makeFakeProc()
    setTimeout(() => {
      if (args[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.5.20\n'))
        proc.emit('close', 0)
      } else if (args.includes('--settings')) {
        proc.stderr.emit('data', Buffer.from('Error: flags provided but not defined: -settings\n'))
        proc.emit('close', 1)
      } else if (args.length === 1 && args[0] === 'models') {
        proc.stdout.emit('data', Buffer.from('claude-sonnet-5-5-medium  Claude Sonnet 5.5 (Medium)\n'))
        proc.emit('close', 0)
      } else {
        proc.stderr.emit('data', Buffer.from('unexpected args\n'))
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }
  const adapter = createAntigravityAcpAdapter({
    agyPath,
    homeDir: ISOLATED_HOME,
    spawn: fakeSpawn,
    killTree: async () => {},
  })
  try {
    const models = await adapter.listModels({ dataRoot: TEST_TMPDIR }, { type: 'oauth', access: 'token' })
    assert.deepStrictEqual(models.map((m) => m.id), ['claude-sonnet-5-5-medium'])
    assert.ok(calls.some((a) => a.includes('--settings')), 'first attempt must use --settings')
    assert.ok(calls.some((a) => a.length === 1 && a[0] === 'models'), 'older agy must fall back to plain models')
  } finally {
    await adapter.dispose()
  }
})

await test('antigravityAcp: background readQuota skips agy spawn for missing/expired/dead sign-in', async () => {
  clearDeadAgySignIns()
  markAgySignInDead('bg-dead-fp')
  const scenarios = [
    ['missing', async () => ({ state: 'missing' })],
    [
      'expired',
      async () =>
        presentSignIn('bg-expired-fp', {
          canRenew: false,
          expiresAt: Date.now() - 1000,
          expired: true,
        }),
    ],
    ['dead', async () => presentSignIn('bg-dead-fp')],
  ]
  try {
    for (const [label, signInReader] of scenarios) {
      const captures = []
      const adapter = createAntigravityAcpAdapter({
        agyPath,
        homeDir: ISOLATED_HOME,
        signInReader,
        spawn: makeReportSpawn({ captures }),
        killTree: async () => {},
      })
      try {
        const snap = await adapter.readQuota(
          { dataRoot: TEST_TMPDIR, signal: new AbortController().signal, background: true },
          { type: 'oauth', access: 'token' },
        )
        assert.strictEqual(snap.status, 'expired', `${label}: expected expired, got ${snap.status}`)
        assert.deepStrictEqual(snap.windows, [], `${label}: no windows`)
        assert.strictEqual(snap.source, 'unavailable', `${label}: unavailable source`)
        assert.strictEqual(captures.length, 0, `${label}: must not spawn agy, got ${JSON.stringify(captures)}`)
      } finally {
        await adapter.dispose()
      }
    }
  } finally {
    clearDeadAgySignIns()
  }
})

await test('antigravityAcp: background nearExpiry defers renewal with zero spawns; manual refresh spawns', async () => {
  const signIn = presentSignIn('near-expiry-fp', { nearExpiry: true })
  const captures = []
  const adapter = createAntigravityAcpAdapter({
    agyPath,
    homeDir: ISOLATED_HOME,
    signInReader: async () => signIn,
    spawn: makeReportSpawn({ captures }),
    killTree: async () => {},
  })
  try {
    const bg = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal, background: true },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(bg.status, 'error')
    assert.strictEqual(bg.stale, true)
    assert.deepStrictEqual(bg.windows, [])
    assert.strictEqual(captures.length, 0, 'background nearExpiry must not spawn agy')

    const manual = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(manual.status, 'ok', `manual refresh should succeed, got ${manual.status}: ${manual.error}`)
    assert.ok(captures.some((c) => c.args.includes('usage')), 'manual refresh must spawn agy usage')
  } finally {
    await adapter.dispose()
  }
})

await test('antigravityAcp: readQuota uses usageOnlyDir only when sign-in is not due for renewal', async () => {
  const usageHome = path.join(TEST_TMPDIR, 'usage-only-home')
  fs.mkdirSync(path.join(usageHome, '.gemini', 'antigravity-cli'), { recursive: true })
  fs.writeFileSync(path.join(usageHome, '.gemini', 'antigravity-cli', 'settings.json'), '{}\n')
  let signIn = presentSignIn('usage-only-fp', { renewDue: false })
  const captures = []
  const adapter = createAntigravityAcpAdapter({
    agyPath,
    homeDir: usageHome,
    signInReader: async () => signIn,
    spawn: makeReportSpawn({ captures }),
    killTree: async () => {},
  })
  try {
    const snap = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(snap.status, 'ok', `expected ok, got ${snap.status}: ${snap.error}`)
    const usageCall = captures.map((c) => c.args).find((a) => a.includes('usage'))
    assert.ok(usageCall, `expected usage call, got ${JSON.stringify(captures.map((c) => c.args))}`)
    assert.strictEqual(usageCall[0], '--gemini_dir')
    assert.ok(usageCall[1] && usageCall[1].includes('acp-usage-dir'), `expected usage-only dir, got ${usageCall[1]}`)
    assert.deepStrictEqual(usageCall.slice(2), ['usage', '--json'])

    signIn = presentSignIn('usage-only-fp', { renewDue: true })
    captures.length = 0
    const snap2 = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(snap2.status, 'ok')
    const usageCall2 = captures.map((c) => c.args).find((a) => a.includes('usage'))
    assert.deepStrictEqual(usageCall2, ['usage', '--json'], 'renewDue must skip usageOnlyDir')
  } finally {
    await adapter.dispose()
  }
})

await test('antigravityAcp: gateway enabled passes gateway-free --gemini_dir before usage and models', async () => {
  const gatewayHome = path.join(TEST_TMPDIR, 'gateway-home')
  fs.mkdirSync(path.join(gatewayHome, '.gemini', 'config'), { recursive: true })
  fs.writeFileSync(
    path.join(gatewayHome, '.gemini', 'config', 'config.json'),
    JSON.stringify({ gateway: { enabled: true }, models: ['blocked'] }),
  )
  const captures = []
  const adapter = createAntigravityAcpAdapter({
    agyPath,
    homeDir: gatewayHome,
    signInReader: async () => ({ state: 'unknown' }),
    spawn: makeReportSpawn({ captures }),
    killTree: async () => {},
  })
  try {
    const snap = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(snap.status, 'ok', `expected ok, got ${snap.status}: ${snap.error}`)
    const usageCall = captures.map((c) => c.args).find((a) => a.includes('usage'))
    assert.ok(usageCall, `expected usage call, got ${JSON.stringify(captures.map((c) => c.args))}`)
    assert.strictEqual(usageCall[0], '--gemini_dir')
    assert.ok(usageCall[1] && usageCall[1].includes('acp-gemini-own'), `expected gateway-free dir, got ${usageCall[1]}`)
    assert.deepStrictEqual(usageCall.slice(2), ['usage', '--json'])

    captures.length = 0
    const models = await adapter.listModels({ dataRoot: TEST_TMPDIR }, { type: 'oauth', access: 'token' })
    assert.deepStrictEqual(models.map((m) => m.id), ['gemini-4-neon-xhigh'])
    const modelsCall = captures.map((c) => c.args).find((a) => a[a.length - 1] === 'models')
    assert.ok(modelsCall, `expected models call, got ${JSON.stringify(captures.map((c) => c.args))}`)
    assert.strictEqual(modelsCall[0], '--gemini_dir')
    assert.ok(modelsCall[1] && modelsCall[1].includes('acp-gemini-own'))
    assert.deepStrictEqual(modelsCall.slice(2), ['--settings', '{"modelProvider":""}', 'models'])
  } finally {
    await adapter.dispose()
  }
})

await test('antigravityAcp: AUTH_REQUIRED marks sign-in dead so later background poll skips agy', async () => {
  clearDeadAgySignIns()
  const fp = 'auth-required-dead-fp'
  const signIn = presentSignIn(fp)
  const captures = []
  const fakeSpawn = (_cmd, args) => {
    captures.push([...args])
    const proc = makeFakeProc()
    setTimeout(() => {
      if (args[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.5.37\n'))
        proc.emit('close', 0)
      } else {
        proc.stderr.emit('data', Buffer.from('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n'))
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }
  const adapter = createAntigravityAcpAdapter({
    agyPath,
    homeDir: ISOLATED_HOME,
    signInReader: async () => signIn,
    spawn: fakeSpawn,
    killTree: async () => {},
  })
  try {
    const first = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(first.status, 'expired')
    assert.strictEqual(isAgySignInDead(fp), true, 'AUTH_REQUIRED must mark the present sign-in dead')
    const callsAfterFirst = captures.length
    assert.ok(callsAfterFirst > 0, 'first manual read spawned agy')

    const second = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal, background: true },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(second.status, 'expired')
    assert.strictEqual(captures.length, callsAfterFirst, 'subsequent background poll must not spawn agy')
  } finally {
    clearDeadAgySignIns()
    await adapter.dispose()
  }
})

await test('antigravityAcp: RENEWAL_STALLED returns stale error (not expired) and keeps sign-in alive', async () => {
  clearDeadAgySignIns()
  const fp = 'renewal-stalled-fp'
  const signIn = presentSignIn(fp)
  const captures = []
  const fakeSpawn = (_cmd, args) => {
    captures.push([...args])
    const proc = makeFakeProc()
    setTimeout(() => {
      if (args[0] === '--version') {
        proc.stdout.emit('data', Buffer.from('agy 1.5.37\n'))
        proc.emit('close', 0)
      } else {
        proc.stderr.emit('data', Buffer.from('refreshing oauth token: 502 Bad Gateway\n'))
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }
  const adapter = createAntigravityAcpAdapter({
    agyPath,
    homeDir: ISOLATED_HOME,
    signInReader: async () => signIn,
    spawn: fakeSpawn,
    killTree: async () => {},
  })
  try {
    const snap = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(snap.status, 'error', `expected error, got ${snap.status}`)
    assert.strictEqual(snap.stale, true, 'renewal stall must be stale')
    assert.notStrictEqual(snap.status, 'expired')
    assert.deepStrictEqual(snap.windows, [])
    assert.ok(snap.error?.includes('stalled'), `got: ${snap.error}`)
    assert.strictEqual(isAgySignInDead(fp), false, 'renewal stall must not mark sign-in dead')

    const callsAfterFirst = captures.length
    const bg = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal, background: true },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(bg.status, 'error')
    assert.strictEqual(bg.stale, true)
    assert.ok(captures.length > callsAfterFirst, 'background poll must still spawn agy when sign-in is alive')
  } finally {
    clearDeadAgySignIns()
    await adapter.dispose()
  }
})

await test('antigravityAcp: runAgyCommand isolates TMPDIR/TEMP/TMP and removes temp dir after completion', async () => {
  let capturedEnv = null
  let tempExistedAtSpawn = false
  const captures = []
  const adapter = createAntigravityAcpAdapter({
    agyPath,
    homeDir: ISOLATED_HOME,
    signInReader: missingSignInReader,
    spawn: makeReportSpawn({
      captures,
      onSpawn: ({ args, opts }) => {
        if (!args.includes('usage')) return
        capturedEnv = opts?.env
        tempExistedAtSpawn = Boolean(capturedEnv?.TMPDIR && fs.existsSync(capturedEnv.TMPDIR))
      },
    }),
    killTree: async () => {},
  })
  try {
    const snap = await adapter.readQuota(
      { dataRoot: TEST_TMPDIR, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(snap.status, 'ok')
    assert.ok(capturedEnv, 'usage spawn must capture env')
    assert.ok(capturedEnv.TMPDIR, 'TMPDIR must be set')
    assert.strictEqual(capturedEnv.TEMP, capturedEnv.TMPDIR, 'TEMP must match TMPDIR')
    assert.strictEqual(capturedEnv.TMP, capturedEnv.TMPDIR, 'TMP must match TMPDIR')
    assert.ok(capturedEnv.TMPDIR.includes('acp-rt-tmp'), `isolated temp root expected, got ${capturedEnv.TMPDIR}`)
    assert.strictEqual(tempExistedAtSpawn, true, 'temp dir must exist during spawn')
    assert.strictEqual(fs.existsSync(capturedEnv.TMPDIR), false, 'temp dir must be removed after command completes')
  } finally {
    await adapter.dispose()
  }
})

await test('antigravityAcp: outdated system binary triggers freshen (agy update) before managed install', async () => {
  const sysBin = path.join(TEST_TMPDIR, 'sys-bin')
  const sysHome = path.join(TEST_TMPDIR, 'sys-home')
  const freshenRoot = path.join(TEST_TMPDIR, 'freshen-root')
  fs.mkdirSync(sysBin, { recursive: true })
  fs.mkdirSync(sysHome, { recursive: true })
  fs.mkdirSync(freshenRoot, { recursive: true })
  const systemPath = path.join(sysBin, process.platform === 'win32' ? 'agy.exe' : 'agy')
  fs.writeFileSync(systemPath, '#!/bin/sh\n')
  if (process.platform !== 'win32') fs.chmodSync(systemPath, 0o755)

  const originalPath = process.env.PATH
  const originalHome = process.env.HOME
  const originalDisable = process.env.AGY_CLI_DISABLE_AUTO_UPDATE
  let sysVersion = '1.0.0'
  const calls = []
  let fetchCalled = false
  const fakeSpawn = (cmd, args) => {
    calls.push({ cmd, args: [...args] })
    const proc = makeFakeProc()
    setTimeout(() => {
      if (args[0] === '--version') {
        const version = cmd === systemPath ? sysVersion : '1.5.37'
        proc.stdout.emit('data', Buffer.from(`agy ${version}\n`))
        proc.emit('close', 0)
      } else if (args[0] === 'update') {
        if (cmd === systemPath) sysVersion = '1.5.37'
        proc.stdout.emit('data', Buffer.from('updated\n'))
        proc.emit('close', 0)
      } else if (args.includes('usage')) {
        proc.stdout.emit('data', Buffer.from(USAGE_REPORT_JSON))
        proc.emit('close', 0)
      } else {
        proc.stderr.emit('data', Buffer.from(`unexpected args: ${args.join(' ')}\n`))
        proc.emit('close', 1)
      }
    }, 5)
    return proc
  }
  const adapter = createAntigravityAcpAdapter({
    dataRoot: freshenRoot,
    homeDir: ISOLATED_HOME,
    signInReader: missingSignInReader,
    spawn: fakeSpawn,
    fetchFn: async () => {
      fetchCalled = true
      throw new Error('managed download must not run after successful freshen')
    },
    killTree: async () => {},
  })
  try {
    process.env.PATH = sysBin
    process.env.HOME = sysHome
    delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE
    const snap = await adapter.readQuota(
      { dataRoot: freshenRoot, signal: new AbortController().signal },
      { type: 'oauth', access: 'token' },
    )
    assert.strictEqual(snap.status, 'ok', `expected ok after freshen, got ${snap.status}: ${snap.error}`)
    assert.ok(
      calls.some((c) => c.cmd === systemPath && c.args[0] === 'update'),
      `outdated system binary must run agy update, got ${JSON.stringify(calls)}`,
    )
    assert.strictEqual(fetchCalled, false, 'successful freshen must not fall back to managed download')
  } finally {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    if (originalDisable === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE
    else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = originalDisable
    await adapter.dispose()
  }
})

await test('antigravityAcp: maxSpares and reuseIdleMs pool options are accepted', async () => {
  const adapter = createAntigravityAcpAdapter({
    agyPath,
    homeDir: ISOLATED_HOME,
    signInReader: missingSignInReader,
    maxSpares: 1,
    reuseIdleMs: 250,
  })
  try {
    assert.equal(typeof adapter.forwardRequest, 'function')
    assert.equal(typeof adapter.dispose, 'function')
  } finally {
    await adapter.dispose()
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
