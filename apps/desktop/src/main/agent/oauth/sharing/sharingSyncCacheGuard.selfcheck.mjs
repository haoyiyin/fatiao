/**
 * Selfcheck: SharingManager must never push an empty capability list while
 * server sharing status is uncached, must not wipe cached server status on
 * transient token-refresh failures, and must reconcile after lazy hydration.
 *
 * Why this gate exists: a transient token/status error used to clear
 * `cached`/`lastSyncedModelsSig`, then `rebuildMappings()` wiped mappings and
 * `sync()` POSTed `{ enabled: true, models: [] }`, pausing every server-side
 * capability indefinitely.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/sharing/sharingSyncCacheGuard.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SharingManager, DesktopSyncError } from './sharingManager.ts'
import { OAuthCredentialExpiredError } from '../types.ts'
import { DEFAULT_DESKTOP_RUNTIME_POLICY } from '../runtimePolicy.ts'

let checks = 0
const ok = (value, message) => { assert.ok(value, message); checks++ }
const eq = (actual, expected, message) => { assert.strictEqual(actual, expected, message); checks++ }
const deep = (actual, expected, message) => { assert.deepStrictEqual(actual, expected, message); checks++ }

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'content-type': 'application/json' },
})

const PROVIDERS = [
  { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' },
  { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' },
]
const MODELS = {
  'deepseek-oauth': [{ id: 'deepseek-v4', name: 'DeepSeek V4', api: 'anthropic-messages' }],
  'chatgpt-api': [{ id: 'gpt-a', api: 'openai-responses' }],
}
const CATALOG = [
  { id: 'deepseek-v4', displayName: 'DeepSeek V4' },
  { id: 'gpt-a', displayName: 'GPT A' },
]

function makeFixture(cfg = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-cache-guard-'))
  let settings = {
    enabled: cfg.enabled ?? true,
    deviceId: cfg.deviceId ?? 'cache-guard-device',
    configVersion: cfg.configVersion ?? 0,
    pausedProviders: { ...(cfg.pausedProviders ?? {}) },
    excludedModels: { ...(cfg.excludedModels ?? {}) },
    providerAutoPause: { ...(cfg.providerAutoPause ?? {}) },
    providerLimits: { ...(cfg.providerLimits ?? {}) },
  }
  const setSettings = (partial) => {
    const current = settings
    const next = { ...current, ...partial }
    next.pausedProviders = Object.prototype.hasOwnProperty.call(partial, 'pausedProviders')
      ? { ...partial.pausedProviders }
      : { ...(current.pausedProviders ?? {}) }
    next.providerAutoPause = Object.prototype.hasOwnProperty.call(partial, 'providerAutoPause')
      ? { ...partial.providerAutoPause }
      : { ...(current.providerAutoPause ?? {}) }
    next.excludedModels = Object.prototype.hasOwnProperty.call(partial, 'excludedModels')
      ? { ...partial.excludedModels }
      : { ...(current.excludedModels ?? {}) }
    settings = next
    return settings
  }

  let getAccessTokenImpl = cfg.getAccessToken ?? (async () => ({
    accessToken: 'cache-guard-access',
    origin: 'https://fatiaoai.example',
  }))
  let statusImpl = cfg.statusImpl ?? (() => json({ sharableModels: CATALOG }))
  const calls = []
  const syncBodies = []
  let statusCalls = 0
  let openedWsCount = 0

  class FakeWs {
    constructor() {
      openedWsCount += 1
      this.readyState = 1
    }
    send() {}
    close() { this.readyState = 3 }
  }

  const creds = new Map()
  const mgr = new SharingManager({
    dataRoot: tmp,
    clientVersion: cfg.clientVersion ?? '9.9.9',
    clientPlatform: 'test-linux-x64',
    credentialStore: {
      read: async (id) => creds.get(id),
      modify: async (id, fn) => {
        const next = await fn(creds.get(id))
        if (next) creds.set(id, next)
        return next
      },
      delete: async (id) => { creds.delete(id) },
    },
    origin: 'https://fatiaoai.example',
    WebSocketCtor: FakeWs,
    getAccessToken: () => getAccessTokenImpl(),
    listProviders: async () => PROVIDERS,
    listAdapterModels: async (id) => MODELS[id] ?? [],
    getCredential: async () => ({ access: 'provider-token' }),
    callAdapter: async () => json({}),
    fetchFn: async (url, init) => {
      const u = String(url)
      if (u.includes('/v2/provider/desktop/status')) {
        statusCalls += 1
        calls.push('status')
        return await statusImpl()
      }
      if (u.includes('/v2/provider/desktop/sync')) {
        const body = JSON.parse(init?.body ?? '{}')
        syncBodies.push(body)
        calls.push('sync')
        return json({ nodePublicId: 'fpn_test', secret: 'fatiao_node_test', nodeId: 'node-test' })
      }
      if (u.includes('/api/bsc/payouts')) return json({ payouts: [] })
      if (u.includes('/v2/provider/gift-cards')) return json({ giftCards: [] })
      return json({})
    },
    getSettings: () => settings,
    setSettings,
    nowFn: () => cfg.now ?? Date.parse('2026-06-01T12:00:00.000Z'),
    backoffMs: [100000, 100000],
  })

  const wsFrames = []
  if (cfg.openWs) {
    mgr.ws = {
      readyState: 1,
      send: (raw) => wsFrames.push(JSON.parse(raw)),
      close() { this.readyState = 3 },
    }
    mgr.wsOpened = true
  }

  return {
    mgr,
    tmp,
    wsFrames,
    calls,
    syncBodies,
    setAccessToken(fn) { getAccessTokenImpl = fn },
    setStatus(fn) { statusImpl = fn },
    get statusCalls() { return statusCalls },
    get openedWsCount() { return openedWsCount },
    getSettings: () => settings,
    setNow() {},
  }
}

async function withFixture(cfg, fn) {
  const fx = makeFixture(cfg)
  try {
    return await fn(fx)
  } finally {
    await fx.mgr.dispose().catch(() => {})
    rmSync(fx.tmp, { recursive: true, force: true })
  }
}

// 1) Transient token-refresh failure preserves cache/signature; true sign-out clears them.
for (const scenario of [
  {
    name: 'transient getAccessToken failure preserves cache and signed-in state',
    breakFn: () => new Error('FatiaoAI refresh failed: 502'),
    expectSignedIn: true,
    expectCleared: false,
  },
  {
    name: 'OAuthCredentialExpiredError clears cache and signed-in state',
    breakFn: () => new OAuthCredentialExpiredError('expired'),
    expectSignedIn: false,
    expectCleared: true,
  },
  {
    name: 'empty accessToken clears cache and signed-in state',
    breakFn: null,
    expectSignedIn: false,
    expectCleared: true,
  },
]) {
  await withFixture({}, async (fx) => {
    const initial = await fx.mgr.getStatus({ refresh: true })
    ok(initial.fatiaoSignedIn, `${scenario.name}: initially signed in`)
    ok(fx.mgr.cached !== null, `${scenario.name}: cache populated before failure`)
    ok(fx.mgr.lastSyncedModelsSig !== null, `${scenario.name}: sync signature stored before failure`)
    const cachedBefore = fx.mgr.cached
    const sigBefore = fx.mgr.lastSyncedModelsSig
    const syncCountBefore = fx.syncBodies.length

    if (scenario.breakFn) {
      const err = scenario.breakFn()
      fx.setAccessToken(async () => { throw err })
    } else {
      fx.setAccessToken(async () => ({ accessToken: '', origin: 'https://fatiaoai.example' }))
    }

    const after = await fx.mgr.getStatus()
    eq(after.fatiaoSignedIn, scenario.expectSignedIn, `${scenario.name}: signed-in flag`)
    eq(fx.syncBodies.length, syncCountBefore, `${scenario.name}: no new sync request`)
    if (scenario.expectCleared) {
      eq(fx.mgr.cached, null, `${scenario.name}: cache cleared`)
      eq(fx.mgr.lastSyncedModelsSig, null, `${scenario.name}: signature cleared`)
    } else {
      eq(fx.mgr.cached, cachedBefore, `${scenario.name}: cache object preserved`)
      eq(fx.mgr.lastSyncedModelsSig, sigBefore, `${scenario.name}: signature preserved`)
    }
  })
}

// 2) platform.welcome runtime_policy hydrates status before syncing real models.
await withFixture({}, async (fx) => {
  await fx.mgr.handlePlatformMessage(JSON.stringify({
    type: 'platform.welcome',
    heartbeat_interval_ms: 60000,
    runtime_policy: JSON.parse(JSON.stringify(DEFAULT_DESKTOP_RUNTIME_POLICY)),
  }))
  ok(fx.statusCalls >= 1, 'welcome runtime policy fetched server status')
  ok(fx.syncBodies.length >= 1, 'welcome runtime policy synced capabilities')
  const statusIdx = fx.calls.indexOf('status')
  const syncIdx = fx.calls.indexOf('sync')
  ok(statusIdx !== -1 && syncIdx !== -1 && statusIdx < syncIdx, 'status fetch precedes sync')
  const synced = fx.syncBodies.filter((b) => b.enabled === true).at(-1)
  ok(synced, 'sync body present')
  ok(synced.models.length > 0, 'welcome sync sends non-empty models')
  ok(synced.models.some((m) => m.modelId === 'deepseek-v4'), 'welcome sync includes mapped model')
  ok(!fx.syncBodies.some((b) => b.enabled === true && b.models.length === 0), 'never sends empty enabled sync')
})

// 3) Status failure with empty mappings must not POST empty sync; existing mappings survive rebuild.
await withFixture({}, async (fx) => {
  fx.setStatus(() => json({ error: { code: 'E_DOWN', message: 'backend unavailable' } }, 502))
  await fx.mgr.reapplyRuntimePolicyEffects()
  eq(fx.syncBodies.filter((b) => b.enabled === true).length, 0, 'failed status with empty mappings posts no sync')
  ok(/status unavailable|capability sync/i.test(fx.mgr.lastError ?? ''), 'guard error recorded in lastError')

  await assert.rejects(
    () => fx.mgr.sync({ enabled: true }),
    (err) => err instanceof DesktopSyncError &&
      err.code === 'E_SHARING_STATUS_UNAVAILABLE' &&
      err.message.includes('skipping empty capability sync'),
  )
  checks += 1
  eq(fx.syncBodies.filter((b) => b.enabled === true).length, 0, 'direct sync guard also refuses empty sync')
})

await withFixture({}, async (fx) => {
  await fx.mgr.getStatus({ refresh: true })
  ok(fx.mgr.mappings.length > 0, 'mappings populated before cache loss')
  const before = fx.mgr.mappings.map((m) => ({ ...m }))
  fx.mgr.cached = null
  fx.setStatus(() => json({ error: { code: 'E_DOWN', message: 'backend unavailable' } }, 502))
  await fx.mgr.rebuildMappings()
  deep(fx.mgr.mappings, before, 'rebuildMappings preserves existing mappings while uncached')
})

// 4) Non-refresh getStatus lazy hydration auto-reconciles online/prior-synced sharers.
await withFixture({ openWs: true }, async (fx) => {
  const snapshot = await fx.mgr.getStatus()
  ok(snapshot.fatiaoSignedIn, 'online sharer signed in after hydration')
  ok(fx.statusCalls >= 1, 'online sharer hydrated status')
  const synced = fx.syncBodies.filter((b) => b.enabled === true).at(-1)
  ok(synced, 'online sharer auto-reconciled through sync')
  ok(synced.models.length > 0, 'online sharer sync sends non-empty models')
  ok(fx.wsFrames.some((f) => f.type === 'provider.heartbeat'), 'online sharer sends heartbeat after reconcile')
  eq(fx.openedWsCount, 0, 'online sharer does not reconnect')
})

await withFixture({}, async (fx) => {
  fx.mgr.lastSyncedModelsSig = '[]'
  const snapshot = await fx.mgr.getStatus()
  ok(snapshot.fatiaoSignedIn, 'previously-synced sharer signed in after hydration')
  const statusIdx = fx.calls.indexOf('status')
  const syncIdx = fx.calls.indexOf('sync')
  ok(statusIdx !== -1 && syncIdx !== -1 && statusIdx < syncIdx, 'previously-synced hydration fetches status before sync')
  const synced = fx.syncBodies.filter((b) => b.enabled === true).at(-1)
  ok(synced && synced.models.length > 0, 'previously-synced sharer reconciles with non-empty models')
  eq(fx.openedWsCount, 0, 'non-refresh hydration does not auto-connect offline')
})

// 5) applyRemoteDesiredConfig and onQuotaSnapshot hydrate uncached status before sync.
await withFixture({ configVersion: 0 }, async (fx) => {
  await fx.mgr.applyRemoteDesiredConfig(1, { enabled: true, pausedProviders: {}, excludedModels: {} })
  ok(fx.statusCalls >= 1, 'applyRemoteDesiredConfig hydrated status when uncached')
  const statusIdx = fx.calls.indexOf('status')
  const syncIdx = fx.calls.indexOf('sync')
  ok(statusIdx !== -1 && syncIdx !== -1 && statusIdx < syncIdx, 'remote config status fetch precedes sync')
  const synced = fx.syncBodies.filter((b) => b.enabled === true).at(-1)
  ok(synced && synced.models.length > 0, 'remote config sync sends non-empty models')
  ok(!fx.syncBodies.some((b) => b.enabled === true && b.models.length === 0), 'remote config never sends empty enabled sync')
})

await withFixture({
  providerAutoPause: {
    'deepseek-oauth': {
      reason: 'quota_exhausted',
      pausedAt: '2026-06-01T11:00:00.000Z',
      autoResumeEligible: true,
      autoResumeAt: '2026-06-01T13:00:00.000Z',
    },
  },
  pausedProviders: { 'deepseek-oauth': false },
}, async (fx) => {
  await fx.mgr.handleQuotaSnapshotUpdated({
    providerId: 'deepseek-oauth',
    status: 'ok',
    windows: [{ id: 'w', name: 'Budget', used: 10, limit: 100 }],
    source: 'active',
  })
  ok(fx.statusCalls >= 1, 'quota snapshot recovery hydrated status when uncached')
  const statusIdx = fx.calls.indexOf('status')
  const syncIdx = fx.calls.indexOf('sync')
  ok(statusIdx !== -1 && syncIdx !== -1 && statusIdx < syncIdx, 'quota recovery status fetch precedes sync')
  const synced = fx.syncBodies.filter((b) => b.enabled === true).at(-1)
  ok(synced && synced.models.length > 0, 'quota recovery sync sends non-empty models')
  ok(!fx.syncBodies.some((b) => b.enabled === true && b.models.length === 0), 'quota recovery never sends empty enabled sync')
})

console.log(`PASS sharingSyncCacheGuard selfcheck (${checks} assertions)`)
