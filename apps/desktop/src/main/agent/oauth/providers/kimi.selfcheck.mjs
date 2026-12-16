/**
 * Selfcheck for kimiUsage + kimi adapter.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/kimi.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { createKimiOAuthAdapter } from './kimi.ts'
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

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
