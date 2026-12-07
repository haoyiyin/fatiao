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

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
