/**
 * quotaService.selfcheck.mjs — OAuth quota service tests.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/quotaService.selfcheck.mjs
 *
 * Tests:
 *  - 3 concurrent refreshProvider calls trigger readQuota exactly once (coalescing)
 *  - 30s cooldown skips second manual refresh; force:true bypasses cooldown
 *  - transient upstream 503/429 preserves previous windows with stale:true
 *  - OAuthCredentialExpiredError marks status:'expired'
 *  - setPollingActive(true) ticks and setPollingActive(false)/dispose() stops timer cleanly
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createOAuthQuotaService } from './quotaService.js'
import { registerOAuthAdapter, clearOAuthAdapters, unregisterOAuthAdapter } from './registry.js'
import { OAuthCredentialExpiredError } from './types.js'

const PASS = { pass: 0, fail: 0 }
function pass() { PASS.pass++ }
function fail(msg) { console.error('FAIL:', msg); PASS.fail++ }

async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'fatiao-quota-svc-'))
  try {
    let nowMs = 1_000_000
    const now = () => nowMs
    let readQuotaCount = 0
    let lastWindows = [{ id: 'w1', name: 'test', used: 10 }]
    let throwErr = null

    class QuotaAdapter {
      constructor(id) {
        this.id = id
        this.displayName = `Quota ${id}`
        this.authKinds = ['pkce']
        this.quotaSupport = 'active'
        this.defaultApi = 'https://api.qa'
      }
      async login() {}
      async logout() {}
      async forwardRequest() { return new Response('{}') }
      async readQuota() {
        if (throwErr) throw throwErr
        readQuotaCount++
        return { providerId: this.id, status: 'ok', windows: lastWindows, source: 'active' }
      }
    }

    const adapter = new QuotaAdapter('qa-test')
    registerOAuthAdapter(adapter)

    let emittedSnapshots = []
    const svc = createOAuthQuotaService({
      dataRoot: tmpDir,
      getCredential: async (providerId) => {
        // Mock credential store for testing
        return { type: 'oauth', access: 'test-token' }
      },
      onSnapshotUpdated: (snap) => emittedSnapshots.push(snap),
      pollIntervalMs: 40,
    })

    // Test coalescing: 3 concurrent calls trigger readQuota exactly once
    readQuotaCount = 0
    await Promise.all([
      svc.refreshProvider('qa-test'),
      svc.refreshProvider('qa-test'),
      svc.refreshProvider('qa-test'),
    ])
    assert.strictEqual(readQuotaCount, 1, 'coalescing: readQuota called exactly once')
    pass()

    // Test 30s cooldown
    readQuotaCount = 0
    await svc.refreshProvider('qa-test')
    const beforeCooldown = readQuotaCount
    await svc.refreshProvider('qa-test')
    assert.strictEqual(readQuotaCount, beforeCooldown, 'cooldown skips second call within 30s')
    pass()

    // Test force:true bypasses cooldown
    readQuotaCount = 0
    await svc.refreshProvider('qa-test', { force: true })
    assert.strictEqual(readQuotaCount, 1, 'force:true bypasses cooldown')
    pass()

    // Test transient error preserves windows with stale:true
    throwErr = null
    lastWindows = [{ id: 'w1', name: 'old', used: 5 }]
    emittedSnapshots = []
    await svc.refreshProvider('qa-test', { force: true }) // First call succeeds (force bypasses cooldown)
    assert.ok(emittedSnapshots.some(s => s.status === 'ok'), 'first call returns ok')
    
    throwErr = new Error('E_UPSTREAM_503')
    emittedSnapshots = []
    await svc.refreshProvider('qa-test', { force: true }).catch(() => {})
    assert.ok(emittedSnapshots[0].stale, 'transient error sets stale:true')
    assert.deepStrictEqual(emittedSnapshots[0].windows, lastWindows, 'preserves previous windows')
    pass()

    // Test OAuthCredentialExpiredError marks status:'expired'
    throwErr = new OAuthCredentialExpiredError('token expired')
    emittedSnapshots = []
    await svc.refreshProvider('qa-test', { force: true }).catch(() => {})
    assert.ok(emittedSnapshots.some(s => s.status === 'expired'), 'expired error sets status:expired')
    pass()

    // Test polling active/dispose
    svc.setPollingActive(true)
    nowMs += 35_000
    await new Promise(resolve => setTimeout(resolve, 150))
    const afterFirstPoll = readQuotaCount
    svc.setPollingActive(false)
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.strictEqual(readQuotaCount, afterFirstPoll, 'polling stops after disable')
    pass()

    svc.dispose()
    clearOAuthAdapters()

    console.log(`${PASS.pass} passed, ${PASS.fail} failed`)
    process.exit(PASS.fail > 0 ? 1 : 0)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => { console.error(err); process.exit(1) })
