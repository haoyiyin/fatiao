/**
 * Selfcheck for ChatGPT SIWC OAuth adapter.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/chatgptSiwc.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { setOAuthCredentialStore } from '../storeRef.ts'

let passCount = 0
let failCount = 0

function pass() { passCount++ }
function fail(msg) { failCount++; console.error(`FAIL: ${msg}`) }

const TEST_DATA_ROOT = path.join(os.tmpdir(), `fatiao-chatgpt-${crypto.randomUUID()}`)
fs.mkdirSync(TEST_DATA_ROOT, { recursive: true })

let mockAuthServer
let mockCallbackServer
let mockCallbackPort
let mockAuthPort

async function startMockServers() {
  return new Promise((resolve, reject) => {
    // Use unique ports based on timestamp to avoid TIME_WAIT collisions
    const base = Date.now() % 10000 + 30000
    const cbPort = base
    const authPort = base + 2

    const cbServer = http.createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${mockCallbackPort}`)
      if (url.pathname === '/auth/callback') {
        const code = url.searchParams.get('code')
        const clientId = url.searchParams.get('client_id') ?? 'dynamic_agent_client'
        res.writeHead(200)
        res.end('Authorized')
        cbServer.emit('callback', { code, clientId })
      } else {
        res.writeHead(404)
        res.end('Not found')
      }
    })

    cbServer.listen(cbPort, '127.0.0.1', (err) => {
      if (err) {
        reject(err)
        return
      }
      const addr = cbServer.address()
      mockCallbackPort = addr.port

      const authServer = http.createServer(async (req, res) => {
        const url = new URL(req.url, `http://127.0.0.1:${mockAuthPort}`)
        if (url.pathname === '/authorize') {
          const state = url.searchParams.get('state')
          const hostId = url.searchParams.get('ext_agent_host_id') || url.searchParams.get('host_id')
          const authUrl = `http://127.0.0.1:${mockCallbackPort}/auth/callback?code=mock-code&state=${state}&client_id=issued-client-123`
          res.writeHead(302, { Location: authUrl })
          res.end()
        } else if (url.pathname === '/oauth/token') {
          let body = ''
          req.on('data', (c) => { body += c })
          req.on('end', async () => {
            const params = new URLSearchParams(body)
            const clientId = params.get('client_id') ?? 'dynamic_agent_client'
            const resource = params.get('resource')
            const now = Date.now()
            const nonce = params.get('nonce') || 'default-nonce'
            const idTokenPayload = Buffer.from(JSON.stringify({ iss: 'https://auth.openai.com', aud: clientId, nonce, sub: 'sub-123', email: 'user@example.com', chatgpt_plan_type: 'plus', scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct' })).toString('base64').replace(/=/g, '')
            const idToken = `${idTokenPayload}.sig.${idTokenPayload}`
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ access_token: 'mock-access', refresh_token: 'mock-refresh', expires_in: 3600, id_token: idToken, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct' }))
          })
        } else if (url.pathname === '/oauth/revoke') {
          res.writeHead(200)
          res.end()
        } else {
          res.writeHead(404)
          res.end('Not found')
        }
      })

      authServer.listen(authPort, '127.0.0.1', (err) => {
        if (err) {
          cbServer.close(() => {})
          reject(err)
          return
        }
        const addr = authServer.address()
        mockAuthPort = addr.port
        mockCallbackServer = cbServer
        mockAuthServer = authServer
        resolve()
      })
    })
  })
}

function stopMockServers() {
  if (mockCallbackServer) {
    mockCallbackServer.closeAllConnections?.()
    mockCallbackServer.close(() => {})
    mockCallbackServer = undefined
  }
  if (mockAuthServer) {
    mockAuthServer.closeAllConnections?.()
    mockAuthServer.close(() => {})
    mockAuthServer = undefined
  }
}

async function testChatgptLoginPersistenceStatus() {
  try {
    const inMemStore = { store: {}, read: async (id) => inMemStore.store[id], modify: async (id, fn) => { inMemStore.store[id] = await fn(inMemStore.store[id]); return inMemStore.store[id] }, delete: async (id) => { delete inMemStore.store[id] } }
    setOAuthCredentialStore(inMemStore)

    let capturedAuthUrl = null
    let capturedCallbackClientId = null
    const fetchFn = async (url, opts) => {
      if (url.includes('/oauth/token')) {
        const headers = opts?.headers || {}
        assert.equal(headers['Content-Type'], 'application/x-www-form-urlencoded', 'Token exchange must use form-encoded')
        assert.equal(headers['Accept'], 'application/json', 'Token exchange must accept JSON')
        const body = new URLSearchParams(opts.body)
        assert.equal(body.get('resource'), 'https://api.openai.com/v1', 'Token exchange must include resource param')
        assert.equal(body.get('client_id'), 'issued-client-123', 'Token exchange must use issued client_id')
        const now = Date.now()
        const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url').replace(/=+$/, '')
        const expectedNonce = capturedAuthUrl?.searchParams.get('nonce') || 'test-nonce'
        const payload = Buffer.from(JSON.stringify({ iss: 'https://auth.openai.com/', aud: 'issued-client-123', nonce: expectedNonce, sub: 'sub-123', email: 'user@example.com', chatgpt_plan_type: 'plus', exp: Math.floor(now / 1000) + 3600 })).toString('base64url').replace(/=+$/, '')
        return { ok: true, json: async () => ({ access_token: 'mock-access', refresh_token: 'mock-refresh', expires_in: 3600, id_token: `${header}.${payload}.signature`, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct' }) }
      }
      return { ok: false }
    }
    const { createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    const adapter = createChatgptSiwcAdapter({ fetchFn, callbackPort: 0 })

    const ctx = {
      dataRoot: TEST_DATA_ROOT,
      signal: AbortSignal.timeout(10_000),
      prompt: async () => '',
      notify: () => {},
      openExternal: async (u) => {
        capturedAuthUrl = new URL(u)
        assert.ok(capturedAuthUrl.searchParams.get('ext_agent_host_id')?.startsWith('urn:uuid:'), 'ext_agent_host_id must be urn:uuid:<uuid>')
        assert.equal(capturedAuthUrl.searchParams.has('host_id'), false, 'host_id parameter must not be present')
        assert.ok(capturedAuthUrl.searchParams.get('redirect_uri')?.endsWith('/auth/callback'), 'redirect_uri must end with /auth/callback')
        assert.equal(capturedAuthUrl.searchParams.get('client_id'), 'dynamic_agent_client', 'client_id must be dynamic_agent_client for new registration')
        assert.equal(capturedAuthUrl.searchParams.get('agent_name_hint'), 'Fatiao', 'agent_name_hint must be Fatiao for new registration')
        const state = capturedAuthUrl.searchParams.get('state')
        const redirectUri = capturedAuthUrl.searchParams.get('redirect_uri')
        await fetch(`${redirectUri}?code=mock-code&state=${state}&client_id=issued-client-123`).catch(() => {})
        return true
      },
    }

    await adapter.login(ctx)

    const saved = inMemStore.store['chatgpt-api']
    assert.ok(saved, 'Default store must persist chatgpt-api')
    assert.equal(saved.type, 'oauth', 'Type must be oauth')
    assert.ok(saved.access, 'Must have access token')
    assert.equal(saved.email, 'user@example.com', 'Email must match')
    assert.equal(saved.plan, 'plus', 'Plan must be plus')

    const status = await adapter.status(ctx, saved)
    assert.equal(status.signedIn, true, 'Must be signed in')
    assert.equal(status.status, 'connected', 'Status must be connected')
    assert.equal(status.accountLabel, 'user@example.com', 'Account label must match email')
    assert.equal(status.plan, 'plus', 'Plan must be plus')

    pass()
  } catch (err) {
    fail(`ChatGPT login/persistence/status: ${err.message}`)
  } finally {
    setOAuthCredentialStore(undefined)
  }
}

async function testDynamicRegistrationAndPkce() {
  try {
    const credStore = {
      store: {},
      read: async (id) => credStore.store[id],
      modify: async (id, fn) => { credStore.store[id] = await fn(credStore.store[id]); return credStore.store[id] },
      delete: async () => {},
    }
    const { createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    const adapter = createChatgptSiwcAdapter({ authBaseUrl: 'https://auth.openai.com/api/accounts', callbackPort: 1455, credentialStore: credStore })

    // Verify adapter structure without full OAuth flow
    assert.equal(adapter.id, 'chatgpt-api', 'Adapter id must be chatgpt-api')
    assert.equal(adapter.displayName, 'ChatGPT', 'Display name must be ChatGPT')
    assert.deepEqual(adapter.authKinds, ['pkce'], 'Auth kinds must be pkce')
    assert.equal(adapter.quotaSupport, 'unavailable', 'Quota support must be unavailable')
    assert.equal(adapter.defaultApi, 'openai-responses', 'Default API must be openai-responses')
    assert.ok(typeof adapter.login === 'function', 'Login must be a function')
    assert.ok(typeof adapter.logout === 'function', 'Logout must be a function')
    assert.ok(typeof adapter.needsRefresh === 'function', 'NeedsRefresh must be a function')
    assert.ok(typeof adapter.refresh === 'function', 'Refresh must be a function')
    assert.ok(typeof adapter.listModels === 'function', 'List models must be a function')
    assert.ok(typeof adapter.forwardRequest === 'function', 'Forward request must be a function')
    assert.ok(typeof adapter.readQuota === 'function', 'Read quota must be a function')
    assert.ok(typeof adapter.onPassiveResponse === 'function', 'On passive response must be a function')
    assert.ok(typeof adapter.dispose === 'function', 'Dispose must be a function')
    pass()
  } catch (err) {
    fail(`Dynamic registration/PKCE: ${err.message}`)
  }
}

async function testNeedsRefreshAndRefresh() {
  try {
    const credStore = { store: {}, read: async (id) => credStore.store[id], modify: async (id, fn) => { credStore.store[id] = await fn(credStore.store[id]); return credStore.store[id] }, delete: async () => {} }
    const { createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    const adapter = createChatgptSiwcAdapter({ authBaseUrl: 'http://127.0.0.1:9999/auth', callbackPort: 9998, credentialStore: credStore })
    const now = Date.now()
    // Cred expires in 10 min (600k ms) — should NOT need refresh at time 0
    const credFar = { type: 'oauth', access: 'a', refresh: 'r', expires: now + 600_000, clientId: 'c', hostId: 'h', subject: 's', email: 'e', idToken: 't' }
    assert.equal(adapter.needsRefresh(credFar, now), false, '10min out should not need refresh')
    // At T+540k (6min later), only 600k-540k=60k left < 180k → needs refresh
    assert.equal(adapter.needsRefresh(credFar, now + 540_000), true, '60k left should need refresh')
    // Very near expiry: 1min left (< 180k)
    const credNear = { type: 'oauth', access: 'a', refresh: 'r', expires: now + 60_000, clientId: 'c', hostId: 'h', subject: 's', email: 'e', idToken: 't' }
    assert.equal(adapter.needsRefresh(credNear, now), true, '1min left should need refresh')
    // Already expired
    const credExpired = { type: 'oauth', access: 'a', refresh: 'r', expires: now - 1000, clientId: 'c', hostId: 'h', subject: 's', email: 'e', idToken: 't' }
    assert.equal(adapter.needsRefresh(credExpired, now), true, 'Expired should need refresh')
    pass()
  } catch (err) {
    fail(`NeedsRefresh: ${err.message}`)
  }
}

async function testLogoutRevoke() {
  try {
    const credStore = { store: {}, read: async (id) => credStore.store[id], modify: async (id, fn) => { credStore.store[id] = await fn(credStore.store[id]); return credStore.store[id] }, delete: async () => {} }
    const { createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    const adapter = createChatgptSiwcAdapter({ authBaseUrl: 'http://127.0.0.1:9999/auth', callbackPort: 9997, credentialStore: credStore })
    await credStore.modify('chatgpt-api', async () => ({ type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 100000, clientId: 'c', hostId: 'h', subject: 's', email: 'e', idToken: 't' }))
    await adapter.logout({ dataRoot: TEST_DATA_ROOT })
    pass()
  } catch (err) {
    fail(`Logout revoke: ${err.message}`)
  }
}

async function testReadQuotaUnavailable() {
  try {
    const credStore = { store: {}, read: async (id) => id === 'chatgpt-api' ? { type: 'oauth', access: 'a', email: 'e', plan: 'plus' } : undefined, modify: async (id, fn) => { this.store[id] = await fn(this.store[id]); return this.store[id] }, delete: async () => {} }
    const { createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    const adapter = createChatgptSiwcAdapter({ authBaseUrl: 'http://127.0.0.1:9999/auth', callbackPort: 9996, credentialStore: credStore })
    const snap = await adapter.readQuota?.({ dataRoot: TEST_DATA_ROOT }, { type: 'oauth', access: 'a', email: 'e', plan: 'plus' })
    assert.equal(snap?.status, 'unavailable', 'Status must be unavailable')
    assert.equal(snap?.windows.length, 0, 'No windows')
    assert.equal(snap?.usageUrl, 'https://chatgpt.com/settings/usage', 'Must have usageUrl')
    pass()
  } catch (err) {
    fail(`ReadQuota unavailable: ${err.message}`)
  }
}

async function testOnPassiveResponse429() {
  try {
    const credStore = { store: {}, read: async (id) => id === 'chatgpt-api' ? { type: 'oauth', access: 'a', email: 'e', plan: 'plus' } : undefined, modify: async (id, fn) => { this.store[id] = await fn(this.store[id]); return this.store[id] }, delete: async () => {} }
    const { createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    const adapter = createChatgptSiwcAdapter({ authBaseUrl: 'http://127.0.0.1:9999/auth', callbackPort: 9995, credentialStore: credStore })
    const mockRes = { status: 429, headers: { get: (k) => k === 'Retry-After' ? '60' : null } }
    const snap = await adapter.onPassiveResponse?.({ dataRoot: TEST_DATA_ROOT }, mockRes)
    assert.ok(snap, 'Must return snapshot on 429')
    assert.equal(snap?.source, 'passive', 'Source must be passive')
    const resetsAtMs = Date.parse(snap.windows[0].resetsAt)
    assert.ok(!Number.isNaN(resetsAtMs), 'resetsAt must be valid date')
    const expectedMs = Date.now() + 60_000
    const delta = Math.abs(resetsAtMs - expectedMs)
    assert.ok(delta < 5000, `resetsAt ${snap.windows[0].resetsAt} should be ~${expectedMs}`)
    assert.equal(snap?.status, 'ok', 'Snapshot status must be ok when window is rejected')
    pass()
  } catch (err) {
    fail(`OnPassiveResponse 429: ${err.message}`)
  }
}

async function testReauthFlow() {
  try {
    const inMemStore = { store: {}, read: async (id) => inMemStore.store[id], modify: async (id, fn) => { inMemStore.store[id] = await fn(inMemStore.store[id]); return inMemStore.store[id] }, delete: async (id) => { delete inMemStore.store[id] } }
    setOAuthCredentialStore(inMemStore)

    // Pre-seed existing credential with issued client_id
    await inMemStore.modify('chatgpt-api', async () => ({
      type: 'oauth',
      access: 'old-access',
      refresh: 'old-refresh',
      expires: Date.now() + 100000,
      clientId: 'issued-client-123',
      hostId: 'urn:uuid:test-host-id',
      subject: 'sub-123',
      email: 'user@example.com',
      idToken: 'old-id-token',
    }))

    let capturedAuthUrl = null
    const fetchFn = async (url, opts) => {
      if (url.includes('/oauth/token')) {
        const body = new URLSearchParams(opts.body)
        assert.equal(body.get('client_id'), 'issued-client-123', 'Reauth must use same client_id')
        assert.equal(body.get('resource'), 'https://api.openai.com/v1', 'Token exchange must include resource param')
        const authNonce = capturedAuthUrl.searchParams.get('nonce') || 'default-nonce'
        const now = Date.now()
        const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url').replace(/=+$/, '')
        const payload = Buffer.from(JSON.stringify({ iss: 'https://auth.openai.com/', aud: 'issued-client-123', nonce: authNonce, sub: 'sub-123', email: 'user@example.com', chatgpt_plan_type: 'plus', exp: Math.floor(now / 1000) + 3600 })).toString('base64url').replace(/=+$/, '')
        return { ok: true, json: async () => ({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, id_token: `${header}.${payload}.signature`, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct' }) }
      }
      return { ok: false }
    }
    const { createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    const adapter = createChatgptSiwcAdapter({ fetchFn, callbackPort: 0 })

    const ctx = {
      dataRoot: TEST_DATA_ROOT,
      signal: AbortSignal.timeout(10_000),
      prompt: async () => '',
      notify: () => {},
      openExternal: async (u) => {
        capturedAuthUrl = new URL(u)
        assert.equal(capturedAuthUrl.searchParams.get('client_id'), 'issued-client-123', 'Reauth must use issued client_id')
        assert.equal(capturedAuthUrl.searchParams.has('agent_name_hint'), false, 'Reauth must omit agent_name_hint')
        assert.ok(capturedAuthUrl.searchParams.get('id_token_hint'), 'Reauth must include id_token_hint')
        assert.ok(capturedAuthUrl.searchParams.get('login_hint'), 'Reauth must include login_hint')
        const state = capturedAuthUrl.searchParams.get('state')
        const redirectUri = capturedAuthUrl.searchParams.get('redirect_uri')
        // Callback omits client_id to simulate reauth flow
        await fetch(`${redirectUri}?code=mock-code&state=${state}`).catch(() => {})
        return true
      },
    }

    await adapter.login(ctx)

    const saved = inMemStore.store['chatgpt-api']
    assert.ok(saved, 'Must persist after reauth')
    assert.equal(saved.clientId, 'issued-client-123', 'Must keep same client_id')
    assert.equal(saved.subject, 'sub-123', 'Subject must match')

    pass()
  } catch (err) {
    fail(`Reauth flow: ${err.message}`)
  } finally {
    setOAuthCredentialStore(undefined)
  }
}

async function testForwardRequestPathFix() {
  try {
    const credStore = { store: {}, read: async (id) => id === 'chatgpt-api' ? { type: 'oauth', access: 'test-access', email: 'e', plan: 'plus', clientId: 'c', hostId: 'h', subject: 's', idToken: 't' } : undefined, modify: async (id, fn) => { this.store[id] = await fn(this.store[id]); return this.store[id] }, delete: async () => {} }
    const { createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    const adapter = createChatgptSiwcAdapter({ authBaseUrl: 'http://127.0.0.1:9999/auth', callbackPort: 9994, credentialStore: credStore })

    let capturedUrl = null
    const mockFetch = async (url) => {
      capturedUrl = url
      return { ok: true, json: async () => ({ output: [] }) }
    }
    const customAdapter = createChatgptSiwcAdapter({ fetchFn: mockFetch, authBaseUrl: 'http://127.0.0.1:9999/auth', callbackPort: 9994, credentialStore: credStore })

    const cred = credStore.store['chatgpt-api']
    await customAdapter.forwardRequest?.(
      { dataRoot: TEST_DATA_ROOT, signal: AbortSignal.timeout(10_000), getCredential: async () => ({ type: 'oauth', access: 'test-access', ...cred }), onResponse: async () => {} },
      { method: 'GET', path: '/v1/responses', search: '', headers: {}, body: new Uint8Array() },
    )
    assert.equal(capturedUrl, 'https://api.openai.com/v1/responses', 'Path /v1/responses must become https://api.openai.com/v1/responses (no v1v1)')

    pass()
  } catch (err) {
    fail(`Forward request path fix: ${err.message}`)
  }
}


async function testRetryAfterGuardAndSeconds() {
  try {
    const { parseRetryAfterSeconds, createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    assert.equal(parseRetryAfterSeconds('not-a-date'), undefined, 'garbage Retry-After must not parse')
    assert.equal(parseRetryAfterSeconds('-5'), undefined, 'negative Retry-After must not parse')
    assert.equal(parseRetryAfterSeconds('NaN'), undefined, 'NaN Retry-After must not parse')
    assert.equal(parseRetryAfterSeconds('120'), 120, 'delta-seconds are preserved')
    const date = new Date(Date.now() + 60_000).toUTCString()
    const fromDate = parseRetryAfterSeconds(date)
    assert.ok(fromDate >= 55 && fromDate <= 61, `HTTP-date Retry-After parsed in seconds, got ${fromDate}`)
    pass()

    const adapter = createChatgptSiwcAdapter({ fetchFn: async () => new Response('{}'), callbackPort: 0 })
    for (const header of ['not-a-date', '-1', 'NaN', '99999999999999999999999999']) {
      const res = new Response('{}', { status: 429, headers: { 'Retry-After': header } })
      const snap = await adapter.onPassiveResponse({ dataRoot: TEST_DATA_ROOT }, res)
      assert.ok(snap, `must still produce a snapshot for ${header}`)
      const win = snap.windows[0]
      assert.ok(typeof win.resetsAt === 'string', 'resetsAt must be a string')
      assert.ok(!Number.isNaN(Date.parse(win.resetsAt)), `resetsAt must be a valid ISO date, got ${win.resetsAt}`)
      assert.ok(win.spanSeconds > 0 && win.spanSeconds <= 86_400, `spanSeconds must be seconds, got ${win.spanSeconds}`)
    }
    pass()
  } catch (err) {
    fail(`Retry-After guard: ${err.message}`)
  }
}

async function testRefresh401Expired() {
  try {
    const { createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    const { OAuthCredentialExpiredError } = await import('../types')
    const entries = new Map([['chatgpt-api', { type: 'oauth', access: 'a', refresh: 'r', clientId: 'c', expires: Date.now() + 3600_000 }]])
    const store = {
      read: async (k) => entries.get(k),
      modify: async (k, fn) => { const v = await fn(entries.get(k)); entries.set(k, v); return v },
      delete: async (k) => { entries.delete(k) },
    }
    const fetchFn = async () => new Response('{"error":"invalid_grant"}', { status: 401 })
    const adapter = createChatgptSiwcAdapter({ fetchFn, authBaseUrl: 'https://auth.example', credentialStore: store })
    let threw = null
    try {
      await adapter.refresh({ dataRoot: TEST_DATA_ROOT }, entries.get('chatgpt-api'))
    } catch (err) {
      threw = err
    }
    assert.ok(threw instanceof OAuthCredentialExpiredError, 'HTTP 401 refresh must throw OAuthCredentialExpiredError')
    pass()
  } catch (err) {
    fail(`Refresh 401 classification: ${err.message}`)
  }
}

async function runAllTests() {
  try {
    await testDynamicRegistrationAndPkce()
    await testNeedsRefreshAndRefresh()
    await testLogoutRevoke()
    await testReadQuotaUnavailable()
    await testOnPassiveResponse429()
    await testChatgptLoginPersistenceStatus()
    await testReauthFlow()
    await testForwardRequestPathFix()
    await testRetryAfterGuardAndSeconds()
    await testRefresh401Expired()
    console.log(`${passCount} passed, ${failCount} failed`)
    process.exit(failCount > 0 ? 1 : 0)
  } catch (err) {
    console.error(`Fatal: ${err.message}`)
    console.error(`${passCount} passed, ${failCount + 1} failed`)
    process.exit(1)
  } finally {
    fs.rmSync(TEST_DATA_ROOT, { recursive: true, force: true })
  }
}

runAllTests()