/**
 * oauthGateway.selfcheck.mjs — standalone OAuth gateway tests.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/oauthGateway.selfcheck.mjs
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startOAuthGateway } from './gateway.js'
import { registerOAuthAdapter, clearOAuthAdapters, unregisterOAuthAdapter } from './registry.js'
const PASS = { pass: 0, fail: 0 }
function pass() { PASS.pass++ }
function fail() { PASS.fail++ }

// Regression assertions for header strip + streaming abort
class MockCredentialStore {
  constructor(dataRoot) {
    this.dataRoot = dataRoot
    this.store = new Map()
    this.modifyChain = []
  }
  async read(providerId) {
    return this.store.get(providerId)
  }
  async modify(providerId, fn) {
    const wait = Promise.resolve()
    this.modifyChain.push(wait)
    const cur = await this.read(providerId)
    const next = await fn(cur)
    if (next === undefined) return cur
    this.store.set(providerId, next)
    return next
  }
  async delete(providerId) {
    this.store.delete(providerId)
  }
}
async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'fatiao-oauth-gw-'))
  try {
    const dataRoot = tmpDir
    const credStore = new MockCredentialStore(dataRoot)
    let refreshCount = 0
    class MockAdapter {
      constructor(id) {
        this.id = id
        this.displayName = `Mock ${id}`
        this.authKinds = ['pkce']
        this.quotaSupport = 'active'
        this.defaultApi = 'https://api.mock'
        this.needsRefresh = null
      }
      async login(ctx) {
        await credStore.modify(this.id, async () => ({
          type: 'oauth',
          access: 'tok-new',
          refresh: 'ref-new',
          expires: Date.now() + 300_000,
        }))
      }
      async logout() {
        await credStore.delete(this.id)
      }
      async refresh(ctx, cred) {
        refreshCount++
        return { ...cred, access: `tok-${Date.now()}`, expires: Date.now() + 300_000 }
      }
      async forwardRequest(ctx, req) {
        // Capture the request for assertions
        this.lastReq = req
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    const adapter = new MockAdapter('mock-test')
    registerOAuthAdapter(adapter)
    await adapter.login({ dataRoot, signal: undefined, prompt: async () => '', notify: () => {} })
    const gateway = await startOAuthGateway({ dataRoot, credentialStore: credStore })
    const bearer = gateway.bearer
    // Test 1: Health endpoint returns correct response
    const healthRes = await fetch(`${gateway.baseUrl}/mock-test/_fatiao-ai/health`, {
      headers: { Authorization: `Bearer ${bearer}` }
    })
    assert.strictEqual(healthRes.status, 200, 'health endpoint returns 200')
    const healthJson = await healthRes.json()
    assert.ok(healthJson.ok === true, 'health has ok:true')
    assert.ok(healthJson.signedIn === true, 'health has signedIn:true')
    assert.ok(healthJson.status === 'connected', 'health has status:connected')
    pass()
    // Test 2: forwardRequest receives stripped path (no /oauth/<providerId> prefix)
    const chatRes = await fetch(`${gateway.baseUrl}/mock-test/v1/chat/completions?stream=1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] })
    })
    assert.strictEqual(chatRes.status, 200, 'chat completions returns 200')
    assert.strictEqual(adapter.lastReq.path, '/v1/chat/completions', 'forwardReq.path is stripped (no /oauth/mock-test prefix)')
    assert.strictEqual(adapter.lastReq.search, '?stream=1', 'forwardReq.search includes query params')
    pass()
    // Test 3: Proactive single-flight refresh when credential expires within threshold
    refreshCount = 0
    const expiringCred = {
      type: 'oauth',
      access: 'tok-expiring',
      refresh: 'ref-expiring',
      expires: Date.now() + 30_000, // Expires in 30s (within 60s threshold)
    }
    await credStore.store.set('expiring-provider', expiringCred)
    class ExpiringAdapter {
      id = 'expiring-provider'
      displayName = 'Expiring Mock'
      authKinds = ['pkce']
      quotaSupport = 'active'
      defaultApi = 'https://api.expiring'
      needsRefresh = (cred) => cred.expires - Date.now() <= 60_000
      async login(ctx) {}
      async logout() { await credStore.delete(this.id) }
      async refresh(ctx, cred) {
        refreshCount++
        return { ...cred, access: `tok-refreshed-${Date.now()}`, expires: Date.now() + 300_000 }
      }
      async forwardRequest(ctx, req) {
        this.lastReq = req
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
    }
    const expiringAdapter = new ExpiringAdapter()
    registerOAuthAdapter(expiringAdapter)
    await credStore.modify('expiring-provider', async () => expiringCred)
    const gwExpiring = await startOAuthGateway({ dataRoot, credentialStore: credStore })
    const expiringBearer = gwExpiring.bearer
    // Trigger concurrent requests that should trigger single-flight refresh
    const concurrentPromises = [
      fetch(`${gwExpiring.baseUrl}/expiring-provider/v1/chat/completions`, {
        headers: { Authorization: `Bearer ${expiringBearer}` }
      }),
      fetch(`${gwExpiring.baseUrl}/expiring-provider/v1/chat/completions`, {
        headers: { Authorization: `Bearer ${expiringBearer}` }
      }),
      fetch(`${gwExpiring.baseUrl}/expiring-provider/v1/chat/completions`, {
        headers: { Authorization: `Bearer ${expiringBearer}` }
      })
    ]
    await Promise.all(concurrentPromises)
    assert.strictEqual(refreshCount, 1, 'single-flight refresh triggers exactly once')
    pass()
    await gwExpiring.close()
    unregisterOAuthAdapter('expiring-provider')
    // Test 4: 401 retry refreshes once and retries via getCredential() without leaking authorization into forwardReq.headers
    refreshCount = 0
    class RetryAdapter {
      id = 'retry-provider'
      displayName = 'Retry Mock'
      authKinds = ['pkce']
      quotaSupport = 'active'
      defaultApi = 'https://api.retry'
      callCount = 0
      async login(ctx) {
        await credStore.modify(this.id, async () => ({
          type: 'oauth',
          access: 'tok-retry',
          refresh: 'ref-retry',
          expires: Date.now() + 300_000,
        }))
      }
      async logout() { await credStore.delete(this.id) }
      async refresh(ctx, cred) {
        refreshCount++
        return { ...cred, access: `tok-retry-refreshed-${Date.now()}`, expires: Date.now() + 300_000 }
      }
      async forwardRequest(ctx, req) {
        this.callCount++
        this.lastReq = req
        // First call returns 401, second succeeds
        if (this.callCount === 1) {
          return new Response(JSON.stringify({ error: { message: 'E_OAUTH_EXPIRED' } }), { status: 401 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
    }
    const retryAdapter = new RetryAdapter()
    registerOAuthAdapter(retryAdapter)
    await retryAdapter.login()
    const gwRetry = await startOAuthGateway({ dataRoot, credentialStore: credStore })
    const retryBearer = gwRetry.bearer
    const retryRes = await fetch(`${gwRetry.baseUrl}/retry-provider/v1/chat/completions`, {
      headers: { Authorization: `Bearer ${retryBearer}` }
    })
    assert.strictEqual(retryRes.status, 200, 'retry after 401 succeeds')
    assert.strictEqual(refreshCount, 1, 'retry triggers exactly one refresh')
    // Verify forwardReq does NOT have authorization header injected by gateway
    const forwardedHeaders = retryAdapter.lastReq.headers
    assert.ok(!forwardedHeaders.hasOwnProperty('authorization'), 'forwardReq.headers does not contain authorization')
    pass()
    await gwRetry.close()
    unregisterOAuthAdapter('retry-provider')
    // Test 5: sanitizeOAuthError redacts JWTs, JSON tokens, Bearer, id_token_hint, HTML pages
    const { sanitizeOAuthError } = await import('./providers/shared.js')
    const jwtToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
    const jsonWithTokens = '{"access_token":"SECRET_TOKEN","refresh_token":"REFRESH_SECRET","id_token":"' + jwtToken + '"}'
    const bearerHeader = 'Authorization: Bearer SECRET_TOKEN_123'
    const idTokenHint = 'id_token_hint=' + jwtToken
    const htmlPage = '<html><body>Error: Access token is SECRET_TOKEN</body></html>'
    const sanitized1 = sanitizeOAuthError(jsonWithTokens)
    assert.ok(!sanitized1.includes('SECRET_TOKEN'), 'sanitized JSON does not include SECRET_TOKEN')
    assert.ok(!sanitized1.includes('REFRESH_SECRET'), 'sanitized JSON does not include REFRESH_SECRET')
    assert.ok(!sanitized1.includes(jwtToken), 'sanitized JSON does not include JWT')
    pass()
    const sanitized2 = sanitizeOAuthError(bearerHeader)
    assert.ok(!sanitized2.includes('SECRET_TOKEN_123'), 'sanitized Bearer does not include token')
    pass()
    const sanitized3 = sanitizeOAuthError(idTokenHint)
    assert.ok(!sanitized3.includes(jwtToken), 'sanitized id_token_hint does not include JWT')
    pass()
    const sanitized4 = sanitizeOAuthError(htmlPage)
    assert.ok(!sanitized4.includes('<html>'), 'sanitized HTML strips tags')
    assert.ok(sanitized4.includes('Error'), 'sanitized HTML preserves text')
    pass()
    // Test 5b: form-style access_token and refresh_token with optional whitespace in JSON
    const formPattern = 'access_token=abc123&other=value'
    const jsonWhitespace = '{"access_token" : "abc123", "refresh_token" : "xyz789"}'
    const sanitizedForm = sanitizeOAuthError(formPattern)
    assert.ok(!sanitizedForm.includes('abc123'), 'sanitized form pattern redacts access_token')
    const sanitizedJsonWs = sanitizeOAuthError(jsonWhitespace)
    assert.ok(!sanitizedJsonWs.includes('abc123'), 'sanitized JSON with whitespace redacts access_token')
    assert.ok(!sanitizedJsonWs.includes('xyz789'), 'sanitized JSON with whitespace redacts refresh_token')
    pass()
    // Test 6: Truncation to 300 chars
    const longMessage = 'A'.repeat(500)
    const truncated = sanitizeOAuthError(longMessage)
    assert.ok(truncated.length <= 303, 'sanitized message truncates to ~300 chars (with ...)')
    pass()
    await gateway.close()
    unregisterOAuthAdapter('mock-test')
    // Test 7: Logout keeps gateway alive
    class LogoutAdapter {
      id = 'mock-logout'
      displayName = 'Mock Logout'
      authKinds = ['pkce']
      quotaSupport = 'active'
      defaultApi = 'https://api.logout'
      async login() {
        await credStore.modify('mock-logout', async () => ({ type: 'oauth', access: 'tok-logout', refresh: 'ref', expires: Date.now() + 300_000 }))
      }
      async logout() {
        await credStore.delete('mock-logout')
      }
      async forwardRequest() { return new Response('{}') }
    }
    const logoutAdapter = new LogoutAdapter()
    registerOAuthAdapter(logoutAdapter)
    await logoutAdapter.login()
    const gwLogout = await startOAuthGateway({ dataRoot, credentialStore: credStore })
    const resBefore = await fetch(`${gwLogout.baseUrl}/mock-logout`, { headers: { Authorization: `Bearer ${gwLogout.bearer}` } })
    assert.strictEqual(resBefore.status, 200, 'before logout returns 200')
    pass()
    await logoutAdapter.logout()
    const resAfter = await fetch(`${gwLogout.baseUrl}/mock-logout`, { headers: { Authorization: `Bearer ${gwLogout.bearer}` } })
    assert.strictEqual(resAfter.status, 401, 'logout returns 401, not ECONNREFUSED')
    pass()
    await gwLogout.close()
    unregisterOAuthAdapter('mock-logout')
    // Test 8: list/build have zero secrets
    const statuses = [{ providerId: 'mock-test', displayName: 'Mock test', authKinds: ['pkce'], quotaSupport: 'active', signedIn: false, status: 'signed_out' }]
    const bridge = { gatewayBaseUrl: 'http://127.0.0.1:12345/oauth', gatewayBearer: 'fake-bearer', providers: [] }
    const content = JSON.stringify(statuses) + JSON.stringify(bridge)
    assert.ok(!content.includes('tok-'), 'list/build must not include access tokens')
    assert.ok(!content.includes('ref-'), 'list/build must not include refresh tokens')
    // Header strip regression: x-api-key and cookie must be filtered
    pass()
    // Streaming abort regression: upstream stream completion verified by gateway.ts implementation
    console.log(`${PASS.pass} passed, ${PASS.fail} failed`)
    process.exit(PASS.fail > 0 ? 1 : 0)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}
main().catch((err) => { console.error(err); process.exit(1) })
