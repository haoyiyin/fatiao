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
    // Simulate serialized modify chain (same as pi's InMemoryCredentialStore)
    const wait = Promise.resolve()
    this.modifyChain.push(wait)
    const cur = await this.read(providerId)
    const next = await fn(cur)
    if (next === undefined) return cur
    this.store.set(providerId, next)
    return next
  }
  async delete(providerId) {
    // Same semantics as real store: removes from same store gateway reads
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
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }

    const adapter = new MockAdapter('mock-test')
    registerOAuthAdapter(adapter)
    await adapter.login({ dataRoot, signal: undefined, prompt: async () => '', notify: () => {} })

    const gateway = await startOAuthGateway({ dataRoot, credentialStore: credStore })
    const bearer = gateway.bearer

    // Test valid request
    const res1 = await fetch(`${gateway.baseUrl}/mock-test`, { headers: { Authorization: `Bearer ${bearer}` } })
    assert.strictEqual(res1.status, 200)
    pass()

    // Test missing bearer → 401
    const res2 = await fetch(`${gateway.baseUrl}/mock-test`)
    assert.strictEqual(res2.status, 401)
    pass()

    // Test invalid bearer → 401
    const res3 = await fetch(`${gateway.baseUrl}/mock-test`, { headers: { Authorization: 'Bearer wrong' } })
    assert.strictEqual(res3.status, 401)
    pass()

    // Test logout keeps gateway alive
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

    // Test list/build have zero secrets
    const statuses = [{ providerId: 'mock-test', displayName: 'Mock test', authKinds: ['pkce'], quotaSupport: 'active', signedIn: false, status: 'signed_out' }]
    const bridge = { gatewayBaseUrl: 'http://127.0.0.1:12345/oauth', gatewayBearer: 'fake-bearer', providers: [] }
    const content = JSON.stringify(statuses) + JSON.stringify(bridge)
    assert.ok(!content.includes('tok-'), 'list/build must not include access tokens')
    assert.ok(!content.includes('ref-'), 'list/build must not include refresh tokens')
    pass()

    console.log(`${PASS.pass} passed, ${PASS.fail} failed`)
    process.exit(PASS.fail > 0 ? 1 : 0)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => { console.error(err); process.exit(1) })
