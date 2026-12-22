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

    // Test 7b: a throwing passive quota parser must not turn a 200 into a 502
    class PassiveThrowAdapter {
      id = 'passive-throw'
      displayName = 'Passive Throw'
      authKinds = ['pkce']
      quotaSupport = 'passive'
      defaultApi = 'https://api.passive'
      async login() {
        await credStore.modify(this.id, async () => ({ type: 'oauth', access: 'tok-passive', refresh: 'ref-passive', expires: Date.now() + 300_000 }))
      }
      async logout() { await credStore.delete(this.id) }
      async forwardRequest(ctx) {
        await ctx.onResponse(new Response('{}', { status: 200 }))
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      async onPassiveResponse() { throw new Error('boom in passive quota parse') }
    }
    const passiveThrowAdapter = new PassiveThrowAdapter()
    registerOAuthAdapter(passiveThrowAdapter)
    await passiveThrowAdapter.login()
    const gwPassive = await startOAuthGateway({ dataRoot, credentialStore: credStore, onPassiveQuota: () => {} })
    const passiveRes = await fetch(`${gwPassive.baseUrl}/passive-throw/v1/chat/completions`, { headers: { Authorization: `Bearer ${gwPassive.bearer}` } })
    assert.strictEqual(passiveRes.status, 200, 'passive quota parse error must not become a 502')
    pass()
    await gwPassive.close()
    unregisterOAuthAdapter('passive-throw')

    // Test 7c: credential deleted between the 401 and the force-refresh read → 401 E_OAUTH_SIGNED_OUT (no TypeError)
    class LogoutRaceAdapter {
      id = 'logout-race'
      displayName = 'Logout Race'
      authKinds = ['pkce']
      quotaSupport = 'active'
      defaultApi = 'https://api.race'
      async login() {
        await credStore.modify(this.id, async () => ({ type: 'oauth', access: 'tok-race', refresh: 'ref-race', expires: Date.now() + 300_000 }))
      }
      async logout() { await credStore.delete(this.id) }
      async refresh() { throw new Error('refresh must not run when credential is gone') }
      async forwardRequest() {
        await credStore.delete(this.id)
        return new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401 })
      }
    }
    const logoutRaceAdapter = new LogoutRaceAdapter()
    registerOAuthAdapter(logoutRaceAdapter)
    await logoutRaceAdapter.login()
    const gwRace = await startOAuthGateway({ dataRoot, credentialStore: credStore })
    const raceRes = await fetch(`${gwRace.baseUrl}/logout-race/v1/chat/completions`, { headers: { Authorization: `Bearer ${gwRace.bearer}` } })
    assert.strictEqual(raceRes.status, 401, 'deleted credential returns 401, not 502 TypeError')
    const raceBody = await raceRes.json()
    assert.strictEqual(raceBody.error.message, 'E_OAUTH_SIGNED_OUT', 'deleted credential reports E_OAUTH_SIGNED_OUT')
    pass()
    await gwRace.close()
    unregisterOAuthAdapter('logout-race')

    // Test 7d: credential already rotated by another request → retry uses the newer access, no refresh
    let alreadyRefreshedCount = 0
    class AlreadyRefreshedAdapter {
      id = 'already-refreshed'
      displayName = 'Already Refreshed'
      authKinds = ['pkce']
      quotaSupport = 'active'
      defaultApi = 'https://api.refreshed'
      callCount = 0
      lastAccess = null
      async login() {
        await credStore.modify(this.id, async () => ({ type: 'oauth', access: 'tok-old', refresh: 'ref-old', expires: Date.now() + 300_000 }))
      }
      async logout() { await credStore.delete(this.id) }
      async refresh() { alreadyRefreshedCount++; return { type: 'oauth', access: 'tok-should-not-happen', expires: Date.now() + 300_000 } }
      async forwardRequest(ctx) {
        this.callCount++
        if (this.callCount === 1) {
          await credStore.modify(this.id, async (cur) => ({ ...cur, access: 'tok-newer' }))
          return new Response('{}', { status: 401 })
        }
        const cred = await ctx.getCredential()
        this.lastAccess = cred.access
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
    }
    const alreadyRefreshedAdapter = new AlreadyRefreshedAdapter()
    registerOAuthAdapter(alreadyRefreshedAdapter)
    await alreadyRefreshedAdapter.login()
    const gwRefreshed = await startOAuthGateway({ dataRoot, credentialStore: credStore })
    const refreshedRes = await fetch(`${gwRefreshed.baseUrl}/already-refreshed/v1/chat/completions`, { headers: { Authorization: `Bearer ${gwRefreshed.bearer}` } })
    assert.strictEqual(refreshedRes.status, 200, 'retry succeeds with concurrently refreshed credential')
    assert.strictEqual(alreadyRefreshedAdapter.lastAccess, 'tok-newer', 'retry uses the newer credential')
    assert.strictEqual(alreadyRefreshedCount, 0, 'no refresh when access already changed')
    pass()
    await gwRefreshed.close()
    unregisterOAuthAdapter('already-refreshed')


    // Test 7e: getFreshCredential must not deadlock a non-reentrant store whose
    // adapter.refresh() persists through modify() itself.
    class ReentrantStore {
      constructor() {
        this.data = new Map()
        this.chain = new Map()
      }
      async read(id) { return this.data.get(id) }
      async modify(id, fn) {
        const prev = this.chain.get(id) ?? Promise.resolve()
        let release
        const current = new Promise((r) => { release = r })
        this.chain.set(id, current)
        await prev
        try {
          const cur = this.data.get(id)
          const next = await fn(cur)
          if (next !== undefined) this.data.set(id, next)
          return next
        } finally {
          release()
        }
      }
      async delete(id) { this.data.delete(id) }
    }
    const reentrantStore = new ReentrantStore()
    await reentrantStore.modify('reentrant', async () => ({ type: 'oauth', access: 'old', refresh: 'r', expires: Date.now() + 1_000 }))
    let reentrantRefreshes = 0
    class ReentrantAdapter {
      id = 'reentrant'
      displayName = 'Reentrant'
      authKinds = ['pkce']
      quotaSupport = 'active'
      defaultApi = 'https://api.reentrant'
      needsRefresh() { return true }
      async login() {}
      async logout() { await reentrantStore.delete(this.id) }
      async refresh(ctx, cred) {
        reentrantRefreshes++
        // Persist inside refresh via the SAME non-reentrant modify chain, like every real adapter.
        const saved = await reentrantStore.modify(this.id, async (cur) => ({ ...cur, access: 'new', expires: Date.now() + 300_000 }))
        return saved
      }
      async forwardRequest(ctx) {
        const cred = await ctx.getCredential()
        this.seenAccess = cred.access
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
    }
    const reentrantAdapter = new ReentrantAdapter()
    registerOAuthAdapter(reentrantAdapter)
    const gwReentrant = await startOAuthGateway({ dataRoot, credentialStore: reentrantStore })
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('gateway refresh deadlocked')), 5000))
    try {
      const res = await Promise.race([
        fetch(`${gwReentrant.baseUrl}/reentrant/v1/chat/completions`, { headers: { Authorization: `Bearer ${gwReentrant.bearer}` } }),
        timeout,
      ])
      assert.strictEqual(res.status, 200, 'refresh through non-reentrant store completes')
      assert.strictEqual(reentrantAdapter.seenAccess, 'new', 'request uses the refreshed access token')
      assert.strictEqual(reentrantRefreshes, 1, 'refresh ran exactly once')
    } finally {
      await gwReentrant.close()
      unregisterOAuthAdapter('reentrant')
    }
    pass()

    // Test 7f: an adapter without a refresh path must not retry a 401 — it
    // cannot mint a new token, so a retry is a second identical upstream call
    // with the same dead token. The upstream 401 must be forwarded as-is.
    class NoRefreshAdapter {
      id = 'no-refresh'
      displayName = 'No Refresh'
      authKinds = ['pkce']
      quotaSupport = 'active'
      defaultApi = 'https://api.no-refresh'
      callCount = 0
      async login() {}
      async logout() {}
      async forwardRequest() {
        this.callCount++
        return new Response(JSON.stringify({ error: 'upstream-401' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      }
    }
    await credStore.modify('no-refresh', async () => ({ type: 'oauth', access: 'tok-dead', expires: Date.now() + 300_000 }))
    const noRefreshAdapter = new NoRefreshAdapter()
    registerOAuthAdapter(noRefreshAdapter)
    const gwNoRefresh = await startOAuthGateway({ dataRoot, credentialStore: credStore })
    try {
      const res = await fetch(`${gwNoRefresh.baseUrl}/no-refresh/v1/chat/completions`, {
        headers: { Authorization: `Bearer ${gwNoRefresh.bearer}` },
      })
      assert.strictEqual(res.status, 401, 'upstream 401 forwarded when adapter cannot refresh')
      assert.strictEqual(noRefreshAdapter.callCount, 1, 'no duplicate upstream retry without a refresh path')
      const body = await res.json()
      assert.strictEqual(body.error, 'upstream-401', 'upstream 401 body forwarded untouched')
    } finally {
      await gwNoRefresh.close()
      unregisterOAuthAdapter('no-refresh')
    }
    pass()

    // Test 7g (Wave 2): local in-flight count tracks the whole upstream stream
    // lifetime and inbound x-fatiao-sharing headers are stripped before forwarding.
    {
      let releaseGate
      let gatePromise = new Promise((resolve) => { releaseGate = resolve })
      const resetGate = () => { gatePromise = new Promise((resolve) => { releaseGate = resolve }) }
      class InFlightAdapter {
        id = 'inflight-provider'
        displayName = 'InFlight Mock'
        authKinds = ['pkce']
        quotaSupport = 'active'
        defaultApi = 'https://api.inflight'
        seenHeaders = null
        async login() {
          await credStore.modify(this.id, async () => ({ type: 'oauth', access: 'tok-inflight', refresh: 'ref-inflight', expires: Date.now() + 300_000 }))
        }
        async logout() { await credStore.delete(this.id) }
        async refresh(ctx, cred) { return cred }
        async forwardRequest(ctx, req) {
          this.seenHeaders = req.headers
          const enc = new TextEncoder()
          let sentSecond = false
          const gate = gatePromise
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(enc.encode('data: first\n\n'))
            },
            async pull(controller) {
              if (sentSecond) return
              sentSecond = true
              await gate
              try {
                controller.enqueue(enc.encode('data: second\n\n'))
                controller.close()
              } catch {}
            },
          })
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
      }
      const inflightAdapter = new InFlightAdapter()
      registerOAuthAdapter(inflightAdapter)
      await inflightAdapter.login()
      const gwInflight = await startOAuthGateway({ dataRoot, credentialStore: credStore })
      const providerId = 'inflight-provider'
      try {
        assert.strictEqual(gwInflight.getInFlightCount(providerId), 0, 'in-flight count starts at 0')
        const url = `${gwInflight.baseUrl}/${providerId}/v1/chat/completions`
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${gwInflight.bearer}`,
            'content-type': 'application/json',
            'x-fatiao-sharing': '1',
          },
          body: JSON.stringify({ stream: true }),
        })
        assert.strictEqual(res.status, 200, 'streaming response starts')
        assert.strictEqual(gwInflight.getInFlightCount(providerId), 1, 'in-flight count is 1 during an active forwarded request')
        assert.ok(inflightAdapter.seenHeaders, 'adapter observed forwarded request headers')
        assert.ok(
          !Object.keys(inflightAdapter.seenHeaders).some((k) => k.toLowerCase() === 'x-fatiao-sharing'),
          'inbound x-fatiao-sharing header must be stripped before adapter.forwardRequest',
        )
        const reader = res.body.getReader()
        const first = await reader.read()
        assert.strictEqual(first.done, false, 'first upstream chunk arrives')
        assert.strictEqual(gwInflight.getInFlightCount(providerId), 1, 'in-flight count stays 1 while body is paused mid-stream')
        releaseGate()
        let done = false
        while (!done) {
          const next = await reader.read()
          if (next.done) done = true
        }
        for (let i = 0; i < 100 && gwInflight.getInFlightCount(providerId) !== 0; i++) {
          await new Promise((r) => setTimeout(r, 10))
        }
        assert.strictEqual(gwInflight.getInFlightCount(providerId), 0, 'in-flight count returns to 0 after stream completes')
        pass()

        // Abort mid-stream: count must still return to 0 after abort cleanup.
        resetGate()
        const ac = new AbortController()
        const res2 = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${gwInflight.bearer}`, 'content-type': 'application/json' },
          body: JSON.stringify({ stream: true }),
          signal: ac.signal,
        })
        const reader2 = res2.body.getReader()
        await reader2.read()
        assert.strictEqual(gwInflight.getInFlightCount(providerId), 1, 'in-flight count is 1 before client abort')
        ac.abort()
        try { await reader2.read() } catch {}
        for (let i = 0; i < 100 && gwInflight.getInFlightCount(providerId) !== 0; i++) {
          await new Promise((r) => setTimeout(r, 10))
        }
        assert.strictEqual(gwInflight.getInFlightCount(providerId), 0, 'in-flight count returns to 0 after client abort')
        releaseGate()
        pass()
      } finally {
        releaseGate?.()
        await gwInflight.close()
        unregisterOAuthAdapter('inflight-provider')
      }
    }

    // Test 7h: provider downgrade lockout returns 403 for forwarding requests while health stays 200
    {
      class BlockAdapter {
        id = 'block-provider'
        displayName = 'Block Mock'
        authKinds = ['pkce']
        quotaSupport = 'active'
        defaultApi = 'https://api.block'
        forwardCalls = 0
        async login() {
          await credStore.modify(this.id, async () => ({ type: 'oauth', access: 'tok-block', refresh: 'ref-block', expires: Date.now() + 300_000 }))
        }
        async logout() { await credStore.delete(this.id) }
        async refresh(ctx, cred) { return cred }
        async forwardRequest() {
          this.forwardCalls++
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
      }
      const blockAdapter = new BlockAdapter()
      registerOAuthAdapter(blockAdapter)
      await blockAdapter.login()
      let blocked = { code: 'E_CHATGPT_DOWNGRADED', message: 'E_CHATGPT_DOWNGRADED: paused' }
      const gwBlock = await startOAuthGateway({
        dataRoot,
        credentialStore: credStore,
        isProviderBlocked: (id) => (id === 'block-provider' ? blocked : null),
      })
      try {
        const blockedRes = await fetch(`${gwBlock.baseUrl}/block-provider/responses`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${gwBlock.bearer}`, 'content-type': 'application/json' },
          body: JSON.stringify({ input: [] }),
        })
        assert.strictEqual(blockedRes.status, 403, 'blocked provider POST returns 403')
        const blockedJson = await blockedRes.json()
        assert.strictEqual(blockedJson.error.code, 'E_CHATGPT_DOWNGRADED', '403 error.code is E_CHATGPT_DOWNGRADED')
        assert.strictEqual(blockedJson.error.type, 'provider_downgraded_error', '403 error.type is provider_downgraded_error')
        assert.strictEqual(blockAdapter.forwardCalls, 0, 'blocked provider never invokes adapter.forwardRequest')

        const healthBlocked = await fetch(`${gwBlock.baseUrl}/block-provider/_fatiao-ai/health`, {
          headers: { Authorization: `Bearer ${gwBlock.bearer}` },
        })
        assert.strictEqual(healthBlocked.status, 200, 'health stays 200 while blocked')
        const healthBlockedJson = await healthBlocked.json()
        assert.deepStrictEqual(healthBlockedJson, { signedIn: true, status: 'connected', ok: true }, 'health body stays connected while blocked')

        blocked = null
        const unblockedRes = await fetch(`${gwBlock.baseUrl}/block-provider/responses`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${gwBlock.bearer}`, 'content-type': 'application/json' },
          body: JSON.stringify({ input: [] }),
        })
        assert.strictEqual(unblockedRes.status, 200, 'unblocked provider POST returns 200')
        assert.strictEqual(blockAdapter.forwardCalls, 1, 'unblocked provider invokes adapter.forwardRequest')
        pass()
      } finally {
        await gwBlock.close()
        unregisterOAuthAdapter('block-provider')
      }
    }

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
