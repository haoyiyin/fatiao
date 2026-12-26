/**
 * Selfcheck for Lane 2A desktop runtime policy.
 *
 * Why this gate exists: runtime policy drives provider protocol versions,
 * model compat/fallback/aliases, sharing kill switches/cooldowns/priority and
 * the desktop version gate. A regression can silently disable sharing,
 * weaken validation, or let an older policy overwrite a newer one.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/runtimePolicy.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_DESKTOP_RUNTIME_POLICY,
  DesktopRuntimePolicyManager,
  compareSemver,
  evaluateDesktopVersionGate,
  getActiveDesktopRuntimePolicy,
  resetActiveDesktopRuntimePolicy,
  resolveCompatOverridesForModel,
  sanitizeDesktopRuntimePolicy,
  setActiveDesktopRuntimePolicy,
} from './runtimePolicy.ts'
import { matchAllSharableModels, matchSharableModels } from './sharing/modelMatcher.ts'
import { SharingManager } from './sharing/sharingManager.ts'
import {
  DEEPSEEK_DEFAULT_CLIENT_VERSION,
  getDeepSeekClientVersion,
  setDeepSeekClientVersion,
} from './providers/deepseek.ts'
import {
  KIMI_DEFAULT_CLIENT_VERSION,
  getKimiClientVersion,
  setKimiClientVersion,
} from './providers/kimi.ts'
import {
  MINIMAX_DEFAULT_CLIENT_VERSION,
  getMiniMaxClientVersion,
  setMiniMaxClientVersion,
} from './providers/minimax.ts'
import {
  GITHUB_COPILOT_DEFAULT_PROTOCOL_CONFIG,
  copilotEditorHeaders,
  getGithubCopilotProtocolConfig,
  setGithubCopilotProtocolConfig,
} from './providers/githubCopilot.ts'
import {
  DEFAULT_MIN_AGY_VERSION,
  getMinAgyVersion,
  setMinAgyVersion,
} from './providers/antigravityUsage.ts'
import {
  CHATGPT_AUTO_PROBE_INTERVAL_MS,
  CHATGPT_PROBE_COOLDOWN_MS,
  CHATGPT_PROBE_FLAGSHIP_MODELS,
  CHATGPT_PROBE_MAX_ATTEMPTS,
  DEFAULT_CHATGPT_DOWNGRADE_POLICY,
  getChatgptDowngradePolicy,
  runChatgptDowngradeProbe,
  setChatgptDowngradePolicy,
} from './providers/chatgptDowngrade.ts'
import { isFallbackModelList, markFallbackModelList } from './providers/shared.ts'

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS: ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL: ${name}`)
    console.error(err && err.stack ? err.stack : err)
  }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return false
}

const tempDirs = []
function tempDir(prefix = 'fatiao-runtime-policy-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function samplePolicy(overrides = {}) {
  const base = JSON.parse(JSON.stringify(DEFAULT_DESKTOP_RUNTIME_POLICY))
  return {
    ...base,
    ...overrides,
    clientVersions: { ...base.clientVersions, ...(overrides.clientVersions ?? {}) },
    modelRules: { ...base.modelRules, ...(overrides.modelRules ?? {}) },
    sharing: { ...base.sharing, ...(overrides.sharing ?? {}) },
    chatgptDowngrade: { ...base.chatgptDowngrade, ...(overrides.chatgptDowngrade ?? {}) },
    desktopRelease: { ...base.desktopRelease, ...(overrides.desktopRelease ?? {}) },
  }
}

// ── 1. Strict sanitizer ────────────────────────────────────────────────────
await check('sanitizeDesktopRuntimePolicy rejects non-objects and strips malicious/unknown fields', () => {
  for (const bad of [null, undefined, [], 'policy', 42, true]) {
    assert.equal(sanitizeDesktopRuntimePolicy(bad), null)
  }
  const raw = {
    schemaVersion: 1,
    policyVersion: -7,
    endpoint: 'https://evil.example/steal',
    code: 'process.exit(1)',
    script: 'rm -rf /',
    clientVersions: {
      codex: '1.2.3\nX-Injected: 1',
      deepseek: '../../etc/passwd',
      claude: 'ｆｕｌｌｗｉｄｔｈ',
      kimi: '2.0.0',
      minimax: 'https://evil.example',
      githubCopilot: '0.99.0',
    },
    modelRules: {
      compatOverrides: {
        deepseek: {
          '*': { supportsStore: false, url: 'https://evil.example', script: 'x' },
          'bad\u0000key': { supportsStore: true },
        },
        'bad/id': { '*': { supportsStore: true } },
      },
      modelAliases: {
        deepseek: {
          'evil\nkey': 'good-id',
          'upstream': 'https://evil.example/model',
        },
      },
      fallbackModels: {
        deepseek: [
          { id: 'ok-model', name: 'OK', api: 'openai-completions', reasoning: true, contextWindow: 999_999_999, maxTokens: 99_999_999 },
          { id: 'https://evil.example/x', name: 'bad', api: 'openai-completions' },
          { id: 'bad-api', name: 'bad', api: 'evil-api' },
        ],
      },
    },
    sharing: {
      providerLimits: {
        default: { defaultConcurrency: 999, maxConcurrency: 9999, defaultRpm: 9999, maxRpm: 99999 },
        'deepseek-oauth': { defaultConcurrency: 0, maxConcurrency: -5, defaultRpm: 0, maxRpm: 0 },
      },
      defaultRateLimitCooldownSec: 99999,
      maxRateLimitCooldownSec: 1,
      noResetQuotaRetrySec: -100,
      quotaExhaustedThresholdPct: 999,
      adapterPriority: { 'evil\u0000': 1, deepseek: 9999 },
      disabledProviders: ['chatgpt-api', 'chatgpt-api', 'https://evil.example'],
      disabledModels: ['deepseek-v4', 'deepseek-v4', 'bad\u0000model'],
    },
    chatgptDowngrade: {
      enabled: false,
      flagshipModels: ['gpt-5.4', 'https://evil.example', 'gpt-5.4'],
      autoProbeIntervalHours: 0,
      manualProbeCooldownMinutes: 999999,
      maxAttempts: 99,
    },
    desktopRelease: {
      recommendedVersion: '3.8.0',
      minSharingVersion: 'not a semver\u0000',
      updateNoticeZh: '更新\u0000隐藏',
      updateNoticeEn: 'Update available',
    },
  }
  const clean = sanitizeDesktopRuntimePolicy(raw)
  assert.ok(clean)
  const json = JSON.stringify(clean)
  assert.ok(!json.includes('evil.example'))
  assert.ok(!json.includes('process.exit'))
  assert.ok(!json.includes('Injected'))
  assert.ok(!json.includes('passwd'))
  assert.ok(!json.includes('fullwidth'))
  assert.equal(clean.policyVersion, 0)
  assert.equal(clean.clientVersions.codex, DEFAULT_DESKTOP_RUNTIME_POLICY.clientVersions.codex)
  assert.equal(clean.clientVersions.deepseek, DEFAULT_DESKTOP_RUNTIME_POLICY.clientVersions.deepseek)
  assert.equal(clean.clientVersions.kimi, '2.0.0')
  assert.equal(clean.clientVersions.minimax, DEFAULT_DESKTOP_RUNTIME_POLICY.clientVersions.minimax)
  assert.equal(clean.clientVersions.githubCopilot, '0.99.0')
  assert.deepEqual(clean.modelRules.compatOverrides.deepseek['*'], { supportsStore: false })
  assert.equal(clean.modelRules.compatOverrides.deepseek['bad\u0000key'], undefined)
  assert.equal(clean.modelRules.modelAliases.deepseek?.['evil\nkey'], undefined)
  assert.equal(clean.modelRules.modelAliases.deepseek?.upstream, undefined)
  assert.equal(clean.modelRules.fallbackModels.deepseek.length, 1)
  assert.equal(clean.modelRules.fallbackModels.deepseek[0].contextWindow, 10_000_000)
  assert.equal(clean.modelRules.fallbackModels.deepseek[0].maxTokens, 2_000_000)
  assert.equal(clean.sharing.providerLimits.default.maxConcurrency, 500)
  assert.equal(clean.sharing.providerLimits.default.defaultConcurrency, 500)
  assert.equal(clean.sharing.providerLimits.default.maxRpm, 2000)
  assert.equal(clean.sharing.defaultRateLimitCooldownSec, 3600)
  assert.equal(clean.sharing.maxRateLimitCooldownSec, 1)
  assert.equal(clean.sharing.noResetQuotaRetrySec, 1)
  assert.equal(clean.sharing.quotaExhaustedThresholdPct, 100)
  assert.deepEqual(clean.sharing.disabledProviders, ['chatgpt-api'])
  assert.deepEqual(clean.sharing.disabledModels, ['deepseek-v4'])
  assert.equal(clean.sharing.adapterPriority.deepseek, 100)
  assert.equal(clean.chatgptDowngrade.autoProbeIntervalHours, 1)
  assert.equal(clean.chatgptDowngrade.manualProbeCooldownMinutes, 1440)
  assert.equal(clean.chatgptDowngrade.maxAttempts, 10)
  assert.deepEqual(clean.chatgptDowngrade.flagshipModels, ['gpt-5.4'])
  assert.equal(clean.desktopRelease.recommendedVersion, '3.8.0')
  assert.equal(clean.desktopRelease.minSharingVersion, DEFAULT_DESKTOP_RUNTIME_POLICY.desktopRelease.minSharingVersion)
  assert.equal(clean.desktopRelease.updateNoticeZh, DEFAULT_DESKTOP_RUNTIME_POLICY.desktopRelease.updateNoticeZh)
  assert.equal(clean.desktopRelease.updateNoticeEn, 'Update available')
})

await check('sanitizeDesktopRuntimePolicy does not resurrect deleted providerLimits keys', () => {
  const cleaned = sanitizeDesktopRuntimePolicy({
    policyVersion: 2,
    sharing: {
      providerLimits: {
        default: { defaultConcurrency: 3, maxConcurrency: 8, defaultRpm: 20, maxRpm: 60 },
        'google-antigravity-acp': { defaultConcurrency: 4, maxConcurrency: 9, defaultRpm: 30, maxRpm: 70 },
      },
    },
  })
  assert.ok(cleaned)
  assert.equal(cleaned.sharing.providerLimits['deepseek-oauth'], undefined, 'removed providerLimits key stays deleted')
  assert.equal(cleaned.sharing.providerLimits['google-antigravity-acp'].maxConcurrency, 9)
  assert.equal(cleaned.sharing.providerLimits.default.maxConcurrency, 8)

  // Omitting sharing.providerLimits entirely still preserves the base policy.
  const inherited = sanitizeDesktopRuntimePolicy({ policyVersion: 3 }, samplePolicy())
  assert.ok(inherited)
  assert.equal(inherited.sharing.providerLimits['deepseek-oauth'].maxConcurrency, 500)
})

await check('sanitizeDesktopRuntimePolicy merges partial fields over base/defaults', () => {
  const base = samplePolicy({
    clientVersions: { codex: '9.0.0', deepseek: '1.2.3' },
    sharing: { disabledProviders: ['grok-oauth'] },
    desktopRelease: { recommendedVersion: '4.0.0' },
  })
  const partial = sanitizeDesktopRuntimePolicy(
    {
      policyVersion: 7,
      updatedAt: '2026-06-01T12:00:00.000Z',
      clientVersions: { kimi: '3.2.1' },
      sharing: { disabledModels: ['DeepSeek-V4'] },
    },
    base,
  )
  assert.ok(partial)
  assert.equal(partial.policyVersion, 7)
  assert.equal(partial.updatedAt, '2026-06-01T12:00:00.000Z')
  assert.equal(partial.clientVersions.codex, '9.0.0')
  assert.equal(partial.clientVersions.deepseek, '1.2.3')
  assert.equal(partial.clientVersions.kimi, '3.2.1')
  assert.deepEqual(partial.sharing.disabledProviders, ['grok-oauth'])
  assert.deepEqual(partial.sharing.disabledModels, ['DeepSeek-V4'])
  assert.equal(partial.desktopRelease.recommendedVersion, '4.0.0')

  const fromDefaults = sanitizeDesktopRuntimePolicy({ policyVersion: 2, clientVersions: { deepseek: '5.0.0' } })
  assert.ok(fromDefaults)
  assert.equal(fromDefaults.policyVersion, 2)
  assert.equal(fromDefaults.clientVersions.deepseek, '5.0.0')
  assert.equal(fromDefaults.clientVersions.codex, DEFAULT_DESKTOP_RUNTIME_POLICY.clientVersions.codex)
  assert.deepEqual(fromDefaults.sharing.disabledProviders, [])
})

// ── 2. Semver + version gate ───────────────────────────────────────────────
await check('compareSemver and evaluateDesktopVersionGate cover ok/update_available/blocked/serverBlocked', () => {
  assert.equal(compareSemver('1.2.3', '1.2.3'), 0)
  assert.equal(compareSemver('1.2.3', '1.2.4'), -1)
  assert.equal(compareSemver('2.0.0', '1.9.9'), 1)
  assert.equal(compareSemver('1.2.3-beta.1', '1.2.3'), -1)
  assert.equal(compareSemver('1.2', '1.2.3'), null)
  assert.equal(compareSemver('nope', '1.2.3'), null)

  const release = samplePolicy({
    desktopRelease: {
      recommendedVersion: '3.8.0',
      minSharingVersion: '3.6.0',
      updateNoticeZh: '请更新',
      updateNoticeEn: 'Please update',
    },
  }).desktopRelease

  const ok = evaluateDesktopVersionGate('3.8.0', release)
  assert.equal(ok.status, 'ok')
  assert.equal(ok.currentVersion, '3.8.0')
  assert.equal(ok.recommendedVersion, '3.8.0')
  assert.equal(ok.noticeZh, '请更新')

  const update = evaluateDesktopVersionGate('3.7.5', release)
  assert.equal(update.status, 'update_available')
  assert.equal(update.noticeEn, 'Please update')

  const blockedOld = evaluateDesktopVersionGate('3.5.9', release)
  assert.equal(blockedOld.status, 'blocked')
  assert.equal(blockedOld.minSharingVersion, '3.6.0')

  assert.equal(evaluateDesktopVersionGate('', release).status, 'blocked')
  assert.equal(evaluateDesktopVersionGate('garbage', release).status, 'blocked')

  const noMin = samplePolicy({ desktopRelease: { recommendedVersion: '3.8.0', minSharingVersion: '' } }).desktopRelease
  assert.equal(evaluateDesktopVersionGate('3.7.0', noMin).status, 'update_available')
  assert.equal(evaluateDesktopVersionGate('', noMin).status, 'ok')
  assert.equal(evaluateDesktopVersionGate('3.7.0', release, true).status, 'blocked')
  assert.equal(evaluateDesktopVersionGate('9.9.9', release, true).status, 'blocked')
})

// ── 3. Disk cache + HTTP ETag + offline fallback ───────────────────────────
await check('DesktopRuntimePolicyManager disk cache, ETag 304, offline and corrupt fallback', async () => {
  const dir = tempDir()
  const dir2 = tempDir()
  const dir3 = tempDir()
  const applied = []
  try {
    const remotePolicy = samplePolicy({
      policyVersion: 5,
      updatedAt: '2026-06-01T00:00:00.000Z',
      clientVersions: { deepseek: '9.1.0' },
      sharing: { disabledProviders: ['gpt-policy-test'] },
    })
    let fetchCount = 0
    let sawIfNoneMatch = null
    const mgr = new DesktopRuntimePolicyManager({
      dataRoot: dir,
      origin: 'https://policy.example',
      fetchFn: async (url, init) => {
        assert.equal(String(url), 'https://policy.example/v2/desktop/runtime-policy')
        fetchCount += 1
        sawIfNoneMatch = init?.headers?.['if-none-match'] ?? null
        return new Response(JSON.stringify({ policy: remotePolicy }), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: 'W/"v5"' },
        })
      },
      onPolicyApplied: (policy, meta) => applied.push({ policy, meta }),
      autoFetch: false,
    })
    await mgr.init()
    assert.equal(mgr.getPolicy().policyVersion, 0)
    assert.equal(await mgr.fetchNow(), true)
    assert.equal(fetchCount, 1)
    assert.equal(mgr.getPolicy().policyVersion, 5)
    assert.equal(mgr.getPolicy().clientVersions.deepseek, '9.1.0')
    assert.equal(mgr.getEtag(), 'W/"v5"')
    assert.equal(mgr.getSource(), 'http')
    assert.equal(getActiveDesktopRuntimePolicy().policyVersion, 5)
    assert.equal(applied.length, 1)
    assert.equal(applied[0].meta.source, 'http')
    assert.equal(applied[0].meta.previousPolicyVersion, 0)
    const cachePath = join(dir, 'agent', 'runtime-policy.json')
    const cached = JSON.parse(readFileSync(cachePath, 'utf8'))
    assert.equal(cached.policy.policyVersion, 5)
    assert.equal(cached.etag, 'W/"v5"')
    mgr.dispose()

    // Second manager loads cache, sends If-None-Match, handles 304, then offline fallback.
    let ndm = null
    const mgr2 = new DesktopRuntimePolicyManager({
      dataRoot: dir,
      origin: 'https://policy.example',
      fetchFn: async (_url, init) => {
        ndm = init?.headers?.['if-none-match'] ?? null
        return new Response(null, { status: 304 })
      },
      autoFetch: false,
    })
    await mgr2.init()
    assert.equal(mgr2.getPolicy().policyVersion, 5)
    assert.equal(mgr2.getSource(), 'cache')
    assert.equal(mgr2.getEtag(), 'W/"v5"')
    assert.equal(await mgr2.fetchNow(), false)
    assert.equal(ndm, 'W/"v5"')
    assert.equal(mgr2.getPolicy().policyVersion, 5)
    // Older HTTP version must not overwrite the newer cached policy.
    mgr2.dispose()
    const staleMgr = new DesktopRuntimePolicyManager({
      dataRoot: dir,
      origin: 'https://policy.example',
      fetchFn: async () => new Response(JSON.stringify({ policy: samplePolicy({ policyVersion: 4 }) }), { status: 200 }),
      autoFetch: false,
    })
    await staleMgr.init()
    assert.equal(await staleMgr.fetchNow(), false)
    assert.equal(staleMgr.getPolicy().policyVersion, 5)
    staleMgr.dispose()

    const offlineMgr = new DesktopRuntimePolicyManager({
      dataRoot: dir,
      origin: 'https://policy.example',
      fetchFn: async () => { throw new Error('offline') },
      autoFetch: false,
    })
    await offlineMgr.init()
    assert.equal(await offlineMgr.fetchNow(), false)
    assert.equal(offlineMgr.getPolicy().policyVersion, 5)
    offlineMgr.dispose()

    // applyRemotePolicy WS: newer applies, same version only with force.
    const wsApplied = []
    const wsMgr = new DesktopRuntimePolicyManager({
      dataRoot: dir2,
      autoFetch: false,
      onPolicyApplied: (policy, meta) => wsApplied.push({ policy, meta }),
    })
    await wsMgr.init()
    assert.equal(wsMgr.applyRemotePolicy({ policy: { policyVersion: 8, clientVersions: { kimi: '8.8.8' } } }, { source: 'ws' }), true)
    assert.equal(wsMgr.getPolicy().policyVersion, 8)
    assert.equal(wsMgr.getPolicy().clientVersions.kimi, '8.8.8')
    assert.equal(wsMgr.getSource(), 'ws')
    assert.equal(wsMgr.applyRemotePolicy(samplePolicy({ policyVersion: 8 })), false)
    assert.equal(wsMgr.applyRemotePolicy(samplePolicy({ policyVersion: 8 }), { force: true }), true)
    assert.equal(wsMgr.applyRemotePolicy('not-an-object'), false)
    assert.equal(wsMgr.applyRemotePolicy(samplePolicy({ policyVersion: 9 })), true)
    assert.equal(wsApplied.length, 3)
    wsMgr.dispose()

    // Corrupt cache falls back to defaults without throwing.
    writeFileSync(join(dir3, 'agent-placeholder'), '')
    const corruptDir = tempDir()
    // Create the cache path with corrupt JSON.
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(corruptDir, 'agent'), { recursive: true })
    writeFileSync(join(corruptDir, 'agent', 'runtime-policy.json'), '{not json')
    const corruptMgr = new DesktopRuntimePolicyManager({ dataRoot: corruptDir, autoFetch: false })
    await corruptMgr.init()
    assert.equal(corruptMgr.getPolicy().policyVersion, 0)
    assert.equal(corruptMgr.getSource(), 'default')
    corruptMgr.dispose()
  } finally {
    resetActiveDesktopRuntimePolicy()
  }
})

// ── 4. Provider version setters + downgrade policy ─────────────────────────
await check('provider version setters and ChatGPT downgrade policy update/restore safely', async () => {
  try {
    assert.equal(getDeepSeekClientVersion(), DEEPSEEK_DEFAULT_CLIENT_VERSION)
    setDeepSeekClientVersion(' 9.0.1 ')
    assert.equal(getDeepSeekClientVersion(), '9.0.1')
    assert.throws(() => setDeepSeekClientVersion('bad\nversion'))
    setDeepSeekClientVersion(DEEPSEEK_DEFAULT_CLIENT_VERSION)

    assert.equal(getKimiClientVersion(), KIMI_DEFAULT_CLIENT_VERSION)
    setKimiClientVersion('2.4.0')
    assert.equal(getKimiClientVersion(), '2.4.0')
    assert.throws(() => setKimiClientVersion(''))
    setKimiClientVersion(KIMI_DEFAULT_CLIENT_VERSION)

    assert.equal(getMiniMaxClientVersion(), MINIMAX_DEFAULT_CLIENT_VERSION)
    setMiniMaxClientVersion('3.0.1')
    assert.equal(getMiniMaxClientVersion(), '3.0.1')
    assert.throws(() => setMiniMaxClientVersion('bad version'))
    setMiniMaxClientVersion(MINIMAX_DEFAULT_CLIENT_VERSION)

    assert.deepEqual(getGithubCopilotProtocolConfig(), { ...GITHUB_COPILOT_DEFAULT_PROTOCOL_CONFIG })
    setGithubCopilotProtocolConfig({ clientVersion: '1.2.3', editorVersion: '1.108.0', pluginVersion: '1.2.3', apiVersion: '2027-01-01' })
    assert.deepEqual(getGithubCopilotProtocolConfig(), {
      clientVersion: '1.2.3',
      editorVersion: '1.108.0',
      pluginVersion: '1.2.3',
      apiVersion: '2027-01-01',
    })
    assert.throws(() => setGithubCopilotProtocolConfig({ clientVersion: 'bad\nvalue' }))
    setGithubCopilotProtocolConfig({ ...GITHUB_COPILOT_DEFAULT_PROTOCOL_CONFIG })

    assert.equal(getMinAgyVersion(), DEFAULT_MIN_AGY_VERSION)
    setMinAgyVersion('2.0.0')
    assert.equal(getMinAgyVersion(), '2.0.0')
    assert.throws(() => setMinAgyVersion('bad\tversion'))
    setMinAgyVersion(DEFAULT_MIN_AGY_VERSION)

    assert.deepEqual(getChatgptDowngradePolicy(), {
      ...DEFAULT_CHATGPT_DOWNGRADE_POLICY,
      flagshipModels: [...CHATGPT_PROBE_FLAGSHIP_MODELS],
    })
    setChatgptDowngradePolicy({
      enabled: false,
      flagshipModels: ['gpt-test-one'],
      autoProbeIntervalMs: 1234,
      manualProbeCooldownMs: 567,
      maxAttempts: 2,
    })
    assert.deepEqual(getChatgptDowngradePolicy(), {
      enabled: false,
      flagshipModels: ['gpt-test-one'],
      autoProbeIntervalMs: 1234,
      manualProbeCooldownMs: 567,
      maxAttempts: 2,
    })
    let probeAttempts = 0
    await assert.rejects(
      runChatgptDowngradeProbe({
        requestedModel: 'gpt-test-one',
        retryDelayMs: 0,
        forwardRequest: async () => {
          probeAttempts += 1
          return new Response('fail', { status: 500 })
        },
      }),
    )
    assert.equal(probeAttempts, 2, 'probe uses dynamic maxAttempts')
  } finally {
    setDeepSeekClientVersion(DEEPSEEK_DEFAULT_CLIENT_VERSION)
    setKimiClientVersion(KIMI_DEFAULT_CLIENT_VERSION)
    setMiniMaxClientVersion(MINIMAX_DEFAULT_CLIENT_VERSION)
    setGithubCopilotProtocolConfig({ ...GITHUB_COPILOT_DEFAULT_PROTOCOL_CONFIG })
    setMinAgyVersion(DEFAULT_MIN_AGY_VERSION)
    setChatgptDowngradePolicy({
      enabled: DEFAULT_CHATGPT_DOWNGRADE_POLICY.enabled,
      flagshipModels: [...DEFAULT_CHATGPT_DOWNGRADE_POLICY.flagshipModels],
      autoProbeIntervalMs: CHATGPT_AUTO_PROBE_INTERVAL_MS,
      manualProbeCooldownMs: CHATGPT_PROBE_COOLDOWN_MS,
      maxAttempts: CHATGPT_PROBE_MAX_ATTEMPTS,
    })
  }
})

await check('Copilot protocol headers normalize server-prefixed and bare versions without duplication', () => {
  try {
    assert.equal(DEFAULT_DESKTOP_RUNTIME_POLICY.clientVersions.claude, '2.1.75')
    assert.equal(DEFAULT_DESKTOP_RUNTIME_POLICY.clientVersions.githubCopilotEditor, 'vscode/1.107.0')
    assert.equal(DEFAULT_DESKTOP_RUNTIME_POLICY.clientVersions.githubCopilotPlugin, 'copilot-chat/0.35.0')
    assert.equal(DEFAULT_DESKTOP_RUNTIME_POLICY.sharing.adapterPriority['google-antigravity-acp'], 1)
    assert.equal(GITHUB_COPILOT_DEFAULT_PROTOCOL_CONFIG.editorVersion, 'vscode/1.107.0')
    assert.equal(GITHUB_COPILOT_DEFAULT_PROTOCOL_CONFIG.pluginVersion, 'copilot-chat/0.35.0')

    setGithubCopilotProtocolConfig({
      editorVersion: DEFAULT_DESKTOP_RUNTIME_POLICY.clientVersions.githubCopilotEditor,
      pluginVersion: DEFAULT_DESKTOP_RUNTIME_POLICY.clientVersions.githubCopilotPlugin,
    })
    let headers = copilotEditorHeaders()
    assert.equal(headers['Editor-Version'], 'vscode/1.107.0')
    assert.equal(headers['Editor-Plugin-Version'], 'copilot-chat/0.35.0')

    setGithubCopilotProtocolConfig({ editorVersion: 'vscode/1.108.0', pluginVersion: 'copilot-chat/0.36.0' })
    headers = copilotEditorHeaders()
    assert.equal(headers['Editor-Version'], 'vscode/1.108.0', 'prefixed editor version is not double-prefixed')
    assert.equal(headers['Editor-Plugin-Version'], 'copilot-chat/0.36.0', 'prefixed plugin version is not double-prefixed')

    setGithubCopilotProtocolConfig({ editorVersion: '1.109.0', pluginVersion: '0.37.0' })
    headers = copilotEditorHeaders()
    assert.equal(headers['Editor-Version'], 'vscode/1.109.0', 'bare editor version gets single prefix')
    assert.equal(headers['Editor-Plugin-Version'], 'copilot-chat/0.37.0', 'bare plugin version gets single prefix')
  } finally {
    setGithubCopilotProtocolConfig({ ...GITHUB_COPILOT_DEFAULT_PROTOCOL_CONFIG })
  }
})

// ── 5. Model compat overrides + aliases + fallback models ──────────────────
await check('compatOverrides wildcard/prefix/exact precedence and modelAliases matching', async () => {
  const policy = samplePolicy({
    modelRules: {
      compatOverrides: {
        deepseek: {
          '*': { supportsStore: false, supportsReasoningEffort: false },
          'gpt-*': { supportsReasoningEffort: true, maxTokensField: 'max_completion_tokens' },
          'gpt-5*': { maxTokensField: 'max_tokens' },
          'gpt-5.4': { supportsTemperature: false },
        },
      },
      modelAliases: {
        'deepseek-oauth': { 'upstream-alias': 'deepseek-v4' },
      },
      fallbackModels: {},
    },
  })
  const resolved = resolveCompatOverridesForModel(policy, 'deepseek', 'gpt-5.4')
  assert.deepEqual(resolved, {
    supportsStore: false,
    supportsReasoningEffort: true,
    maxTokensField: 'max_tokens',
    supportsTemperature: false,
  })
  assert.deepEqual(resolveCompatOverridesForModel(policy, 'deepseek', 'gpt-5.5'), {
    supportsStore: false,
    supportsReasoningEffort: true,
    maxTokensField: 'max_tokens',
  })
  assert.deepEqual(resolveCompatOverridesForModel(policy, 'deepseek', 'gpt-4o'), {
    supportsStore: false,
    supportsReasoningEffort: true,
    maxTokensField: 'max_completion_tokens',
  })
  assert.equal(resolveCompatOverridesForModel(policy, 'deepseek', 'claude-sonnet-4.6').supportsStore, false)
  assert.equal(resolveCompatOverridesForModel(policy, 'other', 'gpt-5.4'), undefined)

  const catalog = [
    { id: 'deepseek-v4', priceUsd: 1 },
    { id: 'claude-sonnet-4.6', priceUsd: 1 },
  ]
  const direct = matchSharableModels(
    'deepseek-oauth',
    [{ id: 'upstream-alias', api: 'openai-completions' }],
    catalog,
    'openai-completions',
    { 'upstream-alias': 'deepseek-v4' },
  )
  assert.equal(direct.length, 1)
  assert.equal(direct[0].catalogModelId, 'deepseek-v4')
  assert.equal(direct[0].upstreamModelId, 'upstream-alias')

  const all = matchAllSharableModels(
    [
      { id: 'deepseek-oauth', defaultApi: 'openai-completions', models: [{ id: 'upstream-alias', api: 'openai-completions' }] },
      { id: 'chatgpt-api', defaultApi: 'openai-completions', models: [{ id: 'AlIaS-Claude', api: 'openai-completions' }] },
    ],
    catalog,
    {
      'deepseek-oauth': { 'upstream-alias': 'deepseek-v4' },
      'chatgpt-api': { 'AlIaS-Claude': 'claude-sonnet-4.6' },
    },
  )
  assert.equal(all.length, 2)
  assert.ok(all.some((m) => m.adapterId === 'deepseek-oauth' && m.catalogModelId === 'deepseek-v4'))
  assert.ok(all.some((m) => m.adapterId === 'chatgpt-api' && m.catalogModelId === 'claude-sonnet-4.6'))

  // Active policy aliases are also consulted when no explicit alias map is passed.
  setActiveDesktopRuntimePolicy(policy)
  const implicit = matchAllSharableModels(
    [{ id: 'deepseek-oauth', defaultApi: 'openai-completions', models: [{ id: 'upstream-alias', api: 'openai-completions' }] }],
    catalog,
  )
  assert.equal(implicit[0]?.catalogModelId, 'deepseek-v4')
  resetActiveDesktopRuntimePolicy()

  // discoverProviderModels applies policy fallback models + compat overrides.
  const { discoverProviderModels, invalidateOAuthModelsCache } = await import('./index.ts')
  const fallbackPolicy = samplePolicy({
    modelRules: {
      compatOverrides: { 'demo-oauth': { 'policy-*': { supportsStore: false } } },
      modelAliases: {},
      fallbackModels: {
        'demo-oauth': [
          { id: 'policy-model', name: 'Policy Model', api: 'openai-completions', reasoning: true },
        ],
      },
    },
  })
  setActiveDesktopRuntimePolicy(fallbackPolicy)
  try {
    const mockAdapter = {
      id: 'demo-oauth',
      displayName: 'Demo',
      authKinds: ['pkce'],
      quotaSupport: 'unavailable',
      defaultApi: 'openai-completions',
      async login() {},
      async listModels() {
        return markFallbackModelList([{ id: 'adapter-old', name: 'Old', api: 'openai-completions' }])
      },
      async forwardRequest() { return new Response('{}') },
    }
    invalidateOAuthModelsCache('demo-oauth')
    const out = await discoverProviderModels(mockAdapter, {
      type: 'oauth',
      access: 'tok',
      expires: Date.now() + 3600_000,
    })
    assert.ok(out.models.some((m) => m.id === 'policy-model'))
    assert.ok(out.models.some((m) => m.id === 'adapter-old'))
    const policyModel = out.models.find((m) => m.id === 'policy-model')
    assert.equal(policyModel?.compat?.supportsStore, false)
    assert.equal(isFallbackModelList(out.models), true)
  } finally {
    invalidateOAuthModelsCache('demo-oauth')
    resetActiveDesktopRuntimePolicy()
  }
})

// ── 6. SharingManager runtime policy wiring ────────────────────────────────
function makeSharingHarness(opts = {}) {
  const settings = {
    enabled: true,
    pausedProviders: {},
    excludedModels: {},
    maxConcurrencyPerProvider: 3,
    providerLimits: {},
    ...(opts.settings ?? {}),
  }
  const frames = []
  const syncBodies = []
  const events = []
  const calls = []
  const protocolConfigs = []
  const runtimePolicyPushed = []
  let probeCalls = 0
  const providers = opts.providers ?? [
    { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' },
    { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'openai-completions' },
    { providerId: 'google-antigravity-acp', displayName: 'Antigravity', signedIn: true, defaultApi: 'openai-completions' },
  ]
  const modelsByProvider = opts.modelsByProvider ?? {
    'chatgpt-api': [{ id: 'gpt-5.4', name: 'GPT-5.4', api: 'openai-responses' }],
    'deepseek-oauth': [
      { id: 'deepseek-v4', name: 'DeepSeek V4', api: 'openai-completions' },
      { id: 'shared-model', name: 'Shared', api: 'openai-completions' },
    ],
    'google-antigravity-acp': [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', api: 'openai-completions' },
      { id: 'shared-model', name: 'Shared', api: 'openai-completions' },
    ],
  }
  const sharableModels = opts.sharableModels ?? ['gpt-5.4', 'deepseek-v4', 'gemini-4-neon', 'shared-model']
  let now = opts.now ?? Date.parse('2026-06-01T12:00:00.000Z')
  let quotaSnapshot = opts.quotaSnapshot
  const mgr = new SharingManager({
    dataRoot: opts.dataRoot ?? tempDir('fatiao-runtime-policy-share-'),
    clientVersion: opts.clientVersion ?? '3.6.6',
    clientPlatform: 'test-platform',
    credentialStore: {
      read: async () => undefined,
      modify: async (_id, fn) => fn(undefined),
      delete: async () => {},
    },
    origin: 'https://fatiaoai.example',
    getAccessToken: async () => ({ accessToken: 'tok', origin: 'https://fatiaoai.example' }),
    listProviders: async () => providers,
    listAdapterModels: async (id) => modelsByProvider[id] ?? [],
    getCredential: async () => ({ access: 'tok' }),
    callAdapter: async (providerId, args) => {
      calls.push({ providerId, args })
      return new Response(JSON.stringify({ id: 'ok', choices: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    fetchFn: async (url) => {
      const u = String(url)
      if (u.includes('/v2/provider/desktop/status')) {
        return new Response(JSON.stringify({ sharableModels }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (u.includes('/v2/provider/desktop/sync')) {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    },
    getSettings: () => settings,
    setSettings: (partial) => {
      Object.assign(settings, partial)
      return settings
    },
    nowFn: () => now,
    emitEvent: (ev) => events.push(ev),
    onProtocolConfig: (cfg) => protocolConfigs.push(cfg),
    onRuntimePolicy: (raw) => {
      runtimePolicyPushed.push(raw)
      opts.onRuntimePolicy?.(raw)
    },
    getQuotaSnapshot: opts.getQuotaSnapshot ?? (() => quotaSnapshot),
    runChatgptProbe: opts.runChatgptProbe ?? (async () => { probeCalls += 1; return { downgraded: false, requestedModel: 'gpt-5.4' } }),
  })
  mgr.ws = { readyState: 1, send: (raw) => frames.push(JSON.parse(raw)) }
  mgr.wsOpened = true
  return {
    mgr,
    settings,
    frames,
    syncBodies,
    events,
    calls,
    protocolConfigs,
    runtimePolicyPushed,
    getProbeCalls: () => probeCalls,
    setNow: (ms) => { now = ms },
    setQuota: (snap) => { quotaSnapshot = snap },
  }
}

await check('SharingManager applies welcome/platform.runtime_policy, kill switches, auto-resume and priority', async () => {
  const h = makeSharingHarness()
  try {
    await h.mgr.fetchServerStatus(true)
    await h.mgr.sync()
    const initialSyncCount = h.frames.filter((f) => f.type === 'provider.event').length
    assert.equal(initialSyncCount, 0)

    const disabledPolicy = samplePolicy({
      policyVersion: 11,
      sharing: {
        defaultRateLimitCooldownSec: 5,
        maxRateLimitCooldownSec: 20,
        noResetQuotaRetrySec: 60,
        quotaExhaustedThresholdPct: 90,
        adapterPriority: { 'deepseek-oauth': 5, 'google-antigravity-acp': 0 },
        disabledProviders: ['chatgpt-api'],
        disabledModels: ['deepseek-v4'],
      },
      chatgptDowngrade: { enabled: false },
    })

    await h.mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.welcome',
      heartbeat_interval_ms: 60000,
      runtime_policy: disabledPolicy,
    }))
    assert.equal(h.runtimePolicyPushed.length, 1, 'welcome runtime_policy forwarded to deps.onRuntimePolicy')
    const st = await h.mgr.getStatus()
    assert.equal(st.policyVersion, 11)
    assert.equal(st.versionGate?.status, 'ok')
    assert.equal(st.providers.find((p) => p.providerId === 'chatgpt-api')?.policyDisabled, true)
    assert.equal(st.providers.find((p) => p.providerId === 'deepseek-oauth')?.policyDisabled, undefined)
    assert.deepEqual(h.settings.pausedProviders, {}, 'policy kill switches do not mutate pausedProviders')
    assert.deepEqual(h.settings.excludedModels, {}, 'policy kill switches do not mutate excludedModels')
    // Build sync models directly to verify advertised capabilities exclude policy-disabled items.
    const syncModels = h.mgr.buildSyncModels(h.settings)
    assert.ok(!syncModels.some((m) => m.modelId === 'gpt-5.4'), 'disabled provider model excluded from sync')
    assert.ok(!syncModels.some((m) => m.modelId === 'deepseek-v4'), 'disabled model excluded from sync')
    assert.ok(syncModels.some((m) => m.modelId === 'gemini-4-neon'), 'non-disabled model remains advertised')

    // Dispatch: disabled provider/model blocked; adapter priority picks antigravity for shared-model.
    h.frames.length = 0
    await h.mgr.handlePlatformRequest({ request_id: 'r-disabled-provider', vendor: 'openai', model_id: 'gpt-5.4', body: { model: 'gpt-5.4', messages: [], stream: false } })
    assert.equal(h.frames.find((f) => f.request_id === 'r-disabled-provider')?.detail?.error_class, 'no_mapping')
    await h.mgr.handlePlatformRequest({ request_id: 'r-disabled-model', vendor: 'openai', model_id: 'deepseek-v4', body: { model: 'deepseek-v4', messages: [], stream: false } })
    assert.equal(h.frames.find((f) => f.request_id === 'r-disabled-model')?.detail?.error_class, 'no_mapping')
    await h.mgr.handlePlatformRequest({ request_id: 'r-priority', vendor: 'openai', model_id: 'shared-model', body: { model: 'shared-model', messages: [], stream: false } })
    await waitFor(() => h.frames.some((f) => f.request_id === 'r-priority' && (f.type === 'provider.response' || f.type === 'provider.error')))
    const priorityResp = h.frames.find((f) => f.request_id === 'r-priority' && f.type === 'provider.response')
    assert.equal(priorityResp?.adapter_id, 'google-antigravity-acp', 'adapterPriority overrides default transport tier')

    // Broadcast update removes kill switches and protocol config applies.
    h.runtimePolicyPushed.length = 0
    const resumedPolicy = samplePolicy({
      policyVersion: 12,
      sharing: {
        disabledProviders: [],
        disabledModels: [],
        adapterPriority: {},
      },
      chatgptDowngrade: { enabled: false },
    })
    await h.mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.runtime_policy',
      protocol_config: { grok_client_version: '7.7.7' },
      runtime_policy: resumedPolicy,
    }))
    assert.equal(h.runtimePolicyPushed.length, 1)
    assert.equal(h.protocolConfigs.at(-1)?.grokClientVersion, '7.7.7')
    const st2 = await h.mgr.getStatus()
    assert.equal(st2.policyVersion, 12)
    assert.equal(st2.providers.find((p) => p.providerId === 'chatgpt-api')?.policyDisabled, undefined)
    const resumedSync = h.mgr.buildSyncModels(h.settings)
    assert.ok(resumedSync.some((m) => m.modelId === 'gpt-5.4'), 'provider resumes after policy kill switch removed')
    assert.ok(resumedSync.some((m) => m.modelId === 'deepseek-v4'), 'model resumes after policy kill switch removed')
    assert.deepEqual(h.settings.pausedProviders, {})
    assert.deepEqual(h.settings.excludedModels, {})
    assert.ok(h.events.some((ev) => ev?.type === 'fatiaoai_sharing_changed'), 'runtime policy update emits canonical status change')
    assert.ok(!h.events.some((ev) => ev?.type === 'sharing-status-changed'), 'runtime policy update never emits legacy duplicate event')

    // ChatGPT downgrade disabled: observation/store does not block sharing, no auto-probe scheduled.
    h.settings.chatgptDowngrade = { downgraded: true }
    const st3 = await h.mgr.getStatus()
    assert.equal(st3.providers.find((p) => p.providerId === 'chatgpt-api')?.state, 'on')
    assert.ok(h.mgr.buildSyncModels(h.settings).some((m) => m.modelId === 'gpt-5.4'))
    assert.equal(st3.chatgptDowngrade, undefined)
    h.mgr.startChatgptAutoProbeScheduler()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(h.mgr.autoProbeTimer, null, 'auto-probe scheduler idle while disabled by policy')
    assert.equal(h.getProbeCalls(), 0)
    h.mgr.stopChatgptAutoProbeScheduler()
  } finally {
    await h.mgr.stopAndDrain(100, { syncDisabled: false }).catch(() => {})
    resetActiveDesktopRuntimePolicy()
  }
})

await check('clearing adapterPriority resets google-antigravity-acp to tier 0 while default keeps it at tier 1', async () => {
  const h = makeSharingHarness()
  try {
    assert.equal(DEFAULT_DESKTOP_RUNTIME_POLICY.sharing.adapterPriority['google-antigravity-acp'], 1)
    await h.mgr.fetchServerStatus(true)
    const now = Date.parse('2026-06-01T12:00:00.000Z')
    const reorderAntigravityFirst = () => {
      h.mgr.mappings = [
        ...h.mgr.mappings.filter((m) => m.adapterId === 'google-antigravity-acp'),
        ...h.mgr.mappings.filter((m) => m.adapterId !== 'google-antigravity-acp'),
      ]
    }
    reorderAntigravityFirst()
    const defaultPick = h.mgr.pickMapping('openai', 'shared-model', h.settings, now)
    assert.equal(defaultPick.mapping?.adapterId, 'deepseek-oauth', 'default policy keeps google-antigravity-acp at tier 1 behind direct providers')

    const clearedPolicy = samplePolicy({ policyVersion: 41, sharing: { adapterPriority: {} } })
    await h.mgr.applyRuntimePolicy(clearedPolicy)
    const sanitized = sanitizeDesktopRuntimePolicy({ policyVersion: 42, sharing: { adapterPriority: {} } })
    assert.ok(sanitized)
    assert.deepEqual(sanitized.sharing.adapterPriority, {}, 'explicit empty adapterPriority is preserved')
    reorderAntigravityFirst()
    const clearedPick = h.mgr.pickMapping('openai', 'shared-model', h.settings, now)
    assert.equal(clearedPick.mapping?.adapterId, 'google-antigravity-acp', 'empty adapterPriority falls back to tier 0 for all adapters')
  } finally {
    await h.mgr.stopAndDrain(100, { syncDisabled: false }).catch(() => {})
    resetActiveDesktopRuntimePolicy()
  }
})

await check('WS platform.runtime_policy updates serverVersionBlocked before onRuntimePolicy and emits only fatiaoai_sharing_changed', async () => {
  let mgrRef
  let sawBlocked = null
  let sawGate = null
  const h = makeSharingHarness({
    onRuntimePolicy: () => {
      sawBlocked = mgrRef.isServerVersionBlocked()
      sawGate = mgrRef.getDesktopVersionGateStatus().status
    },
  })
  mgrRef = h.mgr
  try {
    await h.mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.runtime_policy',
      runtime_policy: samplePolicy({
        policyVersion: 51,
        desktopRelease: { recommendedVersion: '', minSharingVersion: '' },
      }),
      sharing_blocked_reason: 'client_version_too_old',
    }))
    assert.equal(sawBlocked, true, 'onRuntimePolicy observes updated serverVersionBlocked')
    assert.equal(sawGate, 'blocked', 'version gate reflects server block during onRuntimePolicy')
    assert.equal(h.mgr.isServerVersionBlocked(), true)
    assert.ok(h.events.some((ev) => ev?.type === 'fatiaoai_sharing_changed'), 'WS runtime policy emits fatiaoai_sharing_changed')
    assert.ok(!h.events.some((ev) => ev?.type === 'sharing-status-changed'), 'WS runtime policy never emits sharing-status-changed')
  } finally {
    await h.mgr.stopAndDrain(100, { syncDisabled: false }).catch(() => {})
    resetActiveDesktopRuntimePolicy()
  }
})

await check('SharingManager dynamic rate-limit cooldown uses policy default/max', async () => {
  const h = makeSharingHarness()
  try {
    const policy = samplePolicy({
      policyVersion: 21,
      sharing: { defaultRateLimitCooldownSec: 5, maxRateLimitCooldownSec: 20 },
    })
    await h.mgr.applyRuntimePolicy(policy)
    await h.mgr.fetchServerStatus(true)
    h.frames.length = 0
    await h.mgr.handleUpstreamRejection('deepseek-oauth', {
      status: 429,
      bodyText: 'rate limited',
      res: new Response('', { status: 429 }),
    })
    const defaultEvent = h.frames.find((f) => f.type === 'provider.event' && f.event_type === 'provider_cooldown')
    assert.equal(defaultEvent?.meta?.cooldown_sec, 5)
    // Reset cooldown then test max clamp from Retry-After.
    h.mgr.clearProviderRuntimeState('deepseek-oauth')
    h.frames.length = 0
    await h.mgr.handleUpstreamRejection('deepseek-oauth', {
      status: 429,
      bodyText: 'rate limited',
      res: new Response('', { status: 429, headers: { 'retry-after': '999' } }),
    })
    const clampedEvent = h.frames.find((f) => f.type === 'provider.event' && f.event_type === 'provider_cooldown')
    assert.equal(clampedEvent?.meta?.cooldown_sec, 20)
  } finally {
    await h.mgr.stopAndDrain(100, { syncDisabled: false }).catch(() => {})
    resetActiveDesktopRuntimePolicy()
  }
})

await check('SharingManager version gate blocks sharing dispatch/heartbeat without touching local chat', async () => {
  const h = makeSharingHarness({ clientVersion: '3.6.6' })
  try {
    const gatePolicy = samplePolicy({
      policyVersion: 31,
      desktopRelease: {
        recommendedVersion: '3.8.0',
        minSharingVersion: '3.7.0',
        updateNoticeZh: '请更新',
        updateNoticeEn: 'Please update',
      },
    })
    await h.mgr.applyRuntimePolicy(gatePolicy)
    const st = await h.mgr.getStatus()
    assert.equal(st.versionGate?.status, 'blocked')
    assert.equal(st.versionGate?.currentVersion, '3.6.6')
    assert.equal(st.versionGate?.minSharingVersion, '3.7.0')
    assert.equal(st.versionGate?.noticeZh, '请更新')
    assert.equal(st.policyVersion, 31)
    assert.equal(h.settings.enabled, true, 'local sharing settings remain untouched')

    h.frames.length = 0
    await h.mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.welcome', heartbeat_interval_ms: 60000 }))
    const hb = h.frames.find((f) => f.type === 'provider.heartbeat')
    assert.equal(hb?.accepting_sessions, false, 'heartbeat never accepts sessions while blocked')

    await h.mgr.handlePlatformRequest({
      request_id: 'req-blocked',
      vendor: 'openai',
      model_id: 'gpt-5.4',
      body: { model: 'gpt-5.4', messages: [], stream: false },
    })
    const err = h.frames.find((f) => f.request_id === 'req-blocked' && f.type === 'provider.error')
    assert.equal(err?.code, 'provider_unavailable')
    assert.equal(err?.detail?.error_class, 'client_version_too_old')
    assert.equal(err?.message, 'Client version is below the minimum required for sharing; please restart to update.')
    assert.equal(h.calls.length, 0, 'blocked node dispatches no adapter call')

    // Server-side block flag blocks even when minSharingVersion is empty.
    h.frames.length = 0
    await h.mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.runtime_policy',
      runtime_policy: samplePolicy({ policyVersion: 32, desktopRelease: { minSharingVersion: '', recommendedVersion: '' } }),
      sharing_blocked_reason: 'client_version_too_old',
    }))
    const st2 = await h.mgr.getStatus()
    assert.equal(st2.versionGate?.status, 'blocked')
    assert.equal(st2.policyVersion, 32)
    const latestHb = [...h.frames].reverse().find((f) => f.type === 'provider.heartbeat')
    assert.equal(latestHb?.accepting_sessions, false)
    // Local chat is not gated by SharingManager: q the OAuth adapter remains callable directly
    // (the version gate only lives on SharingManager dispatch/heartbeat).
    assert.equal(h.mgr.isVersionGateBlocked(), true)
    h.mgr.stopHeartbeat()
  } finally {
    await h.mgr.stopAndDrain(100, { syncDisabled: false }).catch(() => {})
    resetActiveDesktopRuntimePolicy()
  }
})

for (const dir of tempDirs) {
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}
console.log(`\nruntimePolicy.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
