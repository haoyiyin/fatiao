/**
 * Selfcheck for kimiUsage + kimi adapter.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/kimi.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { createKimiOAuthAdapter, KIMI_OPENAI_COMPAT } from './kimi.ts'
import { mergeOAuthProviderModels } from '../modelOverrides.ts'
import { resolveThinkingRequest } from '../../thinkingLevel.ts'
import { setOAuthCredentialStore } from '../storeRef.ts'
import { parseKimiUsageResponse } from './kimiUsage.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { isFallbackModelList } from './shared.ts'
import { OAuthCredentialExpiredError } from '../types.ts'

let passed = 0
let failed = 0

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

// === parseKimiUsageResponse ===
test('parseKimiUsageResponse: limits[] with TIME_UNIT_HOUR', () => {
  const payload = {
    limits: [
      {
        window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' },
        detail: { used: '10.5', limit: '100', remaining: '89.5', resetTime: '2026-12-07T00:00:00Z' },
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.status, 'ok')
  assert.strictEqual(snap.windows.length, 1)
  const w = snap.windows[0]
  assert.ok(w.used >= 10 && w.used <= 11)
  assert.strictEqual(w.limit, 100)
  assert.ok(w.resetsAt?.includes('2026-12-07'))
})

test('parseKimiUsageResponse: limits[] with TIME_UNIT_DAY', () => {
  const payload = {
    limits: [
      {
        window: { duration: 7, timeUnit: 'TIME_UNIT_DAY' },
        detail: { used: 50, limit: 500, remaining: 450, resetTime: 1733500000 },
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows[0].used, 50)
  assert.strictEqual(snap.windows[0].spanSeconds, 7 * 86400)
})

test('parseKimiUsageResponse: limits[] with TIME_UNIT_MONTH', () => {
  const payload = {
    limits: [
      {
        window: { duration: 1, timeUnit: 'TIME_UNIT_MONTH' },
        detail: { used: '200', limit: '1000', remaining: '800', resetTime: 1767225600000 },
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows[0].unit, 'MONTH')
  assert.ok(snap.windows[0].resetsAt?.includes('2026'))
})

test('parseKimiUsageResponse: derived used from limit - remaining', () => {
  const payload = {
    limits: [
      {
        window: { duration: 1, timeUnit: 'HOUR' },
        detail: { limit: 100, remaining: 75, resetTime: '2026-12-07T00:00:00Z' },
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows[0].used, 25)
})

test('parseKimiUsageResponse: boosterWallet note', () => {
  const payload = {
    limits: [
      {
        window: { duration: 1, timeUnit: 'DAY' },
        detail: { used: 10, limit: 100, remaining: 90, resetTime: '2026-12-07T00:00:00Z' },
        boosterWallet: 500,
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.ok(snap.windows[0].note?.includes('Booster wallet'))
})

test('parseKimiUsageResponse: top-level usage fallback', () => {
  const payload = {
    usage: { used: 30, limit: 200, remaining: 170, resetTime: '2026-12-07T00:00:00Z' },
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows.length, 1)
  assert.strictEqual(snap.windows[0].used, 30)
})

test('parseKimiUsageResponse: invalid payload -> error', () => {
  const snap = parseKimiUsageResponse(null)
  assert.strictEqual(snap.status, 'error')
})

test('parseKimiUsageResponse: live Kimi Plus limits[] 300m + usages monthly', () => {
  const payload = {
    limits: [
      {
        window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
        detail: { limit: '100', used: '1', remaining: '99', resetTime: '2026-12-21T17:48:24.715335Z' },
      },
    ],
    usages: {
      limit_5h: { used_ratio: 0.0079, reset_time: '2026-12-21T17:48:24Z' },
      limit_month_total: { used_ratio: 0.0006, reset_time: '2027-01-21T00:00:00Z' },
      limit_month_code: { used_ratio: 0.0006, reset_time: '2027-01-21T00:00:00Z' },
    },
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.status, 'ok')
  assert.strictEqual(snap.windows.length, 2)
  const first = snap.windows[0]
  assert.strictEqual(first.name, '5h')
  assert.strictEqual(first.used, 1)
  assert.strictEqual(first.limit, 100)
  assert.strictEqual(first.spanSeconds, 18000)
  const monthly = snap.windows[1]
  assert.strictEqual(monthly.id, 'kimi-monthly')
  assert.strictEqual(monthly.name, 'Monthly')
  assert.strictEqual(monthly.unit, 'MONTH')
  assert.strictEqual(monthly.limit, 100)
  assert.strictEqual(monthly.used, 0.1)
  assert.ok(monthly.resetsAt?.includes('2027-01-21'))
})

test('parseKimiUsageResponse: monthly quota exhaustion surfaces rejected', () => {
  const payload = {
    limits: [
      {
        window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
        detail: { limit: '100', used: '5', remaining: '95', resetTime: '2026-12-21T17:48:24Z' },
      },
    ],
    usages: {
      limit_month_code: { used_ratio: 1, reset_time: '2027-01-21T00:00:00Z' },
      limit_month_total: { used_ratio: 0.2, reset_time: '2027-01-21T00:00:00Z' },
    },
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows.length, 2)
  const monthly = snap.windows.find((w) => w.id === 'kimi-monthly')
  assert.ok(monthly)
  assert.strictEqual(monthly.used, 100)
  assert.strictEqual(monthly.status, 'rejected')
})

test('parseKimiUsageResponse: usages-only payload yields 5h and Monthly', () => {
  const payload = {
    usages: {
      limit_5h: { used_ratio: 0.25, reset_time: '2026-12-21T17:48:24Z' },
      limit_month_code: { used_ratio: 0.5, reset_time: '2027-01-21T00:00:00Z' },
      limit_month_total: { used_ratio: 0.1, reset_time: '2027-01-21T00:00:00Z' },
    },
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows.length, 2)
  assert.strictEqual(snap.windows[0].name, '5h')
  assert.strictEqual(snap.windows[0].unit, 'HOUR')
  assert.strictEqual(snap.windows[0].spanSeconds, 18000)
  assert.strictEqual(snap.windows[0].used, 25)
  assert.strictEqual(snap.windows[1].name, 'Monthly')
  assert.strictEqual(snap.windows[1].unit, 'MONTH')
  assert.strictEqual(snap.windows[1].used, 50)
})

test('parseKimiUsageResponse: sub-hour minute window stays 30m', () => {
  const payload = {
    limits: [
      {
        window: { duration: 30, timeUnit: 'TIME_UNIT_MINUTE' },
        detail: { limit: '100', used: '10', remaining: '90', resetTime: '2026-12-21T17:48:24Z' },
      },
    ],
  }
  const snap = parseKimiUsageResponse(payload)
  assert.strictEqual(snap.windows[0].name, '30m')
  assert.strictEqual(snap.windows[0].spanSeconds, 1800)
})

test('parseKimiUsageResponse: empty limits -> error', () => {
  const snap = parseKimiUsageResponse({ limits: [] })
  assert.strictEqual(snap.status, 'error')
})

const tempDir = mkdtempSync(join(tmpdir(), 'fatiao-kimi-'))

try {
  // Test: login with region='global' skips prompt and persists correctly
  await test('kimi selfcheck: login global skips prompt and persists', async () => {
    const store = { data: new Map(), async read(id) { return this.data.get(id) }, async modify(id, fn) { const next = await fn(this.data.get(id)); this.data.set(id, next); return next }, async delete(id) { this.data.delete(id) } }
    setOAuthCredentialStore(store)

    let promptCalled = false
    const server = http.createServer((req, res) => {
      if (req.url === '/api/oauth/device_authorization' && req.method === 'POST') {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
          const headers = req.headers
          assert.strictEqual(headers['x-msh-platform'], 'kimi_cli', 'X-Msh-Platform header required')
          assert.ok(typeof headers['x-msh-device-id'] === 'string' && headers['x-msh-device-id'].length > 0, 'X-Msh-Device-Id header present and non-empty')
          assert.ok(body.includes('client_id='), 'device_auth must receive form-urlencoded client_id')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            user_code: 'KIMI-1',
            device_code: 'dev-1',
            verification_uri: 'https://auth.kimi.com/v',
            expires_in: 600,
            interval: 1
          }))
        })
      } else if (req.url === '/api/oauth/token' && req.method === 'POST') {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
          const headers = req.headers
          assert.strictEqual(headers['x-msh-platform'], 'kimi_cli', 'X-Msh-Platform header required on token endpoint')
          assert.ok(body.includes('device_code='), 'token poll must include device_code param')
          const isFirstCall = server._pollCount === 0
          server._pollCount++
          if (isFirstCall) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'authorization_pending' }))
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              access_token: 'kimi-tok',
              refresh_token: 'kimi-ref',
              expires_in: 3600
            }))
          }
        })
      } else {
        res.writeHead(404)
        res.end()
      }
    })

    server._pollCount = 0
    await new Promise(resolve => server.listen(0, resolve))
    const port = server.address().port
    const host = `http://127.0.0.1:${port}`
    try {
      const adapter = createKimiOAuthAdapter({ host, dataRoot: tempDir })
      await adapter.login({
        signal: new AbortController().signal,
        region: 'global',
        notify: () => {},
        prompt: async () => { promptCalled = true; throw new Error('prompt should not be called') }
      })

      assert.strictEqual(promptCalled, false, 'prompt should not be called for explicit region')

      const cred = await store.read('kimi-oauth')
      assert.ok(cred, 'credential should be persisted')
      assert.strictEqual(cred.type, 'oauth')
      assert.strictEqual(cred.access, 'kimi-tok')
      assert.strictEqual(cred.refresh, 'kimi-ref')
      assert.strictEqual(cred.region, 'global')
      assert.ok(cred.extra?.region === 'global', 'extra.region must be global')
      assert.ok(typeof cred.extra?.lifetimeMs === 'number', 'extra.lifetimeMs must be number')
      assert.strictEqual(cred.plan, 'Kimi Code · Global')

      const status = await adapter.status(null, cred)
      assert.strictEqual(status.plan, 'Kimi Code · Global')
    } finally {
      server.close()
      setOAuthCredentialStore(undefined)
    }
  })
} finally {
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
}

{
  const tempDir = mkdtempSync(join(tmpdir(), 'fatiao-kimi-'))
  try {
    // Test: forwardRequest /v1 normalization
    await test('kimi selfcheck: forwardRequest normalizes /v1/chat/completions correctly', async () => {
      const store = { data: new Map(), async read(id) { return this.data.get(id) }, async modify(id, fn) { const next = await fn(this.data.get(id)); this.data.set(id, next); return next }, async delete(id) { this.data.delete(id) } }
      setOAuthCredentialStore(store)

      let capturedUrl = ''
      const server = http.createServer((req, res) => {
        if (req.url === '/api/oauth/device_authorization' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            user_code: 'TEST',
            device_code: 'dev-test',
            verification_uri: 'https://test.com',
            expires_in: 600,
            interval: 1
          }))
        } else if (req.url === '/api/oauth/token' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            access_token: 'test-token',
            refresh_token: 'test-refresh',
            expires_in: 3600
          }))
        } else if (req.url === '/coding/v1/chat/completions' && req.method === 'POST') {
          capturedUrl = req.url
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
        } else {
          res.writeHead(404)
          res.end()
        }
      })

      await new Promise(resolve => server.listen(0, resolve))
      const port = server.address().port
      const host = `http://127.0.0.1:${port}`

      try {
        const adapter = createKimiOAuthAdapter({ host, dataRoot: tempDir })
        await adapter.login({
          signal: new AbortController().signal,
          region: 'global',
          notify: () => {},
          prompt: async () => { throw new Error('prompt should not be called') }
        })

        const cred = await store.read('kimi-oauth')
        assert.ok(cred, 'credential persisted for forwardRequest test')

        const origFetch = globalThis.fetch
        globalThis.fetch = async (url, init) => {
          capturedUrl = String(url)
          return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        try {
          const ctx = { dataRoot: tempDir, getCredential: async () => cred, onResponse: async () => {} }
          const req = { method: 'POST', path: '/v1/chat/completions', search: '', headers: {}, body: new Uint8Array() }
          const resp = await adapter.forwardRequest(ctx, req)
          assert.strictEqual(capturedUrl, 'https://api.kimi.ai/coding/v1/chat/completions', 'forwardRequest must normalize /v1/chat/completions without /v1/v1')
          assert.strictEqual(resp.status, 200)
        } finally {
          globalThis.fetch = origFetch
        }
      } finally {
        server.close()
        setOAuthCredentialStore(undefined)
      }
    })
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }

  // Test: listModels fallback on error
  await test('kimi selfcheck: listModels falls back to default models on 5xx', async () => {
    const store = { data: new Map(), async read(id) { return this.data.get(id) }, async modify(id, fn) { const next = await fn(this.data.get(id)); this.data.set(id, next); return next }, async delete(id) { this.data.delete(id) } }
    setOAuthCredentialStore(store)

    const server = http.createServer((req, res) => {
      if (req.url === '/api/oauth/device_authorization' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          user_code: 'TEST',
          device_code: 'dev-test',
          verification_uri: 'https://test.com',
          expires_in: 600,
          interval: 1
        }))
      } else if (req.url === '/api/oauth/token' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'test-token',
          refresh_token: 'test-refresh',
          expires_in: 3600
        }))
      } else if (req.url === '/coding/v1/models' && req.method === 'GET') {
        res.writeHead(500)
        res.end('internal error')
      } else {
        res.writeHead(404)
        res.end()
      }
    })

    await new Promise(resolve => server.listen(0, resolve))
    const port = server.address().port
    const host = `http://127.0.0.1:${port}`

    try {
      const adapter = createKimiOAuthAdapter({ host, dataRoot: tempDir })
      await adapter.login({
        signal: new AbortController().signal,
        region: 'global',
        notify: () => {},
        prompt: async () => { throw new Error('prompt should not be called') }
      })

      const cred = await store.read('kimi-oauth')
      const ctx = { getCredential: async () => cred, forceRefresh: async () => cred }
      const models = await adapter.listModels(ctx, cred)

      assert.ok(Array.isArray(models), 'listModels returns array')
      assert.ok(models.length > 0, 'listModels falls back to default models')
      assert.ok(models.some(m => m.id === 'kimi-for-coding'), 'fallback includes kimi-for-coding')
      assert.ok(models.some(m => m.id === 'kimi-k2.5'), 'fallback includes kimi-k2.5')
      assert.equal(isFallbackModelList(models), true, 'kimi offline fallback must be marked')
    } finally {
      server.close()
      setOAuthCredentialStore(undefined)
    }
  })

  // Test: login without region calls prompt and defaults to mainland-cn
  await test('kimi selfcheck: login omit region calls prompt and defaults mainland-cn', async () => {
    const store = { data: new Map(), async read(id) { return this.data.get(id) }, async modify(id, fn) { const next = await fn(this.data.get(id)); this.data.set(id, next); return next }, async delete(id) { this.data.delete(id) } }
    setOAuthCredentialStore(store)

    let promptAnswer = null
    const server = http.createServer((req, res) => {
      if (req.url === '/api/oauth/device_authorization' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          user_code: 'KIMI-2',
          device_code: 'dev-2',
          verification_uri: 'https://auth.kimi.com/v',
          expires_in: 600,
          interval: 1
        }))
      } else if (req.url === '/api/oauth/token' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'kimi-tok-cn',
          refresh_token: 'kimi-ref-cn',
          expires_in: 3600000,
          lifetime_ms: 86400000
        }))
      } else {
        res.writeHead(404)
        res.end()
      }
    })

    await new Promise(resolve => server.listen(0, resolve))
    const port = server.address().port
    const host = `http://127.0.0.1:${port}`

    try {
      const adapter = createKimiOAuthAdapter({ host })
      await adapter.login({
        dataRoot: tempDir,
        signal: new AbortController().signal,
        notify: () => {},
        prompt: async () => { promptAnswer = 'mainland-cn'; return 'mainland-cn' }
      })

      assert.strictEqual(promptAnswer, 'mainland-cn', 'prompt should be called when region omitted')

      const cred = await store.read('kimi-oauth')
      assert.ok(cred, 'credential should be persisted')
      assert.strictEqual(cred.type, 'oauth')
      assert.strictEqual(cred.access, 'kimi-tok-cn')
      assert.strictEqual(cred.refresh, 'kimi-ref-cn')
      assert.strictEqual(cred.region, 'mainland-cn')
      assert.ok(cred.extra?.region === 'mainland-cn', 'extra.region must be mainland-cn')
      assert.ok(typeof cred.extra?.lifetimeMs === 'number', 'extra.lifetimeMs must be number')
      assert.strictEqual(cred.plan, 'Kimi Code · CN')
    } finally {
      server.close()
      setOAuthCredentialStore(undefined)
    }
  })

  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
}

// === listModels: empty / malformed /models payload and already-aborted signal fall back to the static list ===
// Regression: model discovery must never hang or return an empty list when the
// upstream answers 200 with no usable rows, or when the caller aborts first.
await test('kimi selfcheck: listModels falls back on empty data, malformed data, and aborted signal', async () => {
  const adapter = createKimiOAuthAdapter({ dataRoot: tempDir })
  const cred = { type: 'oauth', access: 'tok', refresh: 'r', expires: Date.now() + 3600_000, region: 'global' }
  const realFetch = globalThis.fetch
  const fallbacks = ['kimi-for-coding', 'kimi-k2.5']
  const stub = (payload) => async (input, init) => {
    assert.ok(init?.signal, 'listModels must pass an AbortSignal to fetch')
    if (init.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    globalThis.fetch = stub({ data: [] })
    let models = await withDeadline(adapter.listModels({ dataRoot: tempDir }, cred), 2000, 'listModels empty data')
    for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `empty data must fall back to ${id}, got ${models.map(m => m.id).join(',')}`)
    assert.equal(isFallbackModelList(models), true, 'empty-data fallback must be marked')

    globalThis.fetch = stub({ data: [{}] })
    models = await withDeadline(adapter.listModels({ dataRoot: tempDir }, cred), 2000, 'listModels malformed data')
    for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `malformed data must fall back to ${id}, got ${models.map(m => m.id).join(',')}`)

    const ctrl = new AbortController()
    ctrl.abort()
    models = await withDeadline(adapter.listModels({ dataRoot: tempDir, signal: ctrl.signal }, cred), 2000, 'listModels aborted signal')
    for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `aborted signal must fall back to ${id}, got ${models.map(m => m.id).join(',')}`)
  } finally {
    globalThis.fetch = realFetch
  }
})


// === forwardRequest propagates ctx.signal ===
await test('kimi selfcheck: forwardRequest passes ctx.signal to upstream fetch', async () => {
  const realFetch = globalThis.fetch
  let capturedSignal
  globalThis.fetch = async (_url, init) => { capturedSignal = init?.signal; return new Response('{}', { status: 200 }) }
  try {
    const adapter = createKimiOAuthAdapter({ dataRoot: tempDir })
    const ctrl = new AbortController()
    const cred = { type: 'oauth', access: 'tok', region: 'mainland-cn' }
    await adapter.forwardRequest(
      { dataRoot: tempDir, signal: ctrl.signal, getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} },
      { method: 'POST', path: '/v1/chat/completions', search: '', headers: {}, body: new Uint8Array() },
    )
    assert.strictEqual(capturedSignal, ctrl.signal, 'ctx.signal must be forwarded to upstream fetch')
  } finally {
    globalThis.fetch = realFetch
  }
})

async function withDeadline(promise, ms, label) {
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([promise, guard])
  } finally {
    clearTimeout(timer)
  }
}


// === New pins: dynamic reasoning/input, string/percent usage, readQuota timeout/401 ===
test('parseKimiUsageResponse: used_percent/remaining_percent + usageUrl', () => {
  const snap = parseKimiUsageResponse({ limits: [{ window: { duration: 1, timeUnit: 'TIME_UNIT_HOUR' }, detail: { used_percent: 25, limit: 200, resetTime: '2026-12-07T00:00:00Z' } }] }, { usageUrl: 'https://example.test/usage' })
  assert.strictEqual(snap.windows[0].used, 50)
  assert.strictEqual(snap.usageUrl, 'https://example.test/usage')
  const snap2 = parseKimiUsageResponse({ usage: { remaining_percent: '60', limit: '100', resetTime: '2026-12-07T00:00:00Z' } })
  assert.strictEqual(snap2.windows[0].used, 40)
  const snap3 = parseKimiUsageResponse({ usage: { used: '30', limit: '200', resetTime: '2026-12-07T00:00:00Z' } })
  assert.strictEqual(snap3.windows[0].used, 30)
})

await test('kimi selfcheck: listModels dynamic reasoning/input/context + dedupe', async () => {
  const adapter = createKimiOAuthAdapter({ dataRoot: tempDir })
  const cred = { type: 'oauth', access: 'tok', region: 'global' }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ data: [
    { id: 'kimi-k2.5', name: 'K2.5', context_length: 131072 },
    { id: 'custom-thinking', supports_reasoning: true, supports_vision: true, context_window: 64000 },
    { id: 'plain', reasoning: false, thinking: true, input_modalities: ['text'], max_input_tokens: 32000 },
    { id: 'kimi-k2.5', name: 'dup' },
  ] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  try {
    const models = await adapter.listModels({ dataRoot: tempDir }, cred)
    assert.equal(models.filter(m => m.id === 'kimi-k2.5').length, 1)
    const k25 = models.find(m => m.id === 'kimi-k2.5')
    assert.equal(k25.reasoning, true); assert.deepEqual(k25.input, ['text', 'image']); assert.equal(k25.contextWindow, 131072)
    const ct = models.find(m => m.id === 'custom-thinking')
    assert.equal(ct.reasoning, true); assert.deepEqual(ct.input, ['text', 'image']); assert.equal(ct.contextWindow, 64000)
    const plain = models.find(m => m.id === 'plain')
    assert.equal(plain.reasoning, false, 'boolean reasoning wins over thinking flag')
    assert.deepEqual(plain.input, ['text']); assert.equal(plain.contextWindow, 32000)
  } finally { globalThis.fetch = realFetch }
})

await test('kimi selfcheck: readQuota uses fetchWithTimeout(signal+15s) and 401 => OAuthCredentialExpiredError', async () => {
  const { OAuthCredentialExpiredError } = await import('../types.ts')
  const adapter = createKimiOAuthAdapter({ dataRoot: tempDir })
  const cred = { type: 'oauth', access: 'tok', refresh: 'r', region: 'global' }
  const realFetch = globalThis.fetch
  let seenSignal = null
  globalThis.fetch = async (_u, init) => { seenSignal = init?.signal; return new Response('unauth', { status: 401 }) }
  try {
    const ctrl = new AbortController()
    await assert.rejects(() => adapter.readQuota({ dataRoot: tempDir, signal: ctrl.signal }, cred), OAuthCredentialExpiredError)
    assert.ok(seenSignal, 'readQuota fetch must receive a signal')
    assert.notStrictEqual(seenSignal, ctrl.signal, 'signal should be combined timeout signal from fetchWithTimeout')
    ctrl.abort()
    await assert.rejects(() => adapter.readQuota({ dataRoot: tempDir, signal: ctrl.signal }, cred))
  } finally { globalThis.fetch = realFetch }
})

// === listModels 401 => single refresh + single retry ===
// Regression: a stale Kimi access token made model discovery silently fall back
// to the static list instead of refreshing once and retrying.
await test('kimi selfcheck: listModels refreshes once on HTTP 401 and returns discovered models from the retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-kimi-401-'))
  const store = { data: new Map(), async read(id) { return this.data.get(id) }, async modify(id, fn) { const next = await fn(this.data.get(id)); this.data.set(id, next); return next }, async delete(id) { this.data.delete(id) } }
  try {
    const adapter = createKimiOAuthAdapter({ dataRoot: dir, credentialStore: store })
    const realFetch = globalThis.fetch
    let modelCalls = 0
    let refreshCalls = 0
    const seenAuth = []
    globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url === 'https://api.kimi.ai/coding/v1/models') {
        modelCalls++
        seenAuth.push(init?.headers?.Authorization)
        if (modelCalls === 1) return new Response('unauthorized', { status: 401 })
        return new Response(JSON.stringify({ data: [{ id: 'kimi-k3', name: 'Kimi K3', context_length: 300000 }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url === 'https://auth.kimi.ai/api/oauth/token') {
        refreshCalls++
        return new Response(JSON.stringify({ access_token: 'fresh-token', refresh_token: 'fresh-refresh', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }
    try {
      const cred = { type: 'oauth', access: 'stale-token', refresh: 'kimi-refresh', expires: Date.now() + 3600_000, region: 'global' }
      await store.modify('kimi-oauth', async () => cred)
      const models = await adapter.listModels({ dataRoot: dir }, cred)
      assert.strictEqual(refreshCalls, 1, 'refresh must run exactly once on 401')
      assert.strictEqual(modelCalls, 2, 'listModels must retry /models exactly once')
      assert.strictEqual(seenAuth[0], 'Bearer stale-token', 'first /models call uses the stored access token')
      assert.strictEqual(seenAuth[1], 'Bearer fresh-token', 'retry must use the renewed access token')
      assert.ok(models.some(m => m.id === 'kimi-k3'), `discovered models must come from the retry, got ${models.map(m => m.id).join(',')}`)
    } finally {
      globalThis.fetch = realFetch
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('kimi selfcheck: refresh logout during write-back never resurrects credential', async () => {
  const realFetch = globalThis.fetch
  let wrote = false
  const store = {
    read: async () => undefined,
    modify: async (_id, fn) => { const next = await fn(undefined); if (next !== undefined) wrote = true; return next },
    delete: async () => {},
  }
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/api/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 'late', refresh_token: 'late-r', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
  try {
    const adapter = createKimiOAuthAdapter({ credentialStore: store })
    await assert.rejects(
      () => adapter.refresh({ dataRoot: undefined }, { type: 'oauth', access: 'old', refresh: 'old-r', expires: Date.now() - 1, region: 'global' }),
      (err) => err instanceof OAuthCredentialExpiredError,
    )
    assert.equal(wrote, false, 'kimi logout must not be resurrected')
  } finally {
    globalThis.fetch = realFetch
  }
})


// === Hardened forwardRequest + device flow + passive quota ===
await test('kimi selfcheck: forwardRequest strips hop/auth/CLI headers and pins redirect:error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-kimi-fwd-'))
  const realFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const adapter = createKimiOAuthAdapter({ dataRoot: dir })
    const cred = { type: 'oauth', access: 'kimi-forward-token', region: 'global' }
    const ctx = {
      dataRoot: dir,
      signal: new AbortController().signal,
      getCredential: async () => cred,
      forceRefresh: async () => cred,
      onResponse: async () => {},
    }
    await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/v1/chat/completions',
      search: '',
      headers: {
        Host: 'evil.example',
        Connection: 'keep-alive',
        'Transfer-Encoding': 'chunked',
        'x-api-key': 'leak',
        Authorization: 'Bearer caller-token',
        Cookie: 'session=leak',
        'User-Agent': 'evil-agent',
        'USER-AGENT': 'evil-agent-2',
        'X-MSH-Platform': 'evil-platform',
        'x-msh-device-id': 'evil-device',
        'content-type': 'application/json',
        'x-custom': 'kept',
      },
      body: new Uint8Array(),
    })

    const lower = Object.fromEntries(
      Object.entries(captured.init.headers).map(([k, v]) => [k.toLowerCase(), v]),
    )
    assert.strictEqual(captured.init.redirect, 'error')
    assert.strictEqual(lower.host, undefined)
    assert.strictEqual(lower.connection, undefined)
    assert.strictEqual(lower['transfer-encoding'], undefined)
    assert.strictEqual(lower['x-api-key'], undefined)
    assert.strictEqual(lower.cookie, undefined)
    assert.strictEqual(lower.authorization, 'Bearer kimi-forward-token')
    assert.strictEqual(lower['user-agent'], 'kimi-cli/1.0.0')
    assert.strictEqual(lower['x-msh-platform'], 'kimi_cli')
    assert.notStrictEqual(lower['x-msh-device-id'], 'evil-device')
    assert.ok(typeof lower['x-msh-device-id'] === 'string' && lower['x-msh-device-id'].length > 0)
    assert.strictEqual(lower['content-type'], 'application/json')
    assert.strictEqual(lower['x-custom'], 'kept')
  } finally {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('kimi selfcheck: forwardRequest rejects a real 302 without calling onResponse', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-kimi-302-'))
  const realFetch = globalThis.fetch
  let targetHits = 0
  let onResponseCalls = 0
  const target = http.createServer((_req, res) => {
    targetHits++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"stolen":true}')
  })
  const redirector = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/steal` })
    res.end()
  })
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => redirector.listen(0, '127.0.0.1', resolve))
  try {
    const adapter = createKimiOAuthAdapter({ dataRoot: dir })
    const cred = { type: 'oauth', access: 'kimi-token', region: 'global' }
    globalThis.fetch = (url, init) => realFetch(`http://127.0.0.1:${redirector.address().port}/coding/v1/chat/completions`, init)
    const ctx = {
      dataRoot: dir,
      signal: new AbortController().signal,
      getCredential: async () => cred,
      onResponse: async () => { onResponseCalls++ },
    }
    await assert.rejects(() => adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/v1/chat/completions',
      search: '',
      headers: {},
      body: new Uint8Array(),
    }))
    assert.strictEqual(targetHits, 0, 'redirect target must never receive the request')
    assert.strictEqual(onResponseCalls, 0, 'rejected redirect must not call onResponse')
  } finally {
    globalThis.fetch = realFetch
    await new Promise(resolve => redirector.close(resolve))
    await new Promise(resolve => target.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('kimi selfcheck: device login retries transient failures and sends redirect:error + wrapped signal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-kimi-retry-'))
  const realFetch = globalThis.fetch
  const store = {
    data: new Map(),
    async read(id) { return this.data.get(id) },
    async modify(id, fn) { const next = await fn(this.data.get(id)); this.data.set(id, next); return next },
    async delete(id) { this.data.delete(id) },
  }
  const calls = []
  let tokenAttempt = 0
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, init })
    if (url.endsWith('/api/oauth/device_authorization')) {
      return new Response(JSON.stringify({
        user_code: 'KIMI-R',
        device_code: 'dev-retry',
        verification_uri: 'https://auth.kimi.com/v',
        expires_in: 600,
        interval: 1,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url.endsWith('/api/oauth/token')) {
      tokenAttempt++
      if (tokenAttempt === 1) throw new Error('ECONNRESET')
      if (tokenAttempt === 2) return new Response('slow down', { status: 429 })
      if (tokenAttempt === 3) return new Response('bad gateway', { status: 502 })
      if (tokenAttempt === 4) return new Response('unavailable', { status: 503 })
      return new Response(JSON.stringify({ access_token: 'retry-tok', refresh_token: 'retry-ref', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  try {
    const sleeps = []
    const adapter = createKimiOAuthAdapter({
      host: 'https://auth.kimi.com',
      dataRoot: dir,
      credentialStore: store,
      sleepFn: async (_signal, ms) => { sleeps.push(ms) },
    })
    const ctrl = new AbortController()
    await adapter.login({
      dataRoot: dir,
      signal: ctrl.signal,
      region: 'global',
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not run') },
    })
    assert.strictEqual(tokenAttempt, 5, 'must retry 4 transient failures then succeed')
    assert.deepEqual(sleeps, [1000, 1000, 1000, 1000])
    assert.strictEqual(store.data.get('kimi-oauth').access, 'retry-tok')
    assert.strictEqual(calls[0].init.redirect, 'error', 'device authorization must pass redirect:error')
    assert.ok(calls[0].init.signal instanceof AbortSignal, 'device authorization must pass an AbortSignal')
    assert.notStrictEqual(calls[0].init.signal, ctrl.signal, 'device authorization timeout signal must wrap caller signal')
    for (const call of calls.slice(1)) {
      assert.strictEqual(call.init.redirect, 'error', 'token poll must pass redirect:error')
      assert.ok(call.init.signal instanceof AbortSignal, 'token poll must pass an AbortSignal')
      assert.notStrictEqual(call.init.signal, ctrl.signal, 'token poll timeout signal must wrap caller signal')
    }
  } finally {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('kimi selfcheck: device login fails boundedly after 5 consecutive transient failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-kimi-bound-'))
  const realFetch = globalThis.fetch
  const store = {
    data: new Map(),
    async read(id) { return this.data.get(id) },
    async modify(id, fn) { const next = await fn(this.data.get(id)); this.data.set(id, next); return next },
    async delete(id) { this.data.delete(id) },
  }
  let polls = 0
  let sleeps = 0
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/api/oauth/device_authorization')) {
      return new Response(JSON.stringify({
        user_code: 'KIMI-B',
        device_code: 'dev-bound',
        verification_uri: 'https://auth.kimi.com/v',
        expires_in: 600,
        interval: 1,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    polls++
    return new Response('unavailable', { status: 503 })
  }
  try {
    const adapter = createKimiOAuthAdapter({
      host: 'https://auth.kimi.com',
      dataRoot: dir,
      credentialStore: store,
      sleepFn: async () => { sleeps++ },
    })
    await assert.rejects(
      () => adapter.login({
        dataRoot: dir,
        signal: new AbortController().signal,
        region: 'global',
        notify: () => {},
        prompt: async () => { throw new Error('prompt should not run') },
      }),
      /Token poll failed: 503/,
    )
    assert.strictEqual(polls, 5, 'transient failures must be bounded at 5 attempts')
    assert.strictEqual(sleeps, 4, 'only 4 sleeps happen before the 5th failure throws')
    assert.strictEqual(store.data.has('kimi-oauth'), false)
  } finally {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('kimi selfcheck: onPassiveResponse returns rejected snapshot on 429 and null otherwise', async () => {
  const adapter = createKimiOAuthAdapter({ dataRoot: tempDir })
  const ok = await adapter.onPassiveResponse({ dataRoot: tempDir }, new Response('{}', { status: 200 }))
  assert.strictEqual(ok, null)
  const limited = await adapter.onPassiveResponse({ dataRoot: tempDir }, new Response(null, { status: 429 }))
  assert.ok(limited)
  assert.strictEqual(limited.providerId, 'kimi-oauth')
  assert.strictEqual(limited.status, 'ok')
  assert.strictEqual(limited.source, 'passive')
  assert.deepEqual(limited.windows, [
    { id: 'rate_limit', name: 'Rate limit', used: 100, limit: 100, status: 'rejected' },
  ])
})

// === Kimi OpenAI compat: every OAuth model must use Moonshot/Kimi compat ===
const KIMI_COMPAT_FIELDS = {
  supportsDeveloperRole: false,
  supportsStore: false,
  supportsReasoningEffort: false,
  maxTokensField: 'max_tokens',
  supportsStrictMode: false,
  thinkingFormat: 'deepseek',
  requiresReasoningContentOnAssistantMessages: true,
}

function assertKimiCompat(model, label) {
  assert.ok(model && model.compat && typeof model.compat === 'object', `${label}: model must carry compat`)
  for (const [key, expected] of Object.entries(KIMI_COMPAT_FIELDS)) {
    assert.strictEqual(model.compat[key], expected, `${label}: compat.${key} must be ${JSON.stringify(expected)}`)
  }
}

await test('kimi selfcheck: KIMI_OPENAI_COMPAT and adapter.defaultModelCompat pin Kimi compat fields', () => {
  assert.deepEqual({ ...KIMI_OPENAI_COMPAT }, KIMI_COMPAT_FIELDS)
  const adapter = createKimiOAuthAdapter({ dataRoot: '' })
  assert.deepEqual(adapter.defaultModelCompat, KIMI_COMPAT_FIELDS)
})

await test('kimi selfcheck: fallback listModels attaches full KIMI_OPENAI_COMPAT to every model', async () => {
  const adapter = createKimiOAuthAdapter({ dataRoot: '' })
  const cred = { type: 'oauth', access: 'tok', region: 'global' }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('internal error', { status: 500 })
  try {
    const models = await adapter.listModels({ dataRoot: '' }, cred)
    assert.ok(models.length >= 2, 'fallback must return models')
    for (const model of models) {
      assertKimiCompat(model, `fallback ${model.id}`)
    }
    const coding = models.find(m => m.id === 'kimi-for-coding')
    assert.ok(coding, 'fallback includes kimi-for-coding')
    assert.strictEqual(coding.reasoning, true, 'kimi-for-coding must keep reasoning enabled')
    const k25 = models.find(m => m.id === 'kimi-k2.5')
    assert.ok(k25 && k25.reasoning === true, 'kimi-k2.5 must keep reasoning enabled')
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('kimi selfcheck: discovered listModels attaches full KIMI_OPENAI_COMPAT in both regions', async () => {
  const adapter = createKimiOAuthAdapter({ dataRoot: '' })
  const realFetch = globalThis.fetch
  const requestedUrls = []
  globalThis.fetch = async (input) => {
    const url = String(input)
    requestedUrls.push(url)
    return new Response(JSON.stringify({
      data: [
        { id: 'kimi-for-coding', name: 'Kimi for Coding', supports_reasoning: true },
        { id: 'k3.1-pro', name: 'K3.1 Pro', supports_reasoning: true },
        { id: 'k3.2-flash', name: 'K3.2 Flash', reasoning: false },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    for (const [region, expectedUrl] of [
      ['mainland-cn', 'https://api.kimi.com/coding/v1/models'],
      ['global', 'https://api.kimi.ai/coding/v1/models'],
    ]) {
      requestedUrls.length = 0
      const cred = { type: 'oauth', access: 'tok', region }
      const models = await adapter.listModels({ dataRoot: '' }, cred)
      assert.deepEqual(requestedUrls, [expectedUrl], `${region}: discovery must hit the regional models endpoint`)
      const ids = models.map(m => m.id)
      for (const id of ['kimi-for-coding', 'k3.1-pro', 'k3.2-flash']) {
        assert.ok(ids.includes(id), `${region}: discovered models must include ${id}`)
      }
      for (const model of models) {
        assertKimiCompat(model, `${region} discovered ${model.id}`)
      }
    }
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('kimi selfcheck: custom OAuth model inherits defaultModelCompat via mergeOAuthProviderModels', () => {
  const adapter = createKimiOAuthAdapter({ dataRoot: '' })
  const discovered = [
    { id: 'k3.1-pro', name: 'K3.1 Pro', api: 'openai-completions', reasoning: true, compat: { ...KIMI_OPENAI_COMPAT } },
  ]
  const merged = mergeOAuthProviderModels(
    discovered,
    { customModels: [{ id: 'k3.2-custom' }] },
    'openai-completions',
    adapter.defaultModelCompat,
  )
  const custom = merged.effectiveModels.find(m => m.id === 'k3.2-custom')
  assert.ok(custom, 'custom model must be emitted')
  assertKimiCompat(custom, 'custom k3.2-custom')

  const negative = mergeOAuthProviderModels(
    discovered,
    { customModels: [{ id: 'k3.2-custom' }] },
    'openai-completions',
  )
  const customNoCompat = negative.effectiveModels.find(m => m.id === 'k3.2-custom')
  assert.ok(customNoCompat, 'custom model must be emitted without defaultCompat')
  assert.strictEqual('compat' in customNoCompat, false, 'omitting defaultCompat must not inject an empty compat')
})

await test('kimi selfcheck: reasoning resolution combines with KIMI_OPENAI_COMPAT without developer role', async () => {
  const adapter = createKimiOAuthAdapter({ dataRoot: '' })
  const cred = { type: 'oauth', access: 'tok', region: 'mainland-cn' }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    data: [{ id: 'kimi-for-coding', name: 'Kimi for Coding', supports_reasoning: true }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  try {
    const models = await adapter.listModels({ dataRoot: '' }, cred)
    const model = models.find(m => m.id === 'kimi-for-coding')
    assert.ok(model && model.reasoning === true, 'Kimi reasoning model must be discovered')
    const patch = resolveThinkingRequest(model, 'medium')
    assert.ok(patch, 'reasoning model must resolve a thinking patch for medium')
    assert.ok(
      ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(patch.reasoning),
      `resolved reasoning must be a valid pi level, got ${patch.reasoning}`,
    )
    const combined = { ...model, compat: { ...KIMI_OPENAI_COMPAT } }
    assert.strictEqual(combined.compat.supportsDeveloperRole, false)
    // Mirrors pi-ai openai-completions: useDeveloperRole = model.reasoning && compat.supportsDeveloperRole.
    const emitsDeveloperRole = Boolean(combined.reasoning && combined.compat.supportsDeveloperRole)
    assert.strictEqual(emitsDeveloperRole, false, 'compat must prevent role:"developer" from being emitted')
  } finally {
    globalThis.fetch = realFetch
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
