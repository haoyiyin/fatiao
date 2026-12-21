/**
 * Selfcheck for grok OAuth adapter (native xAI device code flow).
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/grok.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { OAuthCredentialExpiredError } from '../types.ts'
import { createGrokOAuthAdapter, grokOAuthAdapter, isTrustedGrokVerificationUri, GROK_CLI_PROXY_BASE_URL, GROK_CLI_VERSION, GROK_FALLBACK_MODELS, grokCliHeaders, getGrokClientVersion, setGrokClientVersion } from './grok.ts'
import { setOAuthCredentialStore } from '../storeRef.ts'
import { isFallbackModelList } from './shared.ts'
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

// === isTrustedGrokVerificationUri: pure origin policy ===
// Regression: xAI returns https://accounts.x.ai/... while token polling stays on
// https://auth.x.ai. Strict origin equality broke every Grok login with
// "Invalid verification URI". These cases pin the relaxed-but-still-strict policy.
await test('grok selfcheck: isTrustedGrokVerificationUri accepts accounts.x.ai for auth.x.ai origin', () => {
  assert.strictEqual(
    isTrustedGrokVerificationUri('https://accounts.x.ai/oauth2/device?user_code=ABC', 'https://auth.x.ai'),
    true,
    'accounts.x.ai must be trusted when auth origin is auth.x.ai',
  )
})

await test('grok selfcheck: isTrustedGrokVerificationUri accepts auth.x.ai for auth.x.ai origin', () => {
  assert.strictEqual(
    isTrustedGrokVerificationUri('https://auth.x.ai/oauth2/device', 'https://auth.x.ai'),
    true,
    'exact origin match must be trusted',
  )
})

await test('grok selfcheck: isTrustedGrokVerificationUri accepts same-origin localhost server', () => {
  assert.strictEqual(
    isTrustedGrokVerificationUri('http://localhost:9991/verify', 'http://localhost:9991'),
    true,
    'same-origin http localhost must be trusted (offline test servers)',
  )
})

await test('grok selfcheck: isTrustedGrokVerificationUri rejects downgraded http for https x.ai origin', () => {
  assert.strictEqual(
    isTrustedGrokVerificationUri('http://accounts.x.ai/oauth2/device', 'https://auth.x.ai'),
    false,
    'http must never be trusted when the auth origin is https',
  )
})

await test('grok selfcheck: isTrustedGrokVerificationUri rejects lookalike x.ai suffix', () => {
  assert.strictEqual(
    isTrustedGrokVerificationUri('https://evil-x.ai/oauth2/device', 'https://auth.x.ai'),
    false,
    'evil-x.ai is not an x.ai subdomain',
  )
})

await test('grok selfcheck: isTrustedGrokVerificationUri rejects unrelated domain', () => {
  assert.strictEqual(
    isTrustedGrokVerificationUri('https://evil.example.com/oauth2/device', 'https://auth.x.ai'),
    false,
    'unrelated domains must be rejected',
  )
})

await test('grok selfcheck: isTrustedGrokVerificationUri rejects embedded credentials and fragments', () => {
  assert.strictEqual(
    isTrustedGrokVerificationUri('https://user:pass@accounts.x.ai/oauth2/device', 'https://auth.x.ai'),
    false,
    'embedded credentials must be rejected',
  )
  assert.strictEqual(
    isTrustedGrokVerificationUri('https://accounts.x.ai/oauth2/device#frag', 'https://auth.x.ai'),
    false,
    'fragment must be rejected',
  )
})

await test('grok selfcheck: isTrustedGrokVerificationUri rejects x.ai widening from a non-x.ai origin', () => {
  assert.strictEqual(
    isTrustedGrokVerificationUri('https://accounts.x.ai/oauth2/device', 'http://localhost:9991'),
    false,
    'a local origin must not widen to x.ai hosts',
  )
})

await test('grok selfcheck: isTrustedGrokVerificationUri rejects unparsable inputs', () => {
  assert.strictEqual(isTrustedGrokVerificationUri('not a url', 'https://auth.x.ai'), false)
  assert.strictEqual(isTrustedGrokVerificationUri('https://accounts.x.ai/oauth2/device', 'not a url'), false)
  assert.strictEqual(isTrustedGrokVerificationUri('javascript:alert(1)', 'https://auth.x.ai'), false)
})

// === Login accepts the live xAI accounts.x.ai verification URI (offline) ===
await test('grok selfcheck: login accepts accounts.x.ai verification URI while polling auth.x.ai', async () => {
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

  const realFetch = globalThis.fetch
  const fetched = []
  const notifications = []
  const opened = []
  globalThis.fetch = async (url, init) => {
    const href = String(url)
    fetched.push({ href, redirect: init?.redirect })
    const json = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (href === 'https://auth.x.ai/oauth2/device/code') {
      return json({
        device_code: 'xai-device-abc',
        user_code: 'TEST-1234',
        verification_uri: 'https://accounts.x.ai/oauth2/device',
        verification_uri_complete: 'https://accounts.x.ai/oauth2/device?user_code=TEST-1234',
        expires_in: 1800,
        interval: 5,
      })
    }
    if (href === 'https://auth.x.ai/oauth2/token') {
      return json({ access_token: 'xai-access-token', refresh_token: 'xai-refresh-token', expires_in: 3600 })
    }
    throw new Error(`unexpected fetch: ${href}`)
  }

  try {
    const adapter = createGrokOAuthAdapter({ authOrigin: 'https://auth.x.ai' })
    await adapter.login({
      notify: (event) => notifications.push(event),
      prompt: async () => { throw new Error('prompt should not be called') },
      signal: new AbortController().signal,
      openExternal: async (uri) => { opened.push(uri) },
    })

    const deviceCodeNote = notifications.find(n => n.type === 'device_code')
    assert.ok(deviceCodeNote, 'device_code notification must be sent')
    assert.strictEqual(deviceCodeNote.userCode, 'TEST-1234')
    assert.strictEqual(
      deviceCodeNote.verificationUri,
      'https://accounts.x.ai/oauth2/device?user_code=TEST-1234',
      'device_code notification must carry the accounts.x.ai verification URI',
    )
    assert.ok(deviceCodeNote.verificationUri.startsWith('https://accounts.x.ai/'), 'must not be rewritten to auth.x.ai')
    assert.deepStrictEqual(opened, ['https://accounts.x.ai/oauth2/device?user_code=TEST-1234'], 'browser opens the accounts.x.ai URI')

    assert.ok(fetched.some(f => f.href === 'https://auth.x.ai/oauth2/device/code'), 'device code request stays on auth.x.ai')
    assert.ok(fetched.some(f => f.href === 'https://auth.x.ai/oauth2/token'), 'token poll stays on auth.x.ai')
    for (const entry of fetched) {
      assert.strictEqual(entry.redirect, 'error', `fetch to ${entry.href} must set redirect: 'error'`)
    }

    const cred = entries.get('grok-oauth')
    assert.ok(cred, 'credential must be persisted after a successful login')
    assert.strictEqual(cred.access, 'xai-access-token')
    assert.strictEqual(cred.refresh, 'xai-refresh-token')
    assert.strictEqual(cred.authMode, 'device_code')
  } finally {
    globalThis.fetch = realFetch
    setOAuthCredentialStore(undefined)
  }
})

await test('grok selfcheck: login rejects untrusted lookalike verification URI', async () => {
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

  const realFetch = globalThis.fetch
  const notifications = []
  const opened = []
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href === 'https://auth.x.ai/oauth2/device/code') {
      return new Response(JSON.stringify({
        device_code: 'xai-device-abc',
        user_code: 'TEST-1234',
        verification_uri: 'https://evil-x.ai/oauth2/device',
        expires_in: 1800,
        interval: 5,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    throw new Error(`unexpected fetch: ${href}`)
  }

  try {
    const adapter = createGrokOAuthAdapter({ authOrigin: 'https://auth.x.ai' })
    await assert.rejects(
      () => adapter.login({
        notify: (event) => notifications.push(event),
        prompt: async () => { throw new Error('prompt should not be called') },
        signal: new AbortController().signal,
        openExternal: async (uri) => { opened.push(uri) },
      }),
      /Invalid verification URI/,
      'lookalike verification URI must throw Invalid verification URI',
    )
    assert.strictEqual(notifications.filter(n => n.type === 'device_code').length, 0, 'no device_code notification for a rejected URI')
    assert.deepStrictEqual(opened, [], 'browser must not open a rejected URI')
    assert.strictEqual(entries.size, 0, 'no credential persisted for a rejected URI')
  } finally {
    globalThis.fetch = realFetch
    setOAuthCredentialStore(undefined)
  }
})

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
          verification_uri: 'http://localhost:9991/oauth2/authorize',
          verification_uri_complete: 'http://localhost:9991/oauth2/authorize',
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
        type: 'oauth',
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
        const existing = entries.get(key) || { type: 'oauth', refresh: 'old-refresh-token' }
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

// === Test listModels works ===
await test('grok selfcheck: listModels returns models', async () => {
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

  let modelRequestUrl = ''
  const mockServer = await startMockServer(9985, (req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      modelRequestUrl = req.url
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        data: [
          { id: 'grok-4.5' },
          { id: 'grok-4.3' }
        ]
      }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const adapter = createGrokOAuthAdapter({ apiBaseUrl: 'http://localhost:9985/v1' })

    const cred = {
      type: 'oauth',
      access: 'test-token',
      refresh: '',
      expires: Date.now() + 3600_000,
      plan: 'xAI (Grok)',
      authMode: 'device_code'
    }

    const ctx = { getCredential: async () => cred }
    const models = await adapter.listModels(ctx, cred)

    assert.ok(Array.isArray(models), 'listModels should return array')
    const ids = models.map((m) => m.id)
    assert.ok(ids.includes('grok-4.5'), `should include grok-4.5, got: ${ids.join(', ')}`)
    assert.ok(ids.includes('grok-4.3'), `should include grok-4.3, got: ${ids.join(', ')}`)
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test unknown HTTP 400 poll error fails fast ===
await test('grok selfcheck: unknown HTTP 400 poll error fails fast (does not loop)', async () => {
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
  const mockServer = await startMockServer(9984, (req, res) => {
    if (req.url === '/oauth2/device/code' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        device_code: 'xai-device-123',
        user_code: 'XAI-456',
        verification_uri: 'http://localhost:9984/verify',
        verification_uri_complete: 'http://localhost:9984/verify',
        expires_in: 900,
        interval: 1
      }))
    } else if (req.url === '/oauth2/token' && req.method === 'POST') {
      callCount++
      // Return unknown error immediately - should fail fast, not loop 60 times
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unknown_error', message: 'Something went wrong' }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  try {
    const adapter = createGrokOAuthAdapter({ authOrigin: 'http://localhost:9984' })

    try {
      await adapter.login({
        notify: () => {},
        prompt: async () => { throw new Error('prompt should not be called') },
        signal: new AbortController().signal,
      })
      assert.fail('Should have thrown')
    } catch (e) {
      assert.ok(e.message.includes('Unknown error') || e.message.includes('400'), 'should fail with unknown error')
      assert.ok(callCount === 1, `should fail fast after 1 call, not loop; got ${callCount}`)
    }
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test forwardRequest normalizes /v1/responses ===
await test('grok selfcheck: forwardRequest normalizes /v1/responses -> https://api.x.ai/v1/responses', async () => {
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

  let receivedPath = ''
  const mockServer = await startMockServer(9983, (req, res) => {
    receivedPath = req.url
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ output: [] }))
  })

  try {
    const adapter = createGrokOAuthAdapter({ apiBaseUrl: 'https://api.x.ai/v1' })

    const cred = {
      type: 'oauth',
      access: 'test-token',
      refresh: '',
      expires: Date.now() + 3600_000,
      plan: 'xAI (Grok)',
      authMode: 'device_code'
    }

    const ctx = {
      getCredential: async () => cred,
      onResponse: async () => {}
    }

    const origFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      receivedPath = String(url)
      return new Response(JSON.stringify({ output: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    try {
      const res = await adapter.forwardRequest(ctx, {
        method: 'POST',
        path: '/v1/responses',
        search: '',
        headers: {},
        body: Buffer.from('{}')
      })
      assert.strictEqual(res.status, 200)
      assert.strictEqual(receivedPath, 'https://api.x.ai/v1/responses', 'should normalize /v1/responses to https://api.x.ai/v1/responses')
    } finally {
      globalThis.fetch = origFetch
    }
  } finally {
    mockServer.close()
    setOAuthCredentialStore(undefined)
  }
})

// === Test readQuota defaults to cli-chat-proxy billing (live quota) ===
await test('grok selfcheck: readQuota fetches cli-chat-proxy billing by default', async () => {
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ config: { creditUsagePercent: 25, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-01-01T00:00:00.000Z', end: '2026-01-08T00:00:00.000Z' }, onDemandUsed: { val: 5 }, onDemandCap: { val: 20 } } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const adapter = createGrokOAuthAdapter()
    const cred = { access: 'test-token', refresh: '', expires: Date.now() + 300_000 }
    const result = await adapter.readQuota({ dataRoot: '/tmp' }, cred)
    assert.strictEqual(calls.length, 1)
    assert.strictEqual(calls[0].url, 'https://cli-chat-proxy.grok.com/v1/billing?format=credits')
    assert.strictEqual(calls[0].init.redirect, 'error')
    assert.strictEqual(result.status, 'ok')
    assert.strictEqual(result.windows[0].name, '7d')
    assert.strictEqual(result.windows[0].used, 25)
    assert.ok(result.readAt)
  } finally { globalThis.fetch = realFetch }
})

await test('grok selfcheck: readQuota 412 returns unavailable gracefully', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('no billing', { status: 412 })
  try {
    const adapter = createGrokOAuthAdapter({ apiBaseUrl: 'http://127.0.0.1:9/v1' })
    const result = await adapter.readQuota({ dataRoot: '/tmp' }, { access: 't', refresh: '' })
    assert.strictEqual(result.status, 'unavailable')
    assert.strictEqual(result.source, 'unavailable')
    assert.deepStrictEqual(result.windows, [])
    assert.ok(result.readAt)
  } finally { globalThis.fetch = realFetch }
})

await test('grok selfcheck: readQuota 401 expired throws OAuthCredentialExpiredError', async () => {
  const { OAuthCredentialExpiredError } = await import('../types.ts')
  const realFetch = globalThis.fetch
  try {
    const adapter = createGrokOAuthAdapter({ apiBaseUrl: 'http://127.0.0.1:9/v1' })
    globalThis.fetch = async () => new Response('invalid or expired credentials', { status: 401 })
    await assert.rejects(() => adapter.readQuota({ dataRoot: '/tmp' }, { access: 't', refresh: '' }), (e) => e instanceof OAuthCredentialExpiredError)
    globalThis.fetch = async () => new Response('', { status: 401 })
    await assert.rejects(() => adapter.readQuota({ dataRoot: '/tmp' }, { access: 't', refresh: '' }), (e) => e instanceof OAuthCredentialExpiredError)
  } finally { globalThis.fetch = realFetch }
})

await test('grok selfcheck: parseGrokBillingUsage reads nested config.* fields and productUsage fallback', async () => {
  const { parseGrokBillingUsage } = await import('./grokUsage.ts')
  const snap = parseGrokBillingUsage({ config: { creditUsagePercent: 85, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-01-01T00:00:00.000Z', end: '2026-01-08T00:00:00.000Z' }, billingPeriodEnd: '2026-02-01T00:00:00.000Z', onDemandUsed: { val: 10 }, onDemandCap: { val: 10 } } })
  assert.strictEqual(snap.windows[0].name, '7d')
  assert.strictEqual(snap.windows[0].spanSeconds, 604800)
  assert.strictEqual(snap.windows[0].resetsAt, '2026-01-08T00:00:00.000Z')
  assert.strictEqual(snap.windows[0].status, 'warn')
  assert.strictEqual(snap.windows[1].used, 100)
  assert.strictEqual(snap.windows[1].status, 'rejected')
  assert.ok(snap.readAt)
  const snap2 = parseGrokBillingUsage({ config: { productUsage: [{ usagePercent: 10 }, { usagePercent: 42 }], billingPeriodStart: '2026-01-01T00:00:00.000Z', billingPeriodEnd: '2026-01-31T00:00:00.000Z' }, currentPeriod: { end: '2026-01-31T00:00:00.000Z' } })
  assert.strictEqual(snap2.windows[0].used, 42)
  assert.strictEqual(snap2.windows[0].name, '30d')
  const snap3 = parseGrokBillingUsage({ onDemandUsed: { val: 1 }, onDemandCap: { val: 4 }, config: { creditUsagePercent: 10 } })
  assert.strictEqual(snap3.windows.find(w => w.id === 'ondemand').used, 25)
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

// === listModels: empty / malformed payload and already-aborted signal fall back to the static list ===
// Regression: model discovery must never hang or return an empty list when the
// upstream answers 200 with no usable rows, or when the caller aborts first.
await test('grok selfcheck: listModels falls back on empty data, malformed data, and aborted signal', async () => {
  const adapter = createGrokOAuthAdapter({ apiBaseUrl: 'http://127.0.0.1:9/v1' })
  const cred = {
    type: 'oauth',
    access: 'test-token',
    refresh: '',
    expires: Date.now() + 3600_000,
    plan: 'xAI (Grok)',
    authMode: 'device_code'
  }
  const realFetch = globalThis.fetch
  const fallbacks = GROK_FALLBACK_MODELS.map(m => m.id)
  const stub = (payload) => async (input, init) => {
    assert.ok(init?.signal, 'listModels must pass an AbortSignal to fetch')
    if (init.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    globalThis.fetch = stub({ data: [] })
    let models = await withDeadline(adapter.listModels({ getCredential: async () => cred }, cred), 2000, 'listModels empty data')
    for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `empty data must fall back to ${id}, got ${models.map(m => m.id).join(',')}`)

    globalThis.fetch = stub({ data: [{}] })
    models = await withDeadline(adapter.listModels({ getCredential: async () => cred }, cred), 2000, 'listModels malformed data')
    for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `malformed data must fall back to ${id}, got ${models.map(m => m.id).join(',')}`)

    const ctrl = new AbortController()
    ctrl.abort()
    models = await withDeadline(adapter.listModels({ getCredential: async () => cred, signal: ctrl.signal }, cred), 2000, 'listModels aborted signal')
    for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `aborted signal must fall back to ${id}, got ${models.map(m => m.id).join(',')}`)
  } finally {
    globalThis.fetch = realFetch
    setOAuthCredentialStore(undefined)
  }
})


// === onPassiveResponse: healthy 2xx must not clobber active quota ===
await test('grok selfcheck: onPassiveResponse returns null on 2xx and a window on 429', async () => {
  const adapter = createGrokOAuthAdapter({ apiBaseUrl: 'https://api.x.ai/v1' })
  const ok = await adapter.onPassiveResponse({ dataRoot: '/tmp' }, new Response('{}', { status: 200 }))
  assert.strictEqual(ok, null, '2xx passive response must be null')
  const limited = await adapter.onPassiveResponse({ dataRoot: '/tmp' }, new Response('{}', { status: 429, headers: { 'retry-after': '30' } }))
  assert.ok(limited && limited.windows.length === 1, '429 still produces a rate-limit window')
})

// === grokUsage rate-limit reset header lookup ===
await test('grok selfcheck: parseGrok429Reset reads real ratelimit reset headers', async () => {
  const { parseGrok429Reset } = await import('./grokUsage.ts')
  const fromX = parseGrok429Reset({ 'x-ratelimit-reset': '1700000000' })
  assert.strictEqual(fromX, new Date(1700000000 * 1000).toISOString(), 'x-ratelimit-reset parsed as epoch seconds')
  const fromGeneric = parseGrok429Reset({ 'X-RateLimit-Reset-Requests': '1700000100' })
  assert.strictEqual(fromGeneric, new Date(1700000100 * 1000).toISOString(), 'case-insensitive /ratelimit.*reset/ header parsed')
  const fallback = parseGrok429Reset({}, 1_000_000)
  assert.strictEqual(fallback, new Date(1_000_000 + 5 * 60_000).toISOString(), 'missing headers fall back to now+5m')
})

// === forwardRequest propagates ctx.signal ===
await test('grok selfcheck: forwardRequest passes ctx.signal to upstream fetch', async () => {
  const realFetch = globalThis.fetch
  let capturedSignal
  globalThis.fetch = async (_url, init) => {
    capturedSignal = init?.signal
    return new Response('{}', { status: 200 })
  }
  try {
    const adapter = createGrokOAuthAdapter({ apiBaseUrl: 'https://api.x.ai/v1' })
    const ctrl = new AbortController()
    const cred = { type: 'oauth', access: 'tok', expires: Date.now() + 3600_000 }
    await adapter.forwardRequest(
      { dataRoot: '/tmp', signal: ctrl.signal, getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} },
      { method: 'POST', path: '/v1/responses', search: '', headers: {}, body: new Uint8Array() },
    )
    assert.strictEqual(capturedSignal, ctrl.signal, 'ctx.signal must be forwarded to upstream fetch')
  } finally {
    globalThis.fetch = realFetch
  }
})

// === runtime Grok CLI client version configuration ===
await test('grok selfcheck: setGrokClientVersion trims, rejects invalid, updates CLI headers, and restores default', () => {
  try {
    assert.strictEqual(getGrokClientVersion(), GROK_CLI_VERSION, 'default version starts at GROK_CLI_VERSION')
    setGrokClientVersion('  2.5.7  ')
    assert.strictEqual(getGrokClientVersion(), '2.5.7', 'version input is trimmed')
    const headers = grokCliHeaders()
    assert.strictEqual(headers['User-Agent'], 'grok-cli/2.5.7', 'User-Agent uses runtime version')
    assert.strictEqual(headers['x-grok-client-version'], '2.5.7', 'client version header uses runtime version')
    for (const bad of ['', '   ', '1.2 3', '1.2\t3', '1.2\n3', '1.2\u00003']) {
      assert.throws(() => setGrokClientVersion(bad), Error, `invalid version ${JSON.stringify(bad)} must throw`)
    }
    assert.strictEqual(getGrokClientVersion(), '2.5.7', 'rejected values leave the current version unchanged')
  } finally {
    setGrokClientVersion(GROK_CLI_VERSION)
  }
  assert.strictEqual(getGrokClientVersion(), GROK_CLI_VERSION, 'version restored in finally')
  assert.deepStrictEqual(grokCliHeaders(), {
    'User-Agent': 'grok-cli/1.0.44',
    'X-XAI-Token-Auth': 'xai-grok-cli',
    'x-grok-client-version': '1.0.44',
    'x-grok-client-identifier': 'grok-shell',
    'x-grok-client-surface': 'cli',
  }, 'headers restored to GROK_CLI_VERSION')
})

// === default endpoint + Grok CLI identity headers (OAuth proxy fix) ===
// Regression: OAuth Grok sessions are served by cli-chat-proxy.grok.com, not
// api.x.ai. Discovery without the CLI identity headers 401s upstream and the app
// silently showed a stale catalog that lacked grok-4.7. These tests pin the base
// URL and every header on BOTH calls, offline.
await test('grok selfcheck: default apiBaseUrl is the CLI proxy and listModels sends CLI headers', async () => {
  assert.strictEqual(GROK_CLI_PROXY_BASE_URL, 'https://cli-chat-proxy.grok.com/v1')
  assert.strictEqual(GROK_CLI_VERSION, '1.0.44')
  assert.deepStrictEqual(grokCliHeaders(), {
    'User-Agent': 'grok-cli/1.0.44',
    'X-XAI-Token-Auth': 'xai-grok-cli',
    'x-grok-client-version': '1.0.44',
    'x-grok-client-identifier': 'grok-shell',
    'x-grok-client-surface': 'cli',
  })

  const realFetch = globalThis.fetch
  const calls = []
  const cred = { type: 'oauth', access: 'proxy-token', refresh: '', expires: Date.now() + 3600_000 }
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ data: [{ id: 'grok-4.7' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const adapter = createGrokOAuthAdapter()
    const models = await adapter.listModels({ dataRoot: '/tmp', getCredential: async () => cred }, cred)

    assert.strictEqual(calls.length, 1, 'exactly one discovery request')
    assert.strictEqual(calls[0].url, 'https://cli-chat-proxy.grok.com/v1/models', 'default base must be the CLI proxy')
    assert.strictEqual(calls[0].init.redirect, 'error', 'model discovery must reject redirects')
    const h = normalizeHeaders(calls[0].init.headers)
    for (const [k, v] of Object.entries(grokCliHeaders())) {
      assert.strictEqual(h[k.toLowerCase()], v, `listModels must send ${k}`)
    }
    assert.strictEqual(h['authorization'], 'Bearer proxy-token', 'listModels must use the OAuth access token')
    assert.strictEqual(h['accept'], 'application/json')
    assert.deepStrictEqual(models.map(m => m.id), ['grok-4.7'])
  } finally {
    globalThis.fetch = realFetch
  }
})

// === listModels: dynamic metadata parsing from the proxy's `models` shape ===
await test('grok selfcheck: listModels parses models[] metadata (display_name, modalities, context_window)', async () => {
  const realFetch = globalThis.fetch
  const cred = { type: 'oauth', access: 'tok', refresh: '', expires: Date.now() + 3600_000 }
  globalThis.fetch = async () => new Response(JSON.stringify({
    models: [
      {
        id: ' grok-4.7 ',
        display_name: 'Grok 4.7 Display',
        name: '',
        reasoning: false,
        input_modalities: ['text', 'image', 'audio'],
        context_window: 400000,
        max_output_tokens: 16384,
      },
      {
        id: 'grok-4.7-build-fast',
        supports_vision: true,
        context_length: 300000,
        max_tokens: 9000,
      },
      { id: 'grok-4.7' },
      { id: '   ' },
      null,
    ],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  try {
    const adapter = createGrokOAuthAdapter()
    const models = await adapter.listModels({ dataRoot: '/tmp', getCredential: async () => cred }, cred)
    assert.deepStrictEqual(models.map(m => m.id), ['grok-4.7', 'grok-4.7-build-fast'], 'ids are trimmed and deduplicated')
    const first = models[0]
    assert.strictEqual(first.name, 'Grok 4.7 Display')
    assert.strictEqual(first.api, 'openai-responses')
    assert.strictEqual(first.reasoning, false)
    assert.deepStrictEqual(first.input, ['text', 'image'], 'unknown modalities are dropped, not passed through')
    assert.strictEqual(first.contextWindow, 400000)
    assert.strictEqual(first.maxTokens, 16384)
    const second = models[1]
    assert.strictEqual(second.name, 'grok-4.7-build-fast', 'name falls back to the id')
    assert.strictEqual(second.reasoning, true, 'reasoning defaults to true')
    assert.deepStrictEqual(second.input, ['text', 'image'], 'supports_vision maps to text+image')
    assert.strictEqual(second.contextWindow, 300000)
    assert.strictEqual(second.maxTokens, 9000)
  } finally {
    globalThis.fetch = realFetch
  }
})

// === listModels: every failure mode yields the CURRENT fallback catalog ===
await test('grok selfcheck: listModels falls back to GROK_FALLBACK_MODELS (incl. grok-4.7) on HTTP error and network failure', async () => {
  const realFetch = globalThis.fetch
  const cred = { type: 'oauth', access: 'tok', refresh: '', expires: Date.now() + 3600_000 }
  const expectedIds = GROK_FALLBACK_MODELS.map(m => m.id)
  assert.ok(expectedIds.includes('grok-4.7'), 'the fallback catalog must include grok-4.7')
  try {
    const adapter = createGrokOAuthAdapter()

    globalThis.fetch = async () => new Response('upstream down', { status: 502 })
    let models = await adapter.listModels({ dataRoot: '/tmp', getCredential: async () => cred }, cred)
    assert.deepStrictEqual(models.map(m => m.id), expectedIds, 'non-2xx must return the fallback catalog')

    globalThis.fetch = async () => { throw new Error('offline') }
    models = await adapter.listModels({ dataRoot: '/tmp', getCredential: async () => cred }, cred)
    assert.deepStrictEqual(models.map(m => m.id), expectedIds, 'network failure must return the fallback catalog')

    // Callers own their copy; a UI edit must not mutate the exported constant.
    models[0].name = 'mutated by caller'
    assert.strictEqual(GROK_FALLBACK_MODELS[0].name, 'Grok 4.7', 'fallback rows are cloned per call')
  } finally {
    globalThis.fetch = realFetch
  }
})

// === forwardRequest: default base, CLI identity, secret stripping, redirect policy ===
await test('grok selfcheck: forwardRequest targets the CLI proxy with CLI headers, strips inbound secrets, rejects redirects', async () => {
  const realFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init }
    return new Response(JSON.stringify({ output: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const adapter = createGrokOAuthAdapter()
    const cred = { type: 'oauth', access: 'oauth-access-token', refresh: '', expires: Date.now() + 3600_000 }
    const res = await adapter.forwardRequest(
      { dataRoot: '/tmp', signal: new AbortController().signal, getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} },
      {
        method: 'POST',
        path: '/v1/responses',
        search: '',
        headers: {
          authorization: 'Bearer inbound-should-not-leak',
          cookie: 'session=secret',
          host: 'evil.example',
          connection: 'keep-alive',
          'transfer-encoding': 'chunked',
          'x-api-key': 'sk-inbound',
          'user-agent': 'inbound-agent',
          'x-kept': 'kept',
        },
        body: Buffer.from('{}'),
      },
    )

    assert.strictEqual(res.status, 200)
    assert.strictEqual(captured.url, 'https://cli-chat-proxy.grok.com/v1/responses', 'default forward base must be the CLI proxy')
    assert.strictEqual(captured.init.redirect, 'error', 'forwardRequest must reject redirects')
    const h = normalizeHeaders(captured.init.headers)
    for (const [k, v] of Object.entries(grokCliHeaders())) {
      assert.strictEqual(h[k.toLowerCase()], v, `forwardRequest must send ${k}`)
    }
    assert.strictEqual(h['authorization'], 'Bearer oauth-access-token', 'the OAuth token replaces the inbound authorization')
    assert.strictEqual(h['x-kept'], 'kept', 'benign inbound headers are preserved')
    for (const stripped of ['cookie', 'host', 'connection', 'transfer-encoding', 'x-api-key']) {
      assert.ok(!(stripped in h), `forwardRequest must strip inbound ${stripped}`)
    }
    assert.strictEqual(h['user-agent'], 'grok-cli/1.0.44', 'Grok CLI identity overrides an inbound UA')
  } finally {
    globalThis.fetch = realFetch
  }
})

// === forwardRequest: strict origin allowlist (no localhost test bypass) ===
await test('grok selfcheck: default forwardRequest rejects untrusted loopback and evil-localhost origins without fetching', async () => {
  const realFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls++
    return new Response('{}', { status: 200 })
  }
  const cred = { type: 'oauth', access: 'oauth-access-token', refresh: '', expires: Date.now() + 3600_000 }
  const ctx = {
    dataRoot: '/tmp',
    signal: new AbortController().signal,
    getCredential: async () => cred,
    forceRefresh: async () => cred,
    onResponse: async () => {},
  }
  try {
    for (const target of ['http://127.0.0.1:9999/v1/responses', 'https://evil-localhost:9999/v1/responses']) {
      await assert.rejects(
        () => grokOAuthAdapter.forwardRequest(ctx, {
          method: 'POST',
          path: target,
          search: '',
          headers: {},
          body: Buffer.from('{}'),
        }),
        /Disallowed origin/,
        `default adapter must reject ${target}`,
      )
    }
    assert.strictEqual(fetchCalls, 0, 'rejected origins must not invoke fetch')
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('grok selfcheck: mock-server forwardRequest allows configured apiBaseUrl origin', async () => {
  const realFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init }
    return new Response(JSON.stringify({ output: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const cred = { type: 'oauth', access: 'mock-token', refresh: '', expires: Date.now() + 3600_000 }
  const ctx = {
    dataRoot: '/tmp',
    signal: new AbortController().signal,
    getCredential: async () => cred,
    forceRefresh: async () => cred,
    onResponse: async () => {},
  }
  try {
    const adapter = createGrokOAuthAdapter({ apiBaseUrl: 'http://127.0.0.1:9999/v1' })
    const res = await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: 'http://127.0.0.1:9999/v1/responses',
      search: '',
      headers: {},
      body: Buffer.from('{}'),
    })
    assert.strictEqual(res.status, 200)
    assert.strictEqual(captured.url, 'http://127.0.0.1:9999/v1/responses', 'configured apiBaseUrl origin must be allowed')
  } finally {
    globalThis.fetch = realFetch
  }
})

// === readQuota: legacy proxy mode also speaks the CLI identity ===
await test('grok selfcheck: readQuota with proxyUrl sends CLI headers and rejects redirects', async () => {
  const realFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const adapter = createGrokOAuthAdapter({ proxyUrl: 'https://cli-chat-proxy.grok.com/v1' })
    const cred = { type: 'oauth', access: 'quota-token', refresh: '', expires: Date.now() + 300_000 }
    await adapter.readQuota({ dataRoot: '/tmp' }, cred)
    assert.strictEqual(captured.url, 'https://cli-chat-proxy.grok.com/v1/billing?format=credits')
    assert.strictEqual(captured.init.redirect, 'error')
    const h = normalizeHeaders(captured.init.headers)
    for (const [k, v] of Object.entries(grokCliHeaders())) {
      assert.strictEqual(h[k.toLowerCase()], v, `readQuota must send ${k}`)
    }
    assert.strictEqual(h['authorization'], 'Bearer quota-token')
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('grok selfcheck: refresh logout during write-back never resurrects credential', async () => {
  const realFetch = globalThis.fetch
  let wrote = false
  const cred = { type: 'oauth', access: 'old-access', refresh: 'old-refresh', expires: Date.now() - 1000 }
  const store = {
    read: async () => cred,
    modify: async (_id, fn) => { const next = await fn(undefined); if (next !== undefined) wrote = true; return next },
    delete: async () => {},
  }
  globalThis.fetch = async () => new Response(JSON.stringify({ access_token: 'late', refresh_token: 'late-r', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  try {
    const adapter = createGrokOAuthAdapter({ credentialStore: store, authOrigin: 'http://127.0.0.1:1' })
    await assert.rejects(
      () => adapter.refresh({ dataRoot: '/tmp' }, cred),
      (err) => err instanceof OAuthCredentialExpiredError,
    )
    assert.equal(wrote, false, 'grok logout must not be resurrected')
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('grok selfcheck: concurrent refresh shares one single-flight network call', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  const cred = { type: 'oauth', access: 'old-access', refresh: 'old-refresh', expires: Date.now() - 1000 }
  let stored = { ...cred }
  const store = {
    read: async () => stored,
    modify: async (_id, fn) => { stored = await fn(stored); return stored },
    delete: async () => {},
  }
  globalThis.fetch = async () => {
    calls++
    await new Promise((resolve) => setTimeout(resolve, 25))
    return new Response(JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const adapter = createGrokOAuthAdapter({ credentialStore: store, authOrigin: 'http://127.0.0.1:1' })
    const [a, b, c] = await Promise.all([
      adapter.refresh({ dataRoot: '/tmp' }, cred),
      adapter.refresh({ dataRoot: '/tmp' }, cred),
      adapter.refresh({ dataRoot: '/tmp' }, cred),
    ])
    assert.strictEqual(calls, 1, 'concurrent grok refreshes must share one network call')
    assert.strictEqual(a.access, 'new-access')
    assert.strictEqual(b.access, 'new-access')
    assert.strictEqual(c.access, 'new-access')
  } finally {
    globalThis.fetch = realFetch
  }
})

// === fallback marking: failed discovery is marked, live discovery is not ===
await test('grok selfcheck: listModels marks fallback catalog and leaves live discovery unmarked', async () => {
  const realFetch = globalThis.fetch
  const cred = { type: 'oauth', access: 'tok', refresh: '', expires: Date.now() + 3600_000 }
  const adapter = createGrokOAuthAdapter({ apiBaseUrl: 'https://cli-chat-proxy.grok.com/v1' })
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: 'grok-4.7' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const live = await adapter.listModels({ dataRoot: '/tmp', getCredential: async () => cred }, cred)
    assert.strictEqual(isFallbackModelList(live), false, 'live discovery must stay unmarked')

    globalThis.fetch = async () => new Response('upstream down', { status: 502 })
    const fallback = await adapter.listModels({ dataRoot: '/tmp', getCredential: async () => cred }, cred)
    assert.strictEqual(isFallbackModelList(fallback), true, 'fallback catalog must be marked')
    assert.deepStrictEqual(fallback.map(m => m.id), GROK_FALLBACK_MODELS.map(m => m.id))
  } finally {
    globalThis.fetch = realFetch
  }
})

function grokLoginDeviceResponse() {
  return new Response(JSON.stringify({
    device_code: 'xai-device-123',
    user_code: 'XAI-456',
    verification_uri: 'https://accounts.x.ai/oauth2/device',
    verification_uri_complete: 'https://accounts.x.ai/oauth2/device?user_code=XAI-456',
    expires_in: 60,
    interval: 1,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

function makeLoginStore() {
  const entries = new Map()
  return {
    entries,
    store: {
      read: async (key) => entries.get(key) || null,
      modify: async (key, fn) => {
        const existing = entries.get(key) || {}
        const updated = await fn(existing)
        entries.set(key, updated)
        return updated
      },
    },
  }
}

await test('grok selfcheck: pollForToken recovers from transient fetch errors and 503', async () => {
  const realFetch = globalThis.fetch
  const { store, entries } = makeLoginStore()
  let tokenCalls = 0
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href === 'https://auth.x.ai/oauth2/device/code') return grokLoginDeviceResponse()
    if (href === 'https://auth.x.ai/oauth2/token') {
      tokenCalls++
      if (tokenCalls === 1) throw new TypeError('fetch failed')
      if (tokenCalls === 2) return new Response('unavailable', { status: 503 })
      if (tokenCalls === 3) return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400, headers: { 'Content-Type': 'application/json' } })
      return new Response(JSON.stringify({ access_token: 'recovered-token', refresh_token: 'r', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    throw new Error(`unexpected fetch: ${href}`)
  }
  try {
    const adapter = createGrokOAuthAdapter({ authOrigin: 'https://auth.x.ai', credentialStore: store })
    await adapter.login({
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not be called') },
      signal: new AbortController().signal,
    })
    assert.strictEqual(tokenCalls, 4, 'must retry transient error, 503, and pending before success')
    assert.strictEqual(entries.get('grok-oauth')?.access, 'recovered-token')
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('grok selfcheck: pollForToken resets transient failure streak after authorization_pending', async () => {
  const realFetch = globalThis.fetch
  const { store, entries } = makeLoginStore()
  let tokenCalls = 0
  const plan = [
    () => { throw new TypeError('fetch failed') },
    () => { throw new TypeError('fetch failed') },
    () => { throw new TypeError('fetch failed') },
    () => new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400, headers: { 'Content-Type': 'application/json' } }),
    () => { throw new TypeError('fetch failed') },
    () => { throw new TypeError('fetch failed') },
    () => { throw new TypeError('fetch failed') },
    () => new Response(JSON.stringify({ access_token: 'after-reset', refresh_token: 'r', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  ]
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href === 'https://auth.x.ai/oauth2/device/code') return grokLoginDeviceResponse()
    if (href === 'https://auth.x.ai/oauth2/token') {
      const step = plan[tokenCalls++]
      if (!step) throw new Error('too many token calls')
      return step()
    }
    throw new Error(`unexpected fetch: ${href}`)
  }
  try {
    const adapter = createGrokOAuthAdapter({ authOrigin: 'https://auth.x.ai', credentialStore: store })
    await adapter.login({
      notify: () => {},
      prompt: async () => { throw new Error('prompt should not be called') },
      signal: new AbortController().signal,
    })
    assert.strictEqual(tokenCalls, 8, 'six transient errors split by pending must not trip the 5-failure cap')
    assert.strictEqual(entries.get('grok-oauth')?.access, 'after-reset')
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('grok selfcheck: pollForToken fails cleanly after 5 consecutive transient network errors', async () => {
  const realFetch = globalThis.fetch
  const { store } = makeLoginStore()
  let tokenCalls = 0
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href === 'https://auth.x.ai/oauth2/device/code') return grokLoginDeviceResponse()
    if (href === 'https://auth.x.ai/oauth2/token') {
      tokenCalls++
      throw new TypeError('fetch failed')
    }
    throw new Error(`unexpected fetch: ${href}`)
  }
  try {
    const adapter = createGrokOAuthAdapter({ authOrigin: 'https://auth.x.ai', credentialStore: store })
    await assert.rejects(
      () => adapter.login({
        notify: () => {},
        prompt: async () => { throw new Error('prompt should not be called') },
        signal: new AbortController().signal,
      }),
      /Token poll failed/,
      'five consecutive network errors must surface Token poll failed',
    )
    assert.strictEqual(tokenCalls, 5, 'must stop on the fifth consecutive transient failure')
  } finally {
    globalThis.fetch = realFetch
  }
})

await test('grok selfcheck: pollForToken fails immediately on non-retryable HTTP 401', async () => {
  const realFetch = globalThis.fetch
  const { store } = makeLoginStore()
  let tokenCalls = 0
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href === 'https://auth.x.ai/oauth2/device/code') return grokLoginDeviceResponse()
    if (href === 'https://auth.x.ai/oauth2/token') {
      tokenCalls++
      return new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401, headers: { 'Content-Type': 'application/json' } })
    }
    throw new Error(`unexpected fetch: ${href}`)
  }
  try {
    const adapter = createGrokOAuthAdapter({ authOrigin: 'https://auth.x.ai', credentialStore: store })
    await assert.rejects(
      () => adapter.login({
        notify: () => {},
        prompt: async () => { throw new Error('prompt should not be called') },
        signal: new AbortController().signal,
      }),
      /Token poll failed: 401/,
      '401 must fail with Token poll failed: 401',
    )
    assert.strictEqual(tokenCalls, 1, '401 must not be retried')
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

function normalizeHeaders(headers) {
  const out = {}
  if (!headers) return out
  if (typeof headers.entries === 'function') {
    for (const [k, v] of headers.entries()) out[k.toLowerCase()] = v
    return out
  }
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v
  return out
}

function startMockServer(port, handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(port, () => resolve(server))
  })
}
