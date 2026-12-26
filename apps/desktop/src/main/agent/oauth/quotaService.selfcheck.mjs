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


    // Test: empty passive snapshot must not clobber active windows
    throwErr = null
    emittedSnapshots = []
    await svc.refreshProvider('qa-test', { force: true })
    const beforePassive = svc.snapshots.get('qa-test')
    assert.ok(beforePassive.windows.length > 0, 'active snapshot has windows before passive')
    await svc.recordPassiveSnapshot({ providerId: 'qa-test', status: 'ok', windows: [], source: 'passive' })
    const afterPassive = svc.snapshots.get('qa-test')
    assert.deepStrictEqual(afterPassive.windows, beforePassive.windows, 'empty passive snapshot must not clobber active windows')
    assert.strictEqual(afterPassive.source, beforePassive.source, 'active snapshot source preserved')
    pass()

    // Test: empty passive snapshot DOES record when there is nothing to protect
    await svc.recordPassiveSnapshot({ providerId: 'qa-empty', status: 'ok', windows: [], source: 'passive', readAt: 'first' })
    await svc.recordPassiveSnapshot({ providerId: 'qa-empty', status: 'ok', windows: [], source: 'passive', readAt: 'new' })
    assert.strictEqual(svc.snapshots.get('qa-empty').readAt, 'new', 'empty passive snapshot still records when nothing to protect')
    pass()

    // Test: passive snapshots preserve active account metadata when headers omit it
    {
      const metaAdapter = {
        id: 'qa-passive-meta',
        displayName: 'QA Passive Meta',
        authKinds: ['pkce'],
        quotaSupport: 'active',
        usageUrl: 'https://example.test/usage',
        defaultApi: 'https://api.qa',
        async login() {},
        async logout() {},
        async forwardRequest() { return new Response('{}') },
        async readQuota() {
          return {
            providerId: 'qa-passive-meta',
            status: 'ok',
            plan: 'pro',
            accountLabel: 'alice@example.test',
            usageUrl: 'https://example.test/usage',
            windows: [{ id: 'active', name: 'Active', used: 1 }],
            source: 'active',
          }
        },
      }
      registerOAuthAdapter(metaAdapter)
      const metaEmitted = []
      const svcMeta = createOAuthQuotaService({
        dataRoot: tmpDir,
        getCredential: async () => ({ type: 'oauth', access: 'tok' }),
        onSnapshotUpdated: (snap) => metaEmitted.push(snap),
      })
      await svcMeta.refreshProvider('qa-passive-meta', { force: true })
      const activeMeta = svcMeta.snapshots.get('qa-passive-meta')
      assert.strictEqual(activeMeta.plan, 'pro', 'active snapshot starts with plan')
      assert.strictEqual(activeMeta.accountLabel, 'alice@example.test', 'active snapshot starts with accountLabel')
      assert.strictEqual(activeMeta.usageUrl, 'https://example.test/usage', 'active snapshot starts with usageUrl')

      const passiveWindows = [{ id: 'passive', name: 'Passive', used: 9 }]
      await svcMeta.recordPassiveSnapshot({
        providerId: 'qa-passive-meta',
        status: 'ok',
        windows: passiveWindows,
        source: 'passive',
      })
      const mergedMeta = svcMeta.snapshots.get('qa-passive-meta')
      assert.strictEqual(mergedMeta.plan, 'pro', 'passive snapshot preserves plan')
      assert.strictEqual(mergedMeta.accountLabel, 'alice@example.test', 'passive snapshot preserves accountLabel')
      assert.strictEqual(mergedMeta.usageUrl, 'https://example.test/usage', 'passive snapshot preserves usageUrl')
      assert.deepStrictEqual(mergedMeta.windows, passiveWindows, 'passive snapshot updates windows')
      assert.strictEqual(mergedMeta.source, 'passive', 'passive snapshot updates source')
      assert.deepStrictEqual(metaEmitted.at(-1), mergedMeta, 'passive snapshot emits merged metadata')

      await svcMeta.recordPassiveSnapshot({
        providerId: 'qa-passive-meta',
        status: 'ok',
        plan: 'enterprise',
        accountLabel: 'bob@example.test',
        windows: passiveWindows,
        source: 'passive',
      })
      const overriddenMeta = svcMeta.snapshots.get('qa-passive-meta')
      assert.strictEqual(overriddenMeta.plan, 'enterprise', 'explicit passive plan overrides previous plan')
      assert.strictEqual(overriddenMeta.accountLabel, 'bob@example.test', 'explicit passive accountLabel overrides previous accountLabel')
      assert.strictEqual(overriddenMeta.usageUrl, 'https://example.test/usage', 'omitted passive usageUrl still preserves previous usageUrl')
      assert.deepStrictEqual(metaEmitted.at(-1), overriddenMeta, 'override emits merged metadata')
      svcMeta.dispose()
      unregisterOAuthAdapter('qa-passive-meta')
    }
    pass()

    // Test: clearProvider epoch prevents an in-flight read from writing back after logout
    let releaseRead
    class SlowAdapter {
      constructor(id) { this.id = id; this.displayName = id; this.authKinds = ['pkce']; this.quotaSupport = 'active'; this.defaultApi = 'https://api.slow' }
      async login() {}
      async logout() {}
      async forwardRequest() { return new Response('{}') }
      async readQuota() {
        await new Promise((resolve) => { releaseRead = resolve })
        return { providerId: this.id, status: 'ok', windows: [{ id: 'w', name: 'stale', used: 1 }], source: 'active' }
      }
    }
    const slow = new SlowAdapter('qa-slow')
    registerOAuthAdapter(slow)
    const emittedSlow = []
    const svcSlow = createOAuthQuotaService({
      dataRoot: tmpDir,
      getCredential: async () => ({ type: 'oauth', access: 'tok' }),
      onSnapshotUpdated: (snap) => emittedSlow.push(snap),
    })
    const pending = svcSlow.refreshProvider('qa-slow', { force: true })
    await new Promise((r) => setTimeout(r, 20))
    svcSlow.clearProvider('qa-slow')
    releaseRead()
    await pending.catch(() => {})
    assert.strictEqual(svcSlow.snapshots.has('qa-slow'), false, 'in-flight read after clearProvider must not write back')
    assert.strictEqual(emittedSlow.length, 0, 'no snapshot emitted after clearProvider')
    svcSlow.dispose()
    unregisterOAuthAdapter('qa-slow')
    pass()

    // Test: dispose() epoch stops an in-flight read from writing back even when
    // the provider's generation was still 0 (dispose clears the map, so a plain
    // generation comparison would see 0 === 0 and resurrect the snapshot).
    let releaseDisposeRead
    class DisposeSlowAdapter {
      constructor(id) { this.id = id; this.displayName = id; this.authKinds = ['pkce']; this.quotaSupport = 'active'; this.defaultApi = 'https://api.slow' }
      async login() {}
      async logout() {}
      async forwardRequest() { return new Response('{}') }
      async readQuota() {
        await new Promise((resolve) => { releaseDisposeRead = resolve })
        return { providerId: this.id, status: 'ok', windows: [{ id: 'w', name: 'stale', used: 1 }], source: 'active' }
      }
    }
    const disposeSlow = new DisposeSlowAdapter('qa-dispose-slow')
    registerOAuthAdapter(disposeSlow)
    const emittedDispose = []
    const svcDispose = createOAuthQuotaService({
      dataRoot: tmpDir,
      getCredential: async () => ({ type: 'oauth', access: 'tok' }),
      onSnapshotUpdated: (snap) => emittedDispose.push(snap),
    })
    const pendingDispose = svcDispose.refreshProvider('qa-dispose-slow', { force: true })
    await new Promise((r) => setTimeout(r, 20))
    svcDispose.dispose()
    releaseDisposeRead()
    await pendingDispose.catch(() => {})
    assert.strictEqual(svcDispose.snapshots.has('qa-dispose-slow'), false, 'in-flight read after dispose must not write back even with untouched generation')
    assert.strictEqual(emittedDispose.length, 0, 'no snapshot emitted after dispose')
    unregisterOAuthAdapter('qa-dispose-slow')
    pass()

    // Test: background polling only refreshes signed-in providers (doReadQuota
    // fabricates an `expired` snapshot when there is no credential, so polling
    // every adapter would pollute signed-out providers).
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    let pollTick = null
    globalThis.setInterval = (fn) => { pollTick = fn; return { unref() {}, __fakeTimer: true } }
    globalThis.clearInterval = () => {}
    try {
      registerOAuthAdapter(new QuotaAdapter('qa-poll-signed-in'))
      registerOAuthAdapter(new QuotaAdapter('qa-poll-signed-out'))
      const svcPoll = createOAuthQuotaService({
        dataRoot: tmpDir,
        getCredential: async (providerId) =>
          providerId === 'qa-poll-signed-in' ? { type: 'oauth', access: 'tok' } : undefined,
        onSnapshotUpdated: () => {},
      })
      svcPoll.setPollingActive(true)
      await new Promise((r) => setTimeout(r, 60))
      assert.ok(svcPoll.snapshots.has('qa-poll-signed-in'), 'signed-in provider gets a snapshot')
      assert.strictEqual(svcPoll.snapshots.has('qa-poll-signed-out'), false, 'signed-out provider is never polled into an expired snapshot')
      assert.strictEqual(typeof pollTick, 'function', 'polling timer installed')
      readQuotaCount = 0
      pollTick()
      await new Promise((r) => setTimeout(r, 60))
      assert.strictEqual(readQuotaCount, 1, 'poll tick refreshes only the signed-in provider')
      svcPoll.dispose()
      unregisterOAuthAdapter('qa-poll-signed-in')
      unregisterOAuthAdapter('qa-poll-signed-out')
    } finally {
      globalThis.setInterval = realSetInterval
      globalThis.clearInterval = realClearInterval
    }
    pass()

    // Test: error text is sanitized before it reaches the snapshot
    const secretErr = new Error('Authorization: Bearer SUPERSECRET12345 failed')
    throwErr = secretErr
    emittedSnapshots = []
    await svc.refreshProvider('qa-test', { force: true }).catch(() => {})
    const errSnap = emittedSnapshots[0]
    assert.ok(errSnap && errSnap.error, 'error snapshot emitted')
    assert.ok(!errSnap.error.includes('SUPERSECRET12345'), 'error text must not leak bearer token')
    pass()
    throwErr = null

    // Test: refreshProvider forwards background:true to adapter.readQuota
    {
      let seenCtx = null
      const bgAdapter = {
        id: 'qa-background',
        displayName: 'QA Background',
        authKinds: ['pkce'],
        quotaSupport: 'active',
        defaultApi: 'https://api.qa',
        async login() {},
        async logout() {},
        async forwardRequest() { return new Response('{}') },
        async readQuota(ctx) {
          seenCtx = ctx
          return {
            providerId: 'qa-background',
            status: 'ok',
            windows: [{ id: 'w', name: 'bg', used: 1 }],
            source: 'active',
          }
        },
      }
      registerOAuthAdapter(bgAdapter)
      const svcBg = createOAuthQuotaService({
        dataRoot: tmpDir,
        getCredential: async () => ({ type: 'oauth', access: 'tok' }),
        onSnapshotUpdated: () => {},
      })
      await svcBg.refreshProvider('qa-background', { force: true, background: true })
      assert.strictEqual(seenCtx?.background, true, 'background:true must reach adapter.readQuota ctx')
      seenCtx = null
      await svcBg.refreshProvider('qa-background', { force: true })
      assert.notStrictEqual(seenCtx?.background, true, 'manual refresh must not set background:true')
      svcBg.dispose()
      unregisterOAuthAdapter('qa-background')
    }
    pass()

    // Test: deferred background renewal error snapshot preserves healthy windows
    {
      let mode = 'healthy'
      const healthyWindows = [
        { id: 'five-hour', name: '5h', used: 20 },
        { id: 'weekly', name: 'Weekly', used: 40 },
      ]
      const deferredAdapter = {
        id: 'qa-deferred',
        displayName: 'QA Deferred',
        authKinds: ['pkce'],
        quotaSupport: 'active',
        defaultApi: 'https://api.qa',
        async login() {},
        async logout() {},
        async forwardRequest() { return new Response('{}') },
        async readQuota() {
          if (mode === 'deferred') {
            return {
              providerId: 'qa-deferred',
              status: 'error',
              stale: true,
              windows: [],
              source: 'unavailable',
              error: 'Antigravity sign-in is due for renewal.',
              actionUrl: 'https://accounts.google.com/signin',
              readAt: '2026-01-02T00:00:00.000Z',
            }
          }
          return {
            providerId: 'qa-deferred',
            status: 'ok',
            windows: healthyWindows,
            source: 'active',
            readAt: '2026-01-01T00:00:00.000Z',
          }
        },
      }
      registerOAuthAdapter(deferredAdapter)
      const deferredEmitted = []
      const svcDeferred = createOAuthQuotaService({
        dataRoot: tmpDir,
        getCredential: async () => ({ type: 'oauth', access: 'tok' }),
        onSnapshotUpdated: (snap) => deferredEmitted.push(snap),
      })
      await svcDeferred.refreshProvider('qa-deferred', { force: true })
      const healthy = svcDeferred.snapshots.get('qa-deferred')
      assert.deepStrictEqual(healthy.windows, healthyWindows, 'initial healthy windows cached')

      mode = 'deferred'
      deferredEmitted.length = 0
      await svcDeferred.refreshProvider('qa-deferred', { force: true, background: true })
      const preserved = svcDeferred.snapshots.get('qa-deferred')
      assert.strictEqual(preserved.status, 'error', 'deferred snapshot keeps error status')
      assert.strictEqual(preserved.stale, true, 'deferred snapshot stays stale')
      assert.deepStrictEqual(preserved.windows, healthyWindows, 'deferred error must preserve healthy windows')
      assert.strictEqual(preserved.error, 'Antigravity sign-in is due for renewal.', 'new deferred error text is used')
      assert.strictEqual(preserved.actionUrl, 'https://accounts.google.com/signin', 'new deferred actionUrl is used')
      assert.strictEqual(preserved.readAt, '2026-01-02T00:00:00.000Z', 'new readAt is used')
      assert.deepStrictEqual(deferredEmitted.at(-1), preserved, 'merged snapshot is emitted')
      svcDeferred.dispose()
      unregisterOAuthAdapter('qa-deferred')
    }
    pass()

    // ── Auto-refresh before readQuota ──
    // Why: an expired token used to make readQuota answer 401 and the provider
    // rendered as `expired` instead of showing live quota. The service must
    // proactively refresh, and force one refresh on a 401 without looping.
    {
      let refreshCalls = 0
      let readQuotaTokens = []
      let refreshImpl = null
      const refreshAdapter = {
        id: 'qa-refresh',
        displayName: 'QA Refresh',
        authKinds: ['pkce'],
        quotaSupport: 'active',
        defaultApi: 'https://api.qa',
        needsRefresh: (cred) => cred.expires ? cred.expires - Date.now() <= 60_000 : false,
        async login() {},
        async logout() {},
        async forwardRequest() { return new Response('{}') },
        async refresh(_ctx, cred) {
          return await refreshImpl(cred)
        },
        async readQuota(_ctx, cred) {
          readQuotaTokens.push(cred.access)
          if (refreshImpl && cred.access === 'EXPIRED_TOK') {
            throw new OAuthCredentialExpiredError('401 from quota')
          }
          return { providerId: 'qa-refresh', status: 'ok', windows: [{ id: 'w', name: 'ok', used: 1 }], source: 'active' }
        },
      }
      registerOAuthAdapter(refreshAdapter)

      let currentCred = { type: 'oauth', access: 'EXPIRED_TOK', refresh: 'r', expires: Date.now() - 10_000 }
      let refreshedEmitted = []
      const svcRefresh = createOAuthQuotaService({
        dataRoot: tmpDir,
        getCredential: async () => currentCred,
        refreshCredential: async (providerId, cred) => {
          refreshCalls++
          assert.strictEqual(providerId, 'qa-refresh', 'refreshCredential receives the providerId')
          currentCred = await refreshAdapter.refresh({}, cred)
          return currentCred
        },
        onSnapshotUpdated: (snap) => refreshedEmitted.push(snap),
      })

      // 1) Expired credential refreshes BEFORE readQuota and passes the fresh token
      refreshImpl = async () => ({ ...currentCred, access: 'FRESH_TOK', expires: Date.now() + 3600_000 })
      refreshCalls = 0
      readQuotaTokens = []
      await svcRefresh.refreshProvider('qa-refresh', { force: true })
      assert.strictEqual(refreshCalls, 1, 'expired credential triggers proactive refresh')
      assert.deepStrictEqual(readQuotaTokens, ['FRESH_TOK'], 'readQuota receives the refreshed token')
      assert.strictEqual(svcRefresh.snapshots.get('qa-refresh')?.status, 'ok', 'proactive refresh yields an ok snapshot')
      pass()

      // 2) A 401 from readQuota force-refreshes once and retries without marking expired
      currentCred = { type: 'oauth', access: 'EXPIRED_TOK', refresh: 'r', expires: Date.now() + 3600_000 } // looks fresh locally
      refreshImpl = async () => ({ ...currentCred, access: 'FRESH_TOK', expires: Date.now() + 3600_000 })
      refreshCalls = 0
      readQuotaTokens = []
      refreshedEmitted = []
      await svcRefresh.refreshProvider('qa-refresh', { force: true })
      assert.strictEqual(refreshCalls, 1, 'a 401 triggers exactly one force-refresh')
      assert.deepStrictEqual(readQuotaTokens, ['EXPIRED_TOK', 'FRESH_TOK'], 'readQuota is retried once with the refreshed token')
      const after401 = svcRefresh.snapshots.get('qa-refresh')
      assert.strictEqual(after401?.status, 'ok', '401 + successful refresh is not marked expired')
      pass()

      // 3) When the retry ALSO fails with E_OAUTH_EXPIRED the snapshot becomes expired
      currentCred = { type: 'oauth', access: 'EXPIRED_TOK', refresh: 'r', expires: Date.now() + 3600_000 }
      refreshImpl = async () => ({ ...currentCred, access: 'EXPIRED_TOK', expires: Date.now() + 3600_000 }) // refresh returns a still-rejected token
      refreshCalls = 0
      readQuotaTokens = []
      refreshedEmitted = []
      await svcRefresh.refreshProvider('qa-refresh', { force: true })
      assert.strictEqual(refreshCalls, 1, 'refresh runs once even when the retry also fails')
      assert.strictEqual(readQuotaTokens.length, 2, 'readQuota is attempted twice at most')
      assert.strictEqual(svcRefresh.snapshots.get('qa-refresh')?.status, 'expired', 'double 401 marks the snapshot expired')
      pass()

      // 4) Initial readQuota failure (no prior windows) emits + caches a sanitized error snapshot
      {
        const failAdapter = {
          id: 'qa-initial-fail',
          displayName: 'QA Initial Fail',
          authKinds: ['pkce'],
          quotaSupport: 'active',
          usageUrl: 'https://example.test/usage',
          defaultApi: 'https://api.qa',
          async login() {},
          async logout() {},
          async forwardRequest() { return new Response('{}') },
          async readQuota() {
            throw new Error('Authorization: Bearer SUPERSECRET_INITIAL failed')
          },
        }
        registerOAuthAdapter(failAdapter)
        const initialEmitted = []
        const svcInitial = createOAuthQuotaService({
          dataRoot: tmpDir,
          getCredential: async () => ({ type: 'oauth', access: 'tok' }),
          onSnapshotUpdated: (snap) => initialEmitted.push(snap),
        })
        await assert.rejects(
          () => svcInitial.refreshProvider('qa-initial-fail', { force: true }),
          /SUPERSECRET_INITIAL/,
          'caller still sees the rejection',
        )
        const cachedError = svcInitial.snapshots.get('qa-initial-fail')
        assert.ok(cachedError, 'initial failure must cache an error snapshot instead of staying undefined')
        assert.strictEqual(cachedError.status, 'error', 'cached snapshot status is error')
        assert.strictEqual(cachedError.source, 'unavailable', 'cached snapshot source is unavailable')
        assert.deepStrictEqual(cachedError.windows, [], 'cached error snapshot has no windows')
        assert.strictEqual(cachedError.usageUrl, 'https://example.test/usage', 'cached error snapshot carries usageUrl')
        assert.ok(cachedError.error && !cachedError.error.includes('SUPERSECRET_INITIAL'), 'cached error is sanitized')
        assert.strictEqual(initialEmitted.length, 1, 'initial error snapshot is emitted to the renderer')
        assert.deepStrictEqual(initialEmitted[0], cachedError, 'emitted snapshot matches the cached one')
        svcInitial.dispose()
        unregisterOAuthAdapter('qa-initial-fail')
      }
      pass()

      svcRefresh.dispose()
      unregisterOAuthAdapter('qa-refresh')
    }

    svc.dispose()
    clearOAuthAdapters()

    console.log(`${PASS.pass} passed, ${PASS.fail} failed`)
    process.exit(PASS.fail > 0 ? 1 : 0)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => { console.error(err); process.exit(1) })
