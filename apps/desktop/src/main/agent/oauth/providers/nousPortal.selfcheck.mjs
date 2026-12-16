/**
 * Selfcheck for nousPortal adapter.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/nousPortal.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { createNousPortalAdapter, parseNousWindowGauges, parseNousAccountQuota } from './nousPortal.ts'
import { OAuthCredentialExpiredError } from '../types.ts'
import { setOAuthCredentialStore } from '../storeRef.ts'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isFallbackModelList } from './shared.ts'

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

// === Test device code flow with correct endpoints ===
await test('nousPortal selfcheck: login uses /api/oauth/device/code endpoint', async () => {
  const entries = new Map()
  const store = {
    read: async (key) => entries.get(key) || null,
    modify: async (key, fn) => {
      const existing = entries.get(key) || {}
      const updated = await fn(existing)
      entries.set(key, updated)
      return updated
    }
  }
  setOAuthCredentialStore(store)

  let deviceCodeBody = ''
  let tokenBody = ''
  let pendingResolve = null

  const mockServer = await startMockServer(9994, (req, res) => {
    if (req.url === '/api/oauth/device/code' && req.method === 'POST') {
      // Assert JSON body
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        deviceCodeBody = body
        assert.ok(body.includes('client_id'), 'device_code request must include client_id')
        assert.ok(body.includes('scope'), 'device_code request must include scope')
        assert.ok(!body.includes('grant_type'), 'device_code request should NOT include grant_type')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          device_code: 'test-code',
          user_code: 'TEST-123',
          verification_uri: 'http://localhost:9994/verify',
          verification_uri_complete: 'http://localhost:9994/verify',
          expires_in: 900
        }))
      })
    } else if (req.url === '/api/oauth/token' && req.method === 'POST') {
      // Assert JSON body with device_code
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        tokenBody = body
        assert.ok(body.includes('device_code'), 'token poll must include device_code')
        assert.ok(body.includes('grant_type'), 'token poll must include grant_type')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'nous-access-token',
          refresh_token: 'nous-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer'
        }))
      })
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9994' })
    await adapter.login({
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not be called') }
    })

    assert.ok(deviceCodeBody.length > 0, 'device_code body should be captured')
    assert.ok(tokenBody.length > 0, 'token poll body should be captured')
    assert.ok(deviceCodeBody.includes('\"client_id\":\"hermes-cli\"'), 'device_code body must contain client_id')

    const cred = entries.get('nous-portal')
    assert.ok(cred, 'credential should be persisted')
    assert.strictEqual(cred.type, 'oauth')
    assert.ok(cred.access?.startsWith('nous-access-token'), 'access should be nous-access-token')
    assert.ok(cred.refresh?.startsWith('nous-refresh-token'), 'refresh should be nous-refresh-token')
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test authorization_pending retry on HTTP 400 ===
await test('nousPortal selfcheck: handles HTTP 400 authorization_pending retry', async () => {
  const entries = new Map()
  const store = {
    read: async (key) => entries.get(key) || null,
    modify: async (key, fn) => {
      const existing = entries.get(key) || {}
      const updated = await fn(existing)
      entries.set(key, updated)
      return updated
    }
  }
  setOAuthCredentialStore(store)

  let callCount = 0
  const mockServer = await startMockServer(9995, (req, res) => {
    if (req.url === '/api/oauth/device/code' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        device_code: 'test-code',
        user_code: 'TEST-123',
        verification_uri: 'http://localhost:9995/verify',
        verification_uri_complete: 'http://localhost:9995/verify',
        expires_in: 900
      }))
    } else if (req.url === '/api/oauth/token' && req.method === 'POST') {
      callCount++
      if (callCount < 3) {
        // Return authorization_pending on first two calls
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'authorization_pending', interval: 1 }))
      } else {
        // Success on third call
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'nous-access-token',
          refresh_token: 'nous-refresh-token',
          expires_in: 3600
        }))
      }
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9995' })
    await adapter.login({
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not be called') }
    })

    assert.equal(callCount, 3, 'should retry 3 times before success')

    const cred = entries.get('nous-portal')
    assert.ok(cred, 'credential should be persisted after retries')
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test slow_down handling ===
await test('nousPortal selfcheck: handles slow_down by increasing interval', async () => {
  const entries = new Map()
  const store = {
    read: async (key) => entries.get(key) || null,
    modify: async (key, fn) => {
      const existing = entries.get(key) || {}
      const updated = await fn(existing)
      entries.set(key, updated)
      return updated
    }
  }
  setOAuthCredentialStore(store)

  let callCount = 0
  const mockServer = await startMockServer(9996, (req, res) => {
    if (req.url === '/api/oauth/device/code' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        device_code: 'test-code',
        user_code: 'TEST-123',
        verification_uri: 'http://localhost:9996/verify',
        verification_uri_complete: 'http://localhost:9996/verify',
        expires_in: 900
      }))
    } else if (req.url === '/api/oauth/token' && req.method === 'POST') {
      callCount++
      if (callCount === 1) {
        // First call returns slow_down
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'slow_down', interval: 2 }))
      } else {
        // Second call succeeds
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'nous-access-token',
          refresh_token: 'nous-refresh-token',
          expires_in: 3600
        }))
      }
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9996' })
    await adapter.login({
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not be called') }
    })

    assert.equal(callCount, 2, 'should retry once after slow_down')

    const cred = entries.get('nous-portal')
    assert.ok(cred, 'credential should be persisted after slow_down')
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test bad verification_uri origin/hash rejection ===
await test('nousPortal selfcheck: rejects bad verification_uri origin/hash', async () => {
  const mockServer = await startMockServer(9998, (req, res) => {
    if (req.url === '/api/oauth/device/code' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        device_code: 'test-code',
        user_code: 'TEST-123',
        verification_uri: 'https://evil.com/verify',
        verification_uri_complete: 'https://evil.com/verify#hash',
        expires_in: 900
      }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  try {
    const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9998' })
    try {
      await adapter.login({
        notify: () => {},
        prompt: async () => 'ok'
      })
      assert.fail('Should have thrown')
    } catch (e) {
      assert.ok(e.message.includes('Invalid verification URI'))
    }
  } finally {
    mockServer.close()
  }
})

// === Test refresh with JSON body ===
await test('nousPortal selfcheck: refresh uses /api/oauth/token with JSON body', async () => {
  const entries = new Map()
  const store = {
    read: async (key) => entries.get(key) || null,
    modify: async (key, fn) => {
      const existing = entries.get(key) || { type: 'oauth', access: 'old-token', refresh: 'old-refresh' }
      const updated = await fn(existing)
      entries.set(key, updated)
      return updated
    }
  }
  setOAuthCredentialStore(store)

  let refreshTokenBody = ''
  const mockServer = await startMockServer(9997, (req, res) => {
    if (req.url === '/api/oauth/token' && req.method === 'POST') {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        refreshTokenBody = body
        assert.ok(body.includes('refresh_token'), 'refresh must include refresh_token')
        assert.ok(body.includes('grant_type'), 'refresh must include grant_type')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'new-access-token',
          refresh_token: 'new-refresh-token',
          expires_in: 3600
        }))
      })
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9997' })
    const ctx = {
      getCredential: async () => ({ access: 'old-token', refresh: 'old-refresh', expires: Date.now() + 300_000 }),
      forceRefresh: async () => ({ access: 'new-token', refresh: 'new-refresh', expires: Date.now() + 300_000 })
    }
    await adapter.refresh(ctx, { access: 'old-token', refresh: 'old-refresh', expires: Date.now() + 300_000 })

    assert.ok(refreshTokenBody.length > 0, 'refresh body should be captured')
    assert.ok(refreshTokenBody.includes('\"grant_type\":\"refresh_token\"'), 'refresh body must contain grant_type=refresh_token')
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test invalid_grant -> OAuthCredentialExpiredError ===
await test('nousPortal selfcheck: refresh invalid_grant 400->OAuthCredentialExpiredError', async () => {
  const mockServer = await startMockServer(9999, (req, res) => {
    if (req.url === '/api/oauth/token' && req.method === 'POST') {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'invalid_grant' }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  try {
    const entries = new Map()
    const store = {
      read: async (key) => entries.get(key) || null,
      modify: async (key, fn) => {
        const existing = entries.get(key) || { type: 'oauth', access: 'old-token', refresh: 'old-refresh' }
        const updated = await fn(existing)
        entries.set(key, updated)
        return updated
      }
    }
    setOAuthCredentialStore(store)

    const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9999' })
    const ctx = {
      getCredential: async () => ({ access: 'old-token', refresh: 'old-refresh', expires: Date.now() + 300_000 }),
      forceRefresh: async () => ({ access: 'new-token', refresh: 'new-refresh', expires: Date.now() + 300_000 })
    }

    try {
      await adapter.refresh(ctx, { access: 'old-token', refresh: 'old-refresh', expires: Date.now() + 300_000 })
      assert.fail('Should have thrown')
    } catch (e) {
      assert.ok(e.message.includes('invalid_grant'), 'invalid_grant should be in error message')
    }

    setOAuthCredentialStore(undefined)
  } finally {
    mockServer.close()
  }
})

const tempDir = mkdtempSync(join(tmpdir(), 'fatiao-nous-'))

try {
  // Test: login persists without prompt
  await test('nousPortal selfcheck: login persists without prompt', async () => {
    const entries = new Map()
    const store = {
      read: async (key) => entries.get(key) || null,
      modify: async (key, fn) => {
        const existing = entries.get(key) || {}
        const updated = await fn(existing)
        entries.set(key, updated)
        return updated
      }
    }
    setOAuthCredentialStore(store)

    let promptCalled = false
    const mockServer = await startMockServer(9993, (req, res) => {
      if (req.url === '/api/oauth/device/code' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          device_code: 'test-code',
          user_code: 'TEST-123',
          verification_uri: 'http://localhost:9993/verify',
          verification_uri_complete: 'http://localhost:9993/verify',
          expires_in: 900
        }))
      } else if (req.url === '/api/oauth/token' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'nous-access-token',
          refresh_token: 'nous-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer'
        }))
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    try {
      const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9993' })
      await adapter.login({
        notify: () => {},
        prompt: async () => { promptCalled = true; throw new Error('prompt should not be called') }
      })

      assert.strictEqual(promptCalled, false, 'prompt should not be called during login')

      const cred = entries.get('nous-portal')
      assert.ok(cred, 'credential should be persisted')
      assert.strictEqual(cred.type, 'oauth')
      assert.ok(cred.access?.startsWith('nous-access-token'), 'access should be nous-access-token')
      assert.ok(cred.refresh?.startsWith('nous-refresh-token'), 'refresh should be nous-refresh-token')
      assert.ok(cred.expires > Date.now(), 'expires should be in future')
      assert.strictEqual(cred.plan, 'Nous Portal')
    } finally {
      mockServer.close()
      setOAuthCredentialStore(undefined)
    }
  })
} finally {
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
}

await test('nousPortal selfcheck: source guard asserting zero reference to .hermes/auth.json', async () => {
  const fs = await import('fs')
  const path = new URL('./nousPortal.ts', import.meta.url).pathname
  const code = fs.readFileSync(path, 'utf8')
  assert.ok(!code.includes('.hermes') && !code.includes('auth.json'))
})

// === Test listModels works ===
await test('nousPortal selfcheck: listModels fetches models from inferenceBaseUrl', async () => {
  // Mock server serves models at /v1/models
  let receivedPath = ''
  const mockServer = await startMockServer(9990, (req, res) => {
    receivedPath = req.url
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        data: [
          { id: 'model-1' },
          { id: 'model-2' }
        ]
      }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    // Create credential with inferenceBaseUrl pointing to our mock server
    const cred = {
      type: 'oauth',
      access: 'test-token',
      refresh: '',
      expires: Date.now() + 3600_000,
      plan: 'Nous Portal',
      extra: { inferenceBaseUrl: 'http://localhost:9990/v1' }
    }

    const adapter = createNousPortalAdapter()
    const ctx = { getCredential: async () => cred }
    const models = await adapter.listModels(ctx, cred)

    assert.ok(Array.isArray(models), 'listModels should return array')
    const ids = models.map((m) => m.id)
    assert.ok(ids.includes('model-1'), `should include model-1, got: ${ids.join(', ')}`)
    assert.ok(ids.includes('model-2'), `should include model-2, got: ${ids.join(', ')}`)
    assert.strictEqual(receivedPath, '/v1/models', 'should call /v1/models endpoint')
  } finally {
    mockServer.close()
  }
})

// === Test relative gateway path forwarding ===
await test('nousPortal selfcheck: relative gateway path /chat/completions forwards correctly', async () => {
  let receivedPath = ''
  const mockServer = await startMockServer(9989, (req, res) => {
    receivedPath = req.url
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [] }))
  })

  try {
    const adapter = createNousPortalAdapter()

    const cred = {
      type: 'oauth',
      access: 'test-token',
      refresh: '',
      expires: Date.now() + 3600_000,
      plan: 'Nous Portal',
      extra: { inferenceBaseUrl: 'http://localhost:9989/v1' }
    }

    const ctx = {
      getCredential: async () => cred,
      onResponse: async () => {}
    }

    await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/chat/completions',
      headers: {},
      body: Buffer.from('{}')
    })

    assert.strictEqual(receivedPath, '/v1/chat/completions', `should forward to /v1/chat/completions, got ${receivedPath}`)
  } finally {
    mockServer.close()
  }
})

await test('nousPortal selfcheck: relative gateway path /v1/chat/completions forwards correctly (no double /v1)', async () => {
  let receivedPath = ''
  const mockServer = await startMockServer(9988, (req, res) => {
    receivedPath = req.url
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [] }))
  })

  try {
    const adapter = createNousPortalAdapter()

    const cred = {
      type: 'oauth',
      access: 'test-token',
      refresh: '',
      expires: Date.now() + 3600_000,
      plan: 'Nous Portal',
      extra: { inferenceBaseUrl: 'http://localhost:9988/v1' }
    }

    const ctx = {
      getCredential: async () => cred,
      onResponse: async () => {}
    }

    await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {},
      body: Buffer.from('{}')
    })

    // Should be /v1/chat/completions (not /v1/v1/...)
    assert.strictEqual(receivedPath, '/v1/chat/completions', `should forward to /v1/chat/completions without double /v1, got ${receivedPath}`)
  } finally {
    mockServer.close()
  }
})

// === Test inference_base_url from token response routes to welcome-api ===
await test('nousPortal selfcheck: inference_base_url from token response routes to welcome-api.nousresearch.com/v1', async () => {
  let deviceCodeHandled = false
  let tokenHandled = false

  const mockServer = await startMockServer(9987, (req, res) => {
    if (req.url === '/api/oauth/device/code' && req.method === 'POST') {
      deviceCodeHandled = true
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        device_code: 'test-device-code',
        user_code: 'TEST-USER-CODE',
        verification_uri: 'http://localhost:9987/verify',
        verification_uri_complete: 'http://localhost:9987/verify',
        expires_in: 900
      }))
    } else if (req.url === '/api/oauth/token' && req.method === 'POST') {
      tokenHandled = true
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        access_token: 'test-token',
        refresh_token: 'test-refresh',
        expires_in: 3600,
        inference_base_url: 'http://localhost:9987'
      }))
    } else if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'test-model' }] }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const entries = new Map()
    const store = {
      read: async (key) => entries.get(key) || null,
      modify: async (key, fn) => {
        const existing = entries.get(key) || {}
        const updated = await fn(existing)
        entries.set(key, updated)
        return updated
      }
    }
    setOAuthCredentialStore(store)

    const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9987' })
    await adapter.login({
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not be called') }
    })

    const cred = entries.get('nous-portal')
    assert.ok(cred, 'credential should be persisted')
    assert.ok(cred.extra?.inferenceBaseUrl, 'extra.inferenceBaseUrl should be set')
    assert.strictEqual(cred.extra.inferenceBaseUrl, 'http://localhost:9987/v1', 'should use inference_base_url from token response')

    // Now test listModels uses the stored inferenceBaseUrl
    const ctx = { getCredential: async () => cred }
    const models = await adapter.listModels(ctx, cred)

    assert.ok(Array.isArray(models), 'listModels should return array')
    const ids = models.map((m) => m.id)
    assert.ok(ids.includes('test-model'), `should include test-model, got: ${ids.join(', ')}`)
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test disallowed origins are rejected ===
await test('nousPortal selfcheck: disallowed origins are rejected', async () => {
  let deviceCodeHandled = false

  const mockServer = await startMockServer(9986, (req, res) => {
    if (req.url === '/api/oauth/device/code' && req.method === 'POST') {
      deviceCodeHandled = true
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        device_code: 'test-device-code',
        user_code: 'TEST-USER-CODE',
        verification_uri: 'http://localhost:9986/verify',
        verification_uri_complete: 'http://localhost:9986/verify',
        expires_in: 900
      }))
    } else if (req.url === '/api/oauth/token' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        access_token: 'test-token',
        refresh_token: 'test-refresh',
        expires_in: 3600,
        inference_base_url: 'http://localhost:9986'
      }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const entries = new Map()
    const store = {
      read: async (key) => entries.get(key) || null,
      modify: async (key, fn) => {
        const existing = entries.get(key) || {}
        const updated = await fn(existing)
        entries.set(key, updated)
        return updated
      }
    }
    setOAuthCredentialStore(store)

    const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9986' })
    await adapter.login({
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not be called') }
    })

    const cred = entries.get('nous-portal')
    const ctx = { getCredential: async () => cred }

    try {
      // Try to use disallowed origin (not in allowedOrigins)
      await adapter.forwardRequest(ctx, {
        method: 'GET',
        path: 'https://evil-domain.com/v1/models',
        headers: {},
        body: Buffer.from('')
      })
      assert.fail('Should have thrown for disallowed origin')
    } catch (e) {
      assert.ok(e.message.includes('Disallowed origin'), `should reject disallowed origin, got: ${e.message}`)
    }
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === listModels: empty / malformed payload and already-aborted signal fall back to the static list ===
// Regression: model discovery must never hang or return an empty list when the
// upstream answers 200 with no usable rows, or when the caller aborts first.
await test('nousPortal selfcheck: listModels falls back on empty data, malformed data, and aborted signal', async () => {
  const adapter = createNousPortalAdapter()
  const cred = {
    type: 'oauth',
    access: 'test-token',
    refresh: '',
    expires: Date.now() + 3600_000,
    plan: 'Nous Portal',
    extra: { inferenceBaseUrl: 'http://127.0.0.1:9/v1' },
  }
  const realFetch = globalThis.fetch
  const fallbacks = ['Hermes-3-Llama-3.1-70B', 'Hermes-3-Llama-3.1-405B']
  const stub = (payload) => async (input, init) => {
    assert.ok(init?.signal, 'listModels must pass an AbortSignal to fetch')
    if (init.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    globalThis.fetch = stub({ data: [] })
    let models = await withDeadline(adapter.listModels({}, cred), 2000, 'listModels empty data')
    for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `empty data must fall back to ${id}, got ${models.map(m => m.id).join(',')}`)
    assert.equal(isFallbackModelList(models), true, 'nous offline fallback must be marked')

    globalThis.fetch = stub({ data: [{}] })
    models = await withDeadline(adapter.listModels({}, cred), 2000, 'listModels malformed data')
    for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `malformed data must fall back to ${id}, got ${models.map(m => m.id).join(',')}`)

    const ctrl = new AbortController()
    ctrl.abort()
    models = await withDeadline(adapter.listModels({ signal: ctrl.signal }, cred), 2000, 'listModels aborted signal')
    for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `aborted signal must fall back to ${id}, got ${models.map(m => m.id).join(',')}`)
    assert.equal(isFallbackModelList(models), true, 'nous aborted fallback must be marked')
  } finally {
    globalThis.fetch = realFetch
    setOAuthCredentialStore(undefined)
  }
})


// === refresh classifies HTTP 401 as OAuthCredentialExpiredError ===
await test('nousPortal selfcheck: refresh 401 throws OAuthCredentialExpiredError', async () => {
  const { OAuthCredentialExpiredError } = await import('../types.ts')
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('{"error":"invalid_grant"}', { status: 401 })
  try {
    const store = {
      read: async () => ({ type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 3600_000 }),
      modify: async (_id, fn) => fn({ type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 3600_000 }),
      delete: async () => {},
    }
    const adapter = createNousPortalAdapter({ credentialStore: store })
    let threw = null
    try {
      await adapter.refresh({ dataRoot: '/tmp' }, { type: 'oauth', access: 'a', refresh: 'r' })
    } catch (err) {
      threw = err
    }
    assert.ok(threw instanceof OAuthCredentialExpiredError, 'HTTP 401 refresh must throw OAuthCredentialExpiredError')
  } finally {
    globalThis.fetch = realFetch
  }
})

// === quota gauges / account / passive ===
await test('nousPortal selfcheck: quotaSupport is hybrid and parseNousWindowGauges validates', async () => {
  assert.strictEqual(createNousPortalAdapter().quotaSupport, 'hybrid')
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  const windows = parseNousWindowGauges(JSON.stringify([
    { id: 'day', scope: 'all', used_bp: 5000, resets_at_ms: now + 86400000 },
    { id: 'week', scope: 'all', used_bp: 8500 },
    { id: 'top_tier', scope: 'top_tier', used_bp: 10000 },
    { id: 'day', scope: 'all', used_bp: 1 },
    { id: 'bad', scope: 'nope', used_bp: 1 },
    { id: 'bad2', scope: 'all', used_bp: 10001 },
    { id: 'custom', scope: 'all', used_bp: 123, label: ' Custom ' },
  ]), { nowMs: now })
  assert.deepStrictEqual(windows.map(w => [w.id, w.name, w.used, w.status]), [['day', 'Daily', 50, 'ok'], ['week', '7d', 85, 'warn'], ['top_tier', 'Large', 100, 'rejected'], ['custom', 'Custom', 1.2, 'ok']])
  assert.strictEqual(windows[0].resetsAt, new Date(now + 86400000).toISOString())
  assert.strictEqual(windows[2].aside, true)
  assert.deepStrictEqual(parseNousWindowGauges('not json'), [])
})

await test('nousPortal selfcheck: parseNousAccountQuota gauges/monthly/balance fallbacks', async () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  const g = parseNousAccountQuota({ usage_window: { gauges: [{ id: 'month', scope: 'all', used_bp: 2500 }] }, subscription: { plan: 'Pro' }, user: { email: 'a@b.c' } }, { nowMs: now })
  assert.strictEqual(g.windows[0].name, 'Monthly')
  assert.strictEqual(g.plan, 'Pro')
  assert.strictEqual(g.accountLabel, 'a@b.c')
  assert.strictEqual(g.readAt, new Date(now).toISOString())
  const m = parseNousAccountQuota({ subscription: { monthly_credits: 50, credits_remaining: 12.5, current_period_end: '2026-02-01', plan: 'Plus' } }, { nowMs: now })
  assert.strictEqual(m.windows[0].id, 'monthly-credits')
  assert.strictEqual(m.windows[0].used, 75)
  assert.strictEqual(m.windows[0].note, '$12.50 / $50.00 left')
  assert.strictEqual(m.windows[0].resetsAt, '2026-02-01')
  const b = parseNousAccountQuota({ paid_service_access: { purchased_credits_remaining: '3.50' } }, { nowMs: now })
  assert.strictEqual(b.windows[0].amount, 3.5)
  assert.strictEqual(b.windows[0].display, '$3.50')
  const b2 = parseNousAccountQuota({ purchased_credits_remaining: 0 }, { nowMs: now })
  assert.strictEqual(b2.windows[0].status, 'warn')
  const empty = parseNousAccountQuota({}, { nowMs: now })
  assert.strictEqual(empty.status, 'unavailable')
})

await test('nousPortal selfcheck: readQuota active account, 401 expired, 403 unavailable', async () => {
  const cred = { type: 'oauth', access: 'tok', refresh: '' }
  const realFetch = globalThis.fetch
  const calls = []
  try {
    const adapter = createNousPortalAdapter({ portalOrigin: 'https://portal.nousresearch.com' })
    globalThis.fetch = async (url, init) => { calls.push(String(url)); return new Response(JSON.stringify({ subscription: { monthly_credits: 10, credits_remaining: 10 } }), { status: 200 }) }
    const snap = await adapter.readQuota({ dataRoot: '/tmp' }, cred)
    assert.deepStrictEqual(calls, ['https://portal.nousresearch.com/api/oauth/account'])
    assert.strictEqual(snap.windows[0].used, 0)
    globalThis.fetch = async () => new Response('x', { status: 401 })
    await assert.rejects(() => adapter.readQuota({ dataRoot: '/tmp' }, cred), (e) => e instanceof OAuthCredentialExpiredError)
    globalThis.fetch = async () => new Response('x', { status: 403 })
    const unavailable = await adapter.readQuota({ dataRoot: '/tmp' }, cred)
    assert.strictEqual(unavailable.status, 'unavailable')
  } finally { globalThis.fetch = realFetch }
})

await test('nousPortal selfcheck: onPassiveResponse reads x-nous-credits-window-gauges header', async () => {
  const adapter = createNousPortalAdapter()
  const header = JSON.stringify([{ id: 'day', scope: 'all', used_bp: 9000 }])
  const snap = await adapter.onPassiveResponse({ dataRoot: '/tmp' }, new Response('{}', { status: 200, headers: { 'x-nous-credits-window-gauges': header } }))
  assert.strictEqual(snap.source, 'passive')
  assert.strictEqual(snap.windows[0].used, 90)
  const limited = await adapter.onPassiveResponse({ dataRoot: '/tmp' }, new Response('{}', { status: 429 }))
  assert.strictEqual(limited.error, 'Rate limit exceeded')
})

await test('nousPortal selfcheck: listModels dynamic metadata and models[] shape', async () => {
  const cred = { type: 'oauth', access: 'tok', extra: { inferenceBaseUrl: 'http://127.0.0.1:9/v1' } }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ models: [
    { id: 'hermes-4-thinking', display_name: 'Hermes 4 Thinking', context_length: 200000, max_output_tokens: 16384, input_modalities: ['text', 'image'] },
    { id: 'plain-model', name: 'Plain', context_window: 32768, max_tokens: 4096, reasoning: false },
    { id: 'hermes-4-thinking' },
  ] }), { status: 200 })
  try {
    const adapter = createNousPortalAdapter()
    const models = await adapter.listModels({ dataRoot: '/tmp' }, cred)
    assert.strictEqual(models.length, 2)
    assert.strictEqual(models[0].name, 'Hermes 4 Thinking')
    assert.strictEqual(models[0].reasoning, true)
    assert.deepStrictEqual(models[0].input, ['text', 'image'])
    assert.strictEqual(models[0].contextWindow, 200000)
    assert.strictEqual(models[0].maxTokens, 16384)
    assert.strictEqual(models[1].reasoning, false)
    assert.strictEqual(models[1].contextWindow, 32768)
  } finally { globalThis.fetch = realFetch }
})

// === forwardRequest propagates ctx.signal ===
await test('nousPortal selfcheck: forwardRequest passes ctx.signal to upstream fetch', async () => {
  const realFetch = globalThis.fetch
  let capturedSignal
  globalThis.fetch = async (_url, init) => { capturedSignal = init?.signal; return new Response('{}', { status: 200 }) }
  try {
    const adapter = createNousPortalAdapter()
    const ctrl = new AbortController()
    const cred = { type: 'oauth', access: 'tok', extra: { inferenceBaseUrl: 'https://inference-api.nousresearch.com/v1' } }
    await adapter.forwardRequest(
      { dataRoot: '/tmp', signal: ctrl.signal, getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} },
      { method: 'POST', path: '/v1/chat/completions', search: '', headers: {}, body: new Uint8Array() },
    )
    assert.strictEqual(capturedSignal, ctrl.signal, 'ctx.signal must be forwarded to upstream fetch')
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('nousPortal selfcheck: refresh network fetch runs outside credential store modify', async () => {
  const realFetch = globalThis.fetch
  let networkDone = false
  const entries = new Map()
  const store = {
    read: async (key) => entries.get(key) || null,
    modify: async (key, fn) => {
      assert.equal(networkDone, true, 'modify callback must run after the network fetch resolves')
      const updated = await fn(entries.get(key))
      entries.set(key, updated)
      return updated
    },
  }
  globalThis.fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 15))
    networkDone = true
    return new Response(JSON.stringify({ access_token: 'fresh-access', refresh_token: 'fresh-refresh', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const cred = { type: 'oauth', access: 'old-token', refresh: 'old-refresh', expires: Date.now() - 1 }
    entries.set('nous-portal', cred)
    const adapter = createNousPortalAdapter({ portalOrigin: 'https://portal.nousresearch.com', credentialStore: store })
    const updated = await adapter.refresh({ dataRoot: '/tmp' }, cred)
    assert.equal(updated.access, 'fresh-access')
    assert.equal(entries.get('nous-portal').refresh, 'fresh-refresh')
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('nousPortal selfcheck: refresh logout during write-back never resurrects credential', async () => {
  const realFetch = globalThis.fetch
  let wrote = false
  const cred = { type: 'oauth', access: 'old-token', refresh: 'old-refresh', expires: Date.now() - 1 }
  const store = {
    read: async () => cred,
    modify: async (_key, fn) => { const next = await fn(undefined); if (next !== undefined) wrote = true; return next },
    delete: async () => {},
  }
  globalThis.fetch = async () => new Response(JSON.stringify({ access_token: 'late', refresh_token: 'late-r', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  try {
    const adapter = createNousPortalAdapter({ portalOrigin: 'https://portal.nousresearch.com', credentialStore: store })
    await assert.rejects(
      () => adapter.refresh({ dataRoot: '/tmp' }, cred),
      (err) => err instanceof OAuthCredentialExpiredError,
    )
    assert.equal(wrote, false, 'nous logout must not be resurrected')
  } finally {
    globalThis.fetch = realFetch
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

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

function startMockServer(port, handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(port, () => resolve(server))
  })
}
