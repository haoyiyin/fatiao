/**
 * Selfcheck for grok OAuth adapter (native xAI device code flow).
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/grok.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { createGrokOAuthAdapter } from './grok.ts'
import { setOAuthCredentialStore } from '../storeRef.ts'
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

// === Test native xAI device code login ===
await test('grok selfcheck: login uses /oauth2/device/code endpoint with form-urlencoded body', async () => {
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

  const mockServer = await startMockServer(9991, (req, res) => {
    if (req.url === '/oauth2/device/code' && req.method === 'POST') {
      // Assert form-urlencoded body
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        deviceCodeBody = body
        assert.ok(body.includes('client_id='), 'device_code request must include client_id')
        assert.ok(body.includes('scope='), 'device_code request must include scope')
        assert.ok(body.includes('referrer=pi'), 'device_code request must include referrer=pi')
        assert.ok(!body.includes('{'), 'device_code request must NOT receive JSON body')
        
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          device_code: 'xai-device-123',
          user_code: 'XAI-456',
          verification_uri: 'https://auth.x.ai/verify',
          verification_uri_complete: 'https://auth.x.ai/verify',
          expires_in: 900,
          interval: 5
        }))
      })
    } else if (req.url === '/oauth2/token' && req.method === 'POST') {
      // First call returns authorization_pending
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        tokenBody = body
        const params = new URLSearchParams(body)
        assert.ok(params.has('device_code'), 'token poll must include device_code')
        assert.strictEqual(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code', 'token poll must include full grant_type')
        
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'xai-access-token',
          refresh_token: 'xai-refresh-token',
          expires_in: 3600
        }))
      })
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const adapter = createGrokOAuthAdapter({ authOrigin: 'http://localhost:9991' })
    await adapter.login({
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not be called') },
      signal: new AbortController().signal,
    })

    assert.ok(deviceCodeBody.length > 0, 'device_code body should be captured')
    assert.ok(tokenBody.length > 0, 'token poll body should be captured')

    const cred = entries.get('grok-oauth')
    assert.ok(cred, 'credential should be persisted')
    assert.strictEqual(cred.type, 'oauth')
    assert.strictEqual(cred.access, 'xai-access-token')
    assert.strictEqual(cred.refresh, 'xai-refresh-token')
    assert.strictEqual(cred.authMode, 'device_code', 'authMode must be device_code')
    assert.strictEqual(cred.plan, 'xAI (Grok)', 'plan must be xAI (Grok)')
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test authorization_pending retry ===
await test('grok selfcheck: handles authorization_pending retry before success', async () => {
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
  const mockServer = await startMockServer(9992, (req, res) => {
    if (req.url === '/oauth2/device/code' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        device_code: 'xai-device-123',
        user_code: 'XAI-456',
        verification_uri: 'http://localhost:9992/verify',
        verification_uri_complete: 'http://localhost:9992/verify',
        expires_in: 900,
        interval: 1
      }))
    } else if (req.url === '/oauth2/token' && req.method === 'POST') {
      callCount++
      if (callCount < 3) {
        // Return authorization_pending on first two calls
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'authorization_pending', interval: 1 }))
      } else {
        // Success on third call
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'xai-access-token',
          refresh_token: 'xai-refresh-token',
          expires_in: 3600
        }))
      }
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const adapter = createGrokOAuthAdapter({ authOrigin: 'http://localhost:9992' })
    await adapter.login({
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not be called') },
      signal: new AbortController().signal,
    })

    assert.equal(callCount, 3, 'should retry 3 times before success')

    const cred = entries.get('grok-oauth')
    assert.ok(cred, 'credential should be persisted after retries')
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test slow_down handling ===
await test('grok selfcheck: handles slow_down by increasing interval', async () => {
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
  const mockServer = await startMockServer(9993, (req, res) => {
    if (req.url === '/oauth2/device/code' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        device_code: 'xai-device-123',
        user_code: 'XAI-456',
        verification_uri: 'http://localhost:9993/verify',
        verification_uri_complete: 'http://localhost:9993/verify',
        expires_in: 900,
        interval: 1
      }))
    } else if (req.url === '/oauth2/token' && req.method === 'POST') {
      callCount++
      if (callCount === 1) {
        // First call returns slow_down
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'slow_down', interval: 2 }))
      } else {
        // Second call succeeds
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'xai-access-token',
          refresh_token: 'xai-refresh-token',
          expires_in: 3600
        }))
      }
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const adapter = createGrokOAuthAdapter({ authOrigin: 'http://localhost:9993' })
    await adapter.login({
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not be called') },
      signal: new AbortController().signal,
    })

    assert.equal(callCount, 2, 'should retry once after slow_down')

    const cred = entries.get('grok-oauth')
    assert.ok(cred, 'credential should be persisted after slow_down')
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test refresh success ===
await test('grok selfcheck: refresh succeeds and preserves refresh token', async () => {
  const entries = new Map()
  const store = {
    read: async (key) => entries.get(key) || null,
    modify: async (key, fn) => {
      const existing = entries.get(key) || { 
        refresh: 'old-refresh-token',
        access: 'old-access-token',
        expires: Date.now() + 300_000,
        plan: 'xAI (Grok)'
      }
      const updated = await fn(existing)
      entries.set(key, updated)
      return updated
    }
  }
  setOAuthCredentialStore(store)

  const mockServer = await startMockServer(9994, (req, res) => {
    if (req.url === '/oauth2/token' && req.method === 'POST') {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        const params = new URLSearchParams(body)
        assert.strictEqual(params.get('grant_type'), 'refresh_token', 'refresh must use refresh_token grant_type')
        assert.strictEqual(params.get('refresh_token'), 'old-refresh-token', 'refresh must include old refresh token')
        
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
    const adapter = createGrokOAuthAdapter({ authOrigin: 'http://localhost:9994' })
    const ctx = {
      getCredential: async () => ({ access: 'old-access-token', refresh: 'old-refresh-token', expires: Date.now() + 300_000 }),
      forceRefresh: async () => ({ access: 'new-access-token', refresh: 'new-refresh-token', expires: Date.now() + 300_000 })
    }
    await adapter.refresh(ctx, { access: 'old-access-token', refresh: 'old-refresh-token', expires: Date.now() + 300_000 })

    const cred = entries.get('grok-oauth')
    assert.ok(cred, 'credential should be refreshed')
    assert.strictEqual(cred.access, 'new-access-token')
    assert.strictEqual(cred.refresh, 'new-refresh-token')
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test refresh invalid_grant -> OAuthCredentialExpiredError ===
await test('grok selfcheck: refresh invalid_grant throws OAuthCredentialExpiredError', async () => {
  const mockServer = await startMockServer(9995, (req, res) => {
    if (req.url === '/oauth2/token' && req.method === 'POST') {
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
        const existing = entries.get(key) || { refresh: 'old-refresh-token' }
        const updated = await fn(existing)
        entries.set(key, updated)
        return updated
      }
    }
    setOAuthCredentialStore(store)

    const adapter = createGrokOAuthAdapter({ authOrigin: 'http://localhost:9995' })
    const ctx = {
      getCredential: async () => ({ access: 'old-access-token', refresh: 'old-refresh-token', expires: Date.now() + 300_000 }),
      forceRefresh: async () => ({ access: 'new-access-token', refresh: 'new-refresh-token', expires: Date.now() + 300_000 })
    }

    try {
      await adapter.refresh(ctx, { access: 'old-access-token', refresh: 'old-refresh-token', expires: Date.now() + 300_000 })
      assert.fail('Should have thrown OAuthCredentialExpiredError')
    } catch (e) {
      assert.ok(e.message.includes('invalid_grant') || e.message.includes('credential invalid'), 'invalid_grant should trigger OAuthCredentialExpiredError')
    }

    setOAuthCredentialStore(undefined)
  } finally {
    mockServer.close()
  }
})

// === Test readQuota returns unavailable without proxyUrl ===
await test('grok selfcheck: readQuota returns unavailable when no proxyUrl', async () => {
  const adapter = createGrokOAuthAdapter()
  const ctx = {
    getCredential: async () => ({ access: 'test-token', refresh: '', expires: Date.now() + 300_000 }),
    forceRefresh: async () => ({ access: 'test-token', refresh: '', expires: Date.now() + 300_000 })
  }
  const cred = { access: 'test-token', refresh: '', expires: Date.now() + 300_000 }
  
  const result = await adapter.readQuota(ctx, cred)
  assert.strictEqual(result.status, 'unavailable')
  assert.strictEqual(result.source, 'unavailable')
  assert.strictEqual(result.windows.length, 0)
})

// === Test status returns correct plan ===
await test('grok selfcheck: status returns xAI (Grok) plan', async () => {
  const adapter = createGrokOAuthAdapter()
  const ctx = {
    getCredential: async () => ({ access: 'test-token', refresh: '', expires: Date.now() + 300_000 }),
    forceRefresh: async () => ({ access: 'test-token', refresh: '', expires: Date.now() + 300_000 })
  }
  const cred = { access: 'test-token', refresh: '', expires: Date.now() + 300_000 }
  
  const status = await adapter.status(ctx, cred)
  assert.strictEqual(status.signedIn, true)
  assert.strictEqual(status.status, 'connected')
  assert.strictEqual(status.plan, 'xAI (Grok)')
})

// === Test needsRefresh logic ===
await test('grok selfcheck: needsRefresh uses cred.expires', async () => {
  const adapter = createGrokOAuthAdapter()
  const now = Date.now()
  
  const freshCred = { access: 'test-token', refresh: '', expires: now + 600_000 }
  assert.strictEqual(adapter.needsRefresh(freshCred, now), false)
  
  const expiredCred = { access: 'test-token', refresh: '', expires: now - 100_000 }
  assert.strictEqual(adapter.needsRefresh(expiredCred, now), true)
  
  const soonExpiredCred = { access: 'test-token', refresh: '', expires: now + 200_000 }
  assert.strictEqual(adapter.needsRefresh(soonExpiredCred, now), true)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

function startMockServer(port, handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(port, () => resolve(server))
  })
}
