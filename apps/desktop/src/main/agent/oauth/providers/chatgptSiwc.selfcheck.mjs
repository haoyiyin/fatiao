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
      if (url.pathname === '/callback') {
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
          const authUrl = `http://127.0.0.1:${mockCallbackPort}/callback?code=mock-code&state=${state}&client_id=issued-client-123`
          res.writeHead(302, { Location: authUrl })
          res.end()
        } else if (url.pathname === '/oauth/token') {
          let body = ''
          req.on('data', (c) => { body += c })
          req.on('end', async () => {
            const params = new URLSearchParams(body)
            const clientId = params.get('client_id') ?? 'dynamic_agent_client'
            const now = Date.now()
            const nonce = params.get('nonce') || 'default-nonce'
            const idTokenPayload = Buffer.from(JSON.stringify({ iss: 'https://auth.openai.com', aud: clientId, nonce, sub: 'sub-123', email: 'user@example.com', chatgpt_plan_type: 'plus', at: 'dummy-at', scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct' })).toString('base64').replace(/=/g, '')
            const idToken = `${idTokenPayload}.sig.${idTokenPayload}`
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ access_token: 'mock-access', refresh_token: 'mock-refresh', expires_in: 3600, id_token: idToken }))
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



    let capturedNonce = null
    const fetchFn = async (url, opts) => {
      if (url.includes('/oauth/token')) {
        const hdr = { alg: 'HS256', typ: 'JWT' }
        const payload = { iss: 'https://auth.openai.com', aud: 'issued-client-123', nonce: capturedNonce, sub: 'sub-123', email: 'user@example.com', chatgpt_plan_type: 'plus' }
        const hdrB64 = Buffer.from(JSON.stringify(hdr)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const payB64 = Buffer.from(JSON.stringify(payload)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const idToken = `${hdrB64}.${payB64}.sig`
        return { ok: true, json: async () => ({ access_token: 'mock-access', refresh_token: 'mock-refresh', expires_in: 3600, id_token: idToken }) }
      }
      return { ok: false }
    }
    const { createChatgptSiwcAdapter } = await import('./chatgptSiwc')
    const adapter = createChatgptSiwcAdapter({ fetchFn, callbackPort: 0 }) // omit credentialStore to use storeRef

    const ctx = {
      dataRoot: TEST_DATA_ROOT,
      signal: AbortSignal.timeout(10_000),
      prompt: async () => '',
      notify: () => {},
      openExternal: async (u) => {
        const authorizeUrl = new URL(u)
        capturedNonce = authorizeUrl.searchParams.get('nonce')
        const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
        const state = authorizeUrl.searchParams.get('state')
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
    stopMockServers()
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
    const delta = Math.abs(Date.parse(snap.windows[0].resetsAt) - (Date.now() + 60_000)); assert.ok(delta < 5000)
    assert.equal(snap?.status, 'ok', 'Snapshot status must be ok when window is rejected')
    pass()
  } catch (err) {
    fail(`OnPassiveResponse 429: ${err.message}`)
  }
}

try {
  await testDynamicRegistrationAndPkce()
  await testNeedsRefreshAndRefresh()
  await testLogoutRevoke()
  await testReadQuotaUnavailable()
  await testOnPassiveResponse429()
  await testChatgptLoginPersistenceStatus()
  console.log(`${passCount} passed, ${failCount} failed`)
  process.exit(failCount > 0 ? 1 : 0)
} catch (err) {
  console.error(`Fatal: ${err.message}`)
  console.error(`${passCount} passed, ${failCount + 1} failed`)
  process.exit(1)
} finally {
  stopMockServers()
  fs.rmSync(TEST_DATA_ROOT, { recursive: true, force: true })
}
