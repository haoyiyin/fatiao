/**
 * oauthWiring.selfcheck.mjs — end-to-end offline wiring test for OAuth host,
 * worker bridge, and runtime provider registration.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/oauthWiring.selfcheck.mjs
 *
 * Deterministic contract (offline):
 *  - Starts a fake upstream HTTP server on 127.0.0.1:0 that verifies incoming Authorization: Bearer SECRET_REAL_OAUTH_TOKEN
 *    and returns JSON + a rate-limit header.
 *  - Creates a temp dir + CredentialStore stub holding { type:'oauth', access:'SECRET_REAL_OAUTH_TOKEN', refresh:'SECRET_REFRESH_TOKEN', expires: Date.now()+3600_000 }.
 *  - Registers a mock OAuthSubscriptionAdapter with status/listModels/forward pointing to the fake upstream.
 *  - Calls configureOAuthHost + await initOAuthHost().
 *  - Asserts listOAuthProviderStatuses() has signedIn===true, accountLabel present, and JSON.stringify(statuses) contains NEITHER 'SECRET_REAL_OAUTH_TOKEN' NOR 'SECRET_REFRESH_TOKEN'.
 *  - Asserts buildWorkerOAuthBridge() is defined, lists the mock model, and JSON.stringify(bridge) contains NEITHER token.
 *  - Calls registerOAuthProvidersInRuntime(fakeRuntime, bridge) and verifies registerProvider received baseUrl on 127.0.0.1 + /oauth/<id> and apiKey === bridge.gatewayBearer.
 *  - Sends a real HTTP fetch to ${registered.baseUrl}/v1/chat/completions with Authorization: Bearer ${registered.apiKey} and verifies upstream received SECRET_REAL_OAUTH_TOKEN while the worker side never possessed it!
 *  - Calls logoutOAuthProvider(mockId) and asserts signedIn===false and buildWorkerOAuthBridge() returns undefined.
 *  - (Wave 2) registerOAuthProvidersInRuntime(rt, bridge, { sessionId }) stamps
 *    `x-fatiao-session-id` on every provider cfg (omit => no header field), and
 *    disposeOAuthSession/disposeOAuthHost fan out to adapter disposeSession/dispose.
 *  - Calls disposeOAuthHost() and closes the fake upstream server cleanly so the script prints N passed, 0 failed and exits 0 cleanly without hanging.
 */

import { createServer } from 'node:http'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { strict as assert } from 'node:assert'
import { fileURLToPath } from 'node:url'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = join(__dirname, '../../..')

// Verify workerHost.ts does not contain un-awaited spread of async IIFE
const workerHostPath = join(__dirname, './workerHost.ts')
let workerHostContent = ''
try {
  workerHostContent = readFileSync(workerHostPath, 'utf8')
} catch {}
assert(!workerHostContent.includes('...(async () =>'), 'workerHost.ts must not contain un-awaited spread of async IIFE')

// Import site-only modules (no electron dep in oauth/index.ts)
const oauthIndexPath = join(__dirname, './index.ts')
const typesPath = join(repoRoot, 'src/main/agent/oauth/types.ts')

// Dynamic imports for TypeScript support via tsx
let configureOAuthHost, initOAuthHost, disposeOAuthHost, listOAuthProviderStatuses, loginOAuthProvider, logoutOAuthProvider, buildWorkerOAuthBridge, registerOAuthProvidersInRuntime, getOAuthGatewayInfo, ensureOAuthGateway, registerOAuthAdapter, unregisterOAuthAdapter, setOAuthRuntimeInvalidator, disposeOAuthSession
let getCredentialStore, startOAuthGateway, createCredentialStore, ensureBuiltinOAuthAdaptersRegistered, clearOAuthAdapters, getOAuthAdapter, listOAuthAdapters

try {
  const oauthIndex = await import(oauthIndexPath)
  configureOAuthHost = oauthIndex.configureOAuthHost
  initOAuthHost = oauthIndex.initOAuthHost
  disposeOAuthHost = oauthIndex.disposeOAuthHost
  listOAuthProviderStatuses = oauthIndex.listOAuthProviderStatuses
  loginOAuthProvider = oauthIndex.loginOAuthProvider
  logoutOAuthProvider = oauthIndex.logoutOAuthProvider
  buildWorkerOAuthBridge = oauthIndex.buildWorkerOAuthBridge
  registerOAuthProvidersInRuntime = oauthIndex.registerOAuthProvidersInRuntime
  getOAuthGatewayInfo = oauthIndex.getOAuthGatewayInfo
  ensureOAuthGateway = oauthIndex.ensureOAuthGateway
  setOAuthRuntimeInvalidator = oauthIndex.setOAuthRuntimeInvalidator
  disposeOAuthSession = oauthIndex.disposeOAuthSession
} catch (err) {
  console.error('[selfcheck] oauth index import failed:', err instanceof Error ? err.message : String(err))
  process.exit(1)
}

try {
  const credentialStorePath = join(__dirname, '../credentials/credentialStore.ts')
  const credStoreMod = await import(credentialStorePath)
  createCredentialStore = credStoreMod.createCredentialStore
  getCredentialStore = credStoreMod.getCredentialStore
} catch (err) {
  console.error('[selfcheck] credentialStore import failed:', err instanceof Error ? err.message : String(err))
  process.exit(1)
}

try {
  const registryPath = join(__dirname, './registry.ts')
  const registryMod = await import(registryPath)
  ensureBuiltinOAuthAdaptersRegistered = registryMod.ensureBuiltinOAuthAdaptersRegistered
  clearOAuthAdapters = registryMod.clearOAuthAdapters
  getOAuthAdapter = registryMod.getOAuthAdapter
  listOAuthAdapters = registryMod.listOAuthAdapters
  registerOAuthAdapter = registryMod.registerOAuthAdapter ?? (() => {})
  unregisterOAuthAdapter = registryMod.unregisterOAuthAdapter ?? (() => false)
} catch (err) {
  console.error('[selfcheck] registry import failed:', err instanceof Error ? err.message : String(err))
  process.exit(1)
}

// Fake upstream server state
let upstreamReceivedAuth = null
let upstreamReceivedPath = null
let upstreamRequestCount = 0
let serverPort = null
let server = null

// Create temp directory
const tempDir = mkdtempSync(join(tmpdir(), 'fatiao-oauth-wiring-'))

// Cleanup function
function cleanup() {
  try {
    if (server) {
      server.close(() => {})
      server = null
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
    }
  } catch {}
}

process.on('exit', () => {
  cleanup()
})

let passed = 0
let failed = 0

function pass(name) {
  passed++
  console.log(`✓ ${name}`)
}

function fail(name, err) {
  failed++
  console.error(`✗ ${name}:`, err instanceof Error ? err.message : String(err))
}

try {
  // Step 1: Start fake upstream HTTP server
  const serverPromise = new Promise((resolve, reject) => {
    server = createServer(async (req, res) => {
      upstreamRequestCount++

      // Verify Authorization header
      const authHeader = req.headers.authorization || ''
      if (authHeader.startsWith('Bearer ')) {
        upstreamReceivedAuth = authHeader.slice(7)
      } else {
        upstreamReceivedAuth = null
      }
      upstreamReceivedPath = req.url.split('?')[0]  // Strip query params

      // Return JSON response with rate-limit header
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-RateLimit-Limit': '100',
        'X-RateLimit-Remaining': '99'
      })
      res.end(JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: Date.now(),
        model: 'test-model',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'OK' },
          finish_reason: 'stop'
        }]
      }))
    })

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr && typeof addr === 'object' && 'port' in addr) {
        serverPort = addr.port
        resolve(serverPort)
      } else {
        reject(new Error('Failed to get server port'))
      }
    })
  })

  await serverPromise

  const upstreamUrl = `http://127.0.0.1:${serverPort}`
  console.log(`[selfcheck] fake upstream listening on ${upstreamUrl}`)

  // Step 2: Create temp dir + CredentialStore stub
  const dataRoot = tempDir
  const store = createCredentialStore(dataRoot)

  const mockProviderId = 'mock-oauth-provider'
  const mockCredential = {
    type: 'oauth',
    access: 'SECRET_REAL_OAUTH_TOKEN',
    refresh: 'SECRET_REFRESH_TOKEN',
    expires: Date.now() + 3600_000,
    accountLabel: 'test@example.com',
    plan: 'free',
    region: 'us-east-1',
    enterpriseDomain: 'ghe.example.com'
  }

  await store.modify(mockProviderId, async () => mockCredential)

  // Verify credential stored correctly
  const storedCred = await store.read(mockProviderId)
  assert(storedCred?.type === 'oauth', 'Credential should be oauth type')
  assert(storedCred.access === 'SECRET_REAL_OAUTH_TOKEN', 'Access token should match')
  pass('CredentialStore stores oauth credential')

  // Step 3: Register mock OAuthSubscriptionAdapter
  ensureBuiltinOAuthAdaptersRegistered()

  const mockAdapter = {
    id: mockProviderId,
    displayName: 'Mock OAuth Provider',
    authKinds: ['pkce'],
    quotaSupport: 'active',
    subscribeUrl: 'https://example.com/subscribe',
    defaultApi: 'openai-completions',

    async login(ctx) {
      // No-op for testing
    },

    async status(ctx, cred) {
      return {
        signedIn: true,
        status: 'connected',
        accountLabel: cred.accountLabel,
        plan: cred.plan
      }
    },

    async listModels(ctx, cred) {
      return [
        {
          id: 'mock-model-v1',
          name: 'Mock Model v1',
          api: 'openai-completions',
          reasoning: false,
          input: ['text'],
          contextWindow: 128000,
          maxTokens: 4096
        }
      ]
    },

    async forwardRequest(ctx, req) {
      // Forward to fake upstream with real OAuth token
      const url = `${upstreamUrl}${req.path}${req.search}`

      const headers = new Headers(req.headers)
      headers.set('Authorization', `Bearer ${req.body.length > 0 ? 'SECRET_REAL_OAUTH_TOKEN' : ''}`)

      // Actually use the stored credential's access token
      const actualToken = ctx.getCredential ? (await ctx.getCredential()).access : 'SECRET_REAL_OAUTH_TOKEN'
      headers.set('Authorization', `Bearer ${actualToken}`)

      const resp = await fetch(url, {
        method: req.method,
        headers: Object.fromEntries(headers),
        body: req.body.length > 0 ? req.body : undefined
      })

      const respClone = resp.clone()
      const contentType = respClone.headers.get('content-type') || ''

      if (contentType.includes('application/json')) {
        return Response.json(await respClone.json())
      }
      return respClone
    }
  }

  // Register adapter manually (bypass ensureBuiltin which only loads packaged adapters)
  const registryModule = await import('./registry.ts')
  if ('registerOAuthAdapter' in registryModule && typeof registryModule.registerOAuthAdapter === 'function') {
    registryModule.registerOAuthAdapter(mockAdapter)
    pass('Mock OAuthSubscriptionAdapter registered')
  } else {
    // Fallback: skip if registry not available
    console.warn('[selfcheck] registry.registerOAuthAdapter not available, skipping manual registration')
  }

  // Step 4: Configure and init OAuth host
  configureOAuthHost(dataRoot, {
    sendEvent: (payload) => {
      // No-op for testing
    },
    credentialStore: store
  })

  await initOAuthHost()
  pass('OAuth host configured and initialized')

  // Step 5: Assert listOAuthProviderStatuses() shows signed-in state without secrets
  const statuses = await listOAuthProviderStatuses()
  const mockStatus = statuses.find(s => s.providerId === mockProviderId)

  assert(mockStatus !== undefined, 'Mock provider status should exist')
  assert(mockStatus.signedIn === true, 'signedIn should be true')
  assert(mockStatus.accountLabel === 'test@example.com', 'accountLabel should be present')
  assert(mockStatus.plan === 'free', 'plan should be present')
  assert(mockStatus.region === 'us-east-1', 'region should come from cred.region')

  const statusesJson = JSON.stringify(statuses)
  assert(!statusesJson.includes('SECRET_REAL_OAUTH_TOKEN'), 'statuses should NOT contain SECRET_REAL_OAUTH_TOKEN')
  assert(!statusesJson.includes('SECRET_REFRESH_TOKEN'), 'statuses should NOT contain SECRET_REFRESH_TOKEN')
  pass('listOAuthProviderStatuses() shows signed-in state without secrets')

  // Step 5b: Assert top-level region and enterpriseDomain surface from cred.extra.region fallback
  const mockCredentialWithExtra = {
    type: 'oauth',
    access: 'SECRET_EXTRA_TOKEN',
    refresh: 'SECRET_EXTRA_REFRESH',
    expires: Date.now() + 3600_000,
    accountLabel: 'extra@example.com',
    plan: 'pro',
    extra: { region: 'eu-west-1' }
  }
  await store.modify('mock-extra-provider', async () => mockCredentialWithExtra)

  // Register a temporary adapter for the extra provider
  const mockExtraAdapter = {
    id: 'mock-extra-provider',
    displayName: 'Mock Extra Provider',
    authKinds: ['pkce'],
    quotaSupport: 'active',
    subscribeUrl: 'https://example.com/extra-subscribe',
    defaultApi: 'openai-completions',
    async login(ctx) {},
    async status(ctx, cred) {
      return {
        signedIn: true,
        status: 'connected',
        accountLabel: cred.accountLabel,
        plan: cred.plan
      }
    },
    async listModels(ctx, cred) {
      return [{
        id: 'extra-model-v1',
        name: 'Extra Model v1',
        api: 'openai-completions',
        reasoning: false,
        input: ['text'],
        contextWindow: 128000,
        maxTokens: 4096
      }]
    },
    async forwardRequest(ctx, req) {
      const url = `${upstreamUrl}${req.path}${req.search}`
      const headers = new Headers(req.headers)
      const actualToken = ctx.getCredential ? (await ctx.getCredential()).access : 'SECRET_EXTRA_TOKEN'
      headers.set('Authorization', `Bearer ${actualToken}`)
      const resp = await fetch(url, {
        method: req.method,
        headers: Object.fromEntries(headers),
        body: req.body.length > 0 ? req.body : undefined
      })
      const respClone = resp.clone()
      const contentType = respClone.headers.get('content-type') || ''
      if (contentType.includes('application/json')) {
        return Response.json(await respClone.json())
      }
      return respClone
    }
  }
  const extraRegistryModule = await import('./registry.ts')
  if ('registerOAuthAdapter' in extraRegistryModule && typeof extraRegistryModule.registerOAuthAdapter === 'function') {
    extraRegistryModule.registerOAuthAdapter(mockExtraAdapter)
  }

  const statusesAfterExtra = await listOAuthProviderStatuses()
  const extraStatus = statusesAfterExtra.find(s => s.providerId === 'mock-extra-provider')
  assert(extraStatus !== undefined, 'extra provider status should exist')
  assert(extraStatus.region === 'eu-west-1', 'region should come from cred.extra.region fallback')
  assert(extraStatus.enterpriseDomain === undefined, 'enterpriseDomain should be undefined when not set')
  assert(extraStatus.accountLabel === 'extra@example.com', 'accountLabel should be present')
  assert(extraStatus.plan === 'pro', 'plan should be present')
  pass('listOAuthProviderStatuses() surfaces region from cred.extra.region fallback')

  // Delete mock-extra-provider from store and unregister adapter so Step 6 has bridge.providers.length === 1
  await store.delete('mock-extra-provider')
  registryModule.unregisterOAuthAdapter('mock-extra-provider')

  // Verify builtin adapters registered by ensureBuiltinOAuthAdaptersRegistered()
  const expectedBuiltinIds = ['chatgpt-api', 'google-antigravity-acp', 'kimi-oauth', 'nous-portal', 'grok-oauth', 'github-copilot', 'deepseek-oauth', 'minimax-oauth', 'fatiaoai-oauth', 'omp-pass']
  const builtinStatuses = statuses.filter(s => expectedBuiltinIds.includes(s.providerId))
  assert(builtinStatuses.length === 10, `Should have exactly 10 builtin providers, got ${builtinStatuses.length}`)
  for (const id of expectedBuiltinIds) {
    const found = builtinStatuses.find(s => s.providerId === id)
    assert(found !== undefined, `Expected builtin provider ${id} to be registered`)
  }
  assert(getOAuthAdapter('claude-oauth') === undefined, 'claude-oauth must not be registered')
  pass('ensureBuiltinOAuthAdaptersRegistered() registers all 10 builtin providers')

  // F5: the 9 third-party builtin adapters declare a non-empty valid https:// subscribeUrl,
  // and listOAuthProviderStatuses() propagates it even when signed out. FatiaoAI has no subscribeUrl.
  {
    const adaptersById = new Map(listOAuthAdapters().map((a) => [a.id, a]))
    const assertHttpsSubscribeUrl = (value, label) => {
      assert(typeof value === 'string' && value.trim().length > 0, `${label} must declare a non-empty subscribeUrl`)
      let parsed
      try {
        parsed = new URL(value)
      } catch {
        assert.fail(`${label} subscribeUrl must be a valid URL, got ${JSON.stringify(value)}`)
      }
      assert.equal(parsed.protocol, 'https:', `${label} subscribeUrl must use https:, got ${parsed.protocol}`)
    }
    for (const id of expectedBuiltinIds) {
      const adapter = adaptersById.get(id)
      assert(adapter !== undefined, `listOAuthAdapters() should contain ${id}`)
      const row = statuses.find((s) => s.providerId === id)
      assert(row !== undefined, `${id} signed-out status should exist`)
      assert.equal(row.signedIn, false, `${id} should be signed out in the builtin status snapshot`)
      if (id === 'fatiaoai-oauth') {
        assert.equal(adapter.subscribeUrl, undefined, `${id} adapter must not declare subscribeUrl`)
        assert.equal(row.subscribeUrl, undefined, `${id} signed-out status must not expose subscribeUrl`)
        continue
      }
      assertHttpsSubscribeUrl(adapter.subscribeUrl, `${id} adapter`)
      assert.equal(row.subscribeUrl, adapter.subscribeUrl, `${id} signed-out status must propagate adapter.subscribeUrl`)
    }
    for (const row of statuses) {
      if (row.providerId === 'fatiaoai-oauth') {
        assert.equal(row.subscribeUrl, undefined, `${row.providerId} signed-out status must not expose subscribeUrl`)
      } else {
        assertHttpsSubscribeUrl(row.subscribeUrl, `${row.providerId} signed-out status`)
      }
    }
    pass('9 third-party adapters declare a valid https subscribeUrl and propagate it in signed-out statuses; fatiaoai has none')
  }

  // claude-oauth removal: a legacy credential must not resurrect the provider
  // in status listing or the worker bridge.
  await store.modify('claude-oauth', async () => ({
    type: 'oauth',
    access: 'LEGACY_CLAUDE_ACCESS_TOKEN',
    refresh: 'LEGACY_CLAUDE_REFRESH_TOKEN',
    expires: Date.now() + 3600_000,
    accountLabel: 'legacy-claude@example.com',
  }))
  const legacyClaudeStatuses = await listOAuthProviderStatuses()
  assert(
    !legacyClaudeStatuses.some((s) => s.providerId === 'claude-oauth'),
    'listOAuthProviderStatuses() must not include claude-oauth even with a legacy credential',
  )
  const legacyClaudeBridge = await buildWorkerOAuthBridge()
  assert(legacyClaudeBridge !== undefined, 'bridge should still be defined with legacy claude credential present')
  assert(
    !legacyClaudeBridge.providers.some((p) => p.id === 'claude-oauth'),
    'buildWorkerOAuthBridge() must not include claude-oauth even with a legacy credential',
  )
  const legacyClaudeJson = JSON.stringify([legacyClaudeStatuses, legacyClaudeBridge])
  assert(!legacyClaudeJson.includes('LEGACY_CLAUDE_ACCESS_TOKEN'), 'legacy claude token must not leak')
  assert(!legacyClaudeJson.includes('LEGACY_CLAUDE_REFRESH_TOKEN'), 'legacy claude refresh token must not leak')
  await store.delete('claude-oauth')
  pass('claude-oauth is absent from registry, statuses, and worker bridge even with a legacy credential')

  // Step 6: Assert buildWorkerOAuthBridge() is defined and safe — ONLY signed-in providers appear
  const bridge = await buildWorkerOAuthBridge()
  assert(bridge !== undefined, 'bridge should be defined')
  assert(bridge.providers.length >= 1, `bridge should have at least 1 provider, got ${bridge.providers.length}`)
  assert(bridge.providers[0].id === mockProviderId, 'bridge provider id should match mock')
  const mockFound = bridge.providers.find(p => p.id === mockProviderId)
  assert(mockFound !== undefined, 'mock provider should be in bridge')
  assert(mockFound.models.length > 0, 'mock provider should have models')
  assert(mockFound.models[0].id === 'mock-model-v1', 'mock model id should match')

  const bridgeJson = JSON.stringify(bridge)
  assert(!bridgeJson.includes('SECRET_REAL_OAUTH_TOKEN'), 'bridge should NOT contain SECRET_REAL_OAUTH_TOKEN')
  assert(!bridgeJson.includes('SECRET_REFRESH_TOKEN'), 'bridge should NOT contain SECRET_REFRESH_TOKEN')
  pass('buildWorkerOAuthBridge() returns safe bridge with mock model')

  // Step 7: Call registerOAuthProvidersInRuntime and verify registration
  const fakeRuntime = {
    registeredProviders: [],
    registeredKeys: new Map(),

    registerProvider(id, cfg) {
      this.registeredProviders.push({ id, cfg })
    },

    async setRuntimeApiKey(id, key) {
      this.registeredKeys.set(id, key)
    }
  }

  registerOAuthProvidersInRuntime(fakeRuntime, bridge)

  assert(fakeRuntime.registeredProviders.length > 0, 'runtime should have registered providers')
  const registered = fakeRuntime.registeredProviders[0]
  assert(registered.id === mockProviderId, 'registered provider id should match')
  const expectedBaseUrl = `${getOAuthGatewayInfo().baseUrl}/${encodeURIComponent(mockProviderId)}`
  assert(registered.cfg.baseUrl === expectedBaseUrl, `baseUrl should be ${expectedBaseUrl}, got ${registered.cfg.baseUrl}`)
  assert(registered.cfg.apiKey === bridge.gatewayBearer, 'apiKey should equal gateway bearer')
  assert(registered.cfg.api === 'openai-completions', 'api should match')
  assert(registered.cfg.authHeader === true, 'authHeader should be true for provider config')
  assert(registered.cfg.models.length > 0, 'models should be present')
  const firstModel = registered.cfg.models[0]
  assert(typeof firstModel.cost === 'object', 'cost should be defined')
  assert(typeof firstModel.contextWindow === 'number', 'contextWindow should be defined')
  assert(typeof firstModel.maxTokens === 'number', 'maxTokens should be defined')
  assert(registered.cfg.name === 'Mock OAuth Provider', `registered.cfg.name should be 'Mock OAuth Provider', got ${registered.cfg.name}`)

  passed++
  console.log(`✓ registerOAuthProvidersInRuntime() registers correct baseUrl + apiKey + name`)

  // Step 8: Send real HTTP fetch and verify upstream received REAL token while worker never had it
  const registeredCfg = fakeRuntime.registeredProviders[0].cfg
  const expectedFetchUrl = `${registeredCfg.baseUrl}/v1/chat/completions`

  const fetchResp = await fetch(expectedFetchUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${registeredCfg.apiKey}`
    },
    body: JSON.stringify({
      model: 'mock-model-v1',
      messages: [{ role: 'user', content: 'Hello' }]
    })
  })

  assert(fetchResp.ok, 'fetch should succeed')
  const fetchBody = await fetchResp.json()
  assert(fetchBody.choices?.[0]?.message?.content === 'OK', 'response should contain OK')

  // Verify upstream received the REAL token, not the gateway bearer
  assert(upstreamReceivedAuth === 'SECRET_REAL_OAUTH_TOKEN', `upstream should receive SECRET_REAL_OAUTH_TOKEN, got ${upstreamReceivedAuth}`)
  assert(upstreamReceivedPath === '/v1/chat/completions', `upstream should receive /v1/chat/completions (no /oauth/<id> prefix), got ${upstreamReceivedPath}`)
  assert(upstreamRequestCount === 1, 'upstream request count should be 1')

  // Worker side never possessed the real token - it only knows gatewayBearer
  assert(bridge.gatewayBearer !== 'SECRET_REAL_OAUTH_TOKEN', 'worker bridge should NOT know SECRET_REAL_OAUTH_TOKEN')
  passed++
  console.log(`✓ HTTP fetch sends gatewayBearer; upstream receives SECRET_REAL_OAUTH_TOKEN from adapter`)

  // Step 8b: DeepSeek + MiniMax builtin adapters reach the worker bridge — fully offline
  {
    const syntheticTokens = [
      'SYNTHETIC_DEEPSEEK_ACCESS_TOKEN',
      'SYNTHETIC_MINIMAX_ACCESS_TOKEN',
      'SYNTHETIC_MINIMAX_REFRESH_TOKEN',
      'SYNTHETIC_FATIAOAI_ACCESS_TOKEN',
      'SYNTHETIC_FATIAOAI_REFRESH_TOKEN',
      'SYNTHETIC_FATIAOAI_CONSUMER_KEY',
    ]
    const originalFetch = globalThis.fetch
    let originalDeepSeek = null
    try {
      // Synthetic credentials only — the user's real `deepseek` / `minimax` API keys are untouched.
      await store.modify('deepseek-oauth', async () => ({
        type: 'oauth',
        access: 'SYNTHETIC_DEEPSEEK_ACCESS_TOKEN',
        expires: Date.now() + 3600_000,
        accountLabel: 'deepseek@example.com',
        plan: 'DeepSeek Account',
      }))
      await store.modify('minimax-oauth', async () => ({
        type: 'oauth',
        access: 'SYNTHETIC_MINIMAX_ACCESS_TOKEN',
        refresh: 'SYNTHETIC_MINIMAX_REFRESH_TOKEN',
        expires: Date.now() + 3600_000,
        accountLabel: 'minimax@example.com',
        plan: 'pro',
        extra: { region: 'global' },
      }))
      await store.modify('fatiaoai-oauth', async () => ({
        type: 'oauth',
        access: 'SYNTHETIC_FATIAOAI_ACCESS_TOKEN',
        refresh: 'SYNTHETIC_FATIAOAI_REFRESH_TOKEN',
        expires: Date.now() + 3600_000,
        accountLabel: 'fatiaoai@example.com',
        plan: 'Steam',
        extra: {
          origin: 'https://fatiaoai.com',
          consumerApiKey: 'SYNTHETIC_FATIAOAI_CONSUMER_KEY',
          consumerKeyId: 'key_synthetic',
        },
      }))

      // Offline: every outbound fetch rejects, so models come from static fallbacks.
      globalThis.fetch = async () => {
        throw new Error('Simulated network failure (offline selfcheck)')
      }
      // `deepseekOAuthAdapter` captures `globalThis.fetch` at module load, so the
      // singleton would still reach the network. Re-register a factory instance
      // wired to the rejecting stub for this block; restored in `finally`.
      originalDeepSeek = getOAuthAdapter('deepseek-oauth') ?? null
      const { createDeepSeekOAuthAdapter } = await import('./providers/deepseek.ts')
      registerOAuthAdapter(createDeepSeekOAuthAdapter({ fetchFn: globalThis.fetch }))

      const offlineBridge = await buildWorkerOAuthBridge()
      assert(offlineBridge !== undefined, 'offline bridge should be defined when deepseek + minimax are signed in')
      const deepseekProvider = offlineBridge.providers.find((p) => p.id === 'deepseek-oauth')
      const minimaxProvider = offlineBridge.providers.find((p) => p.id === 'minimax-oauth')
      const fatiaoaiProvider = offlineBridge.providers.find((p) => p.id === 'fatiaoai-oauth')
      assert(deepseekProvider !== undefined, 'bridge should expose deepseek-oauth')
      assert(minimaxProvider !== undefined, 'bridge should expose minimax-oauth')
      assert(fatiaoaiProvider !== undefined, 'bridge should expose fatiaoai-oauth')
      assert(deepseekProvider.displayName === 'DeepSeek', `deepseek displayName should be 'DeepSeek', got ${deepseekProvider.displayName}`)
      assert(minimaxProvider.displayName === 'MiniMax', `minimax displayName should be 'MiniMax', got ${minimaxProvider.displayName}`)
      assert(fatiaoaiProvider.displayName === 'FatiaoAI', `fatiaoai displayName should be 'FatiaoAI', got ${fatiaoaiProvider.displayName}`)
      assert(deepseekProvider.api === 'anthropic-messages', `deepseek api should be anthropic-messages, got ${deepseekProvider.api}`)
      assert(minimaxProvider.api === 'anthropic-messages', `minimax api should be anthropic-messages, got ${minimaxProvider.api}`)
      assert(fatiaoaiProvider.api === 'openai-completions', `fatiaoai api should be openai-completions, got ${fatiaoaiProvider.api}`)
      assert(deepseekProvider.models.length > 0, 'deepseek should expose at least one model')
      assert(minimaxProvider.models.length > 0, 'minimax should expose at least one model')
      assert(fatiaoaiProvider.models.length > 0, 'fatiaoai should expose at least one model')
      assert(deepseekProvider.models.every((m) => m.api === 'anthropic-messages'), 'deepseek models should all be anthropic-messages')
      assert(minimaxProvider.models.every((m) => m.api === 'anthropic-messages'), 'minimax models should all be anthropic-messages')
      assert(fatiaoaiProvider.models.every((m) => m.api === 'openai-completions'), 'fatiaoai models should all be openai-completions')

      const offlineBridgeJson = JSON.stringify(offlineBridge)
      for (const token of syntheticTokens) {
        assert(!offlineBridgeJson.includes(token), `bridge should NOT contain ${token}`)
      }

      const syntheticStatuses = await listOAuthProviderStatuses()
      assert(syntheticStatuses.some((s) => s.providerId === 'deepseek-oauth' && s.signedIn === true), 'deepseek status should be signed in')
      assert(syntheticStatuses.some((s) => s.providerId === 'minimax-oauth' && s.signedIn === true), 'minimax status should be signed in')
      assert(syntheticStatuses.some((s) => s.providerId === 'fatiaoai-oauth' && s.signedIn === true), 'fatiaoai status should be signed in')
      const syntheticStatusesJson = JSON.stringify(syntheticStatuses)
      for (const token of syntheticTokens) {
        assert(!syntheticStatusesJson.includes(token), `statuses should NOT contain ${token}`)
      }

      // F5: signed-in third-party statuses also carry the adapter's https subscribeUrl;
      // fatiaoai-oauth has no subscribeUrl.
      const adaptersById = new Map(listOAuthAdapters().map((a) => [a.id, a]))
      for (const id of ['deepseek-oauth', 'minimax-oauth', 'fatiaoai-oauth']) {
        const row = syntheticStatuses.find((s) => s.providerId === id)
        assert(row !== undefined && row.signedIn === true, `${id} signed-in status should exist`)
        const adapter = adaptersById.get(id)
        assert(adapter !== undefined, `listOAuthAdapters() should contain ${id}`)
        if (id === 'fatiaoai-oauth') {
          assert.equal(adapter.subscribeUrl, undefined, `${id} adapter must not declare subscribeUrl`)
          assert.equal(row.subscribeUrl, undefined, `${id} signed-in status must not expose subscribeUrl`)
        } else {
          assert.equal(row.subscribeUrl, adapter.subscribeUrl, `${id} signed-in status must propagate adapter.subscribeUrl`)
        }
      }
      for (const row of syntheticStatuses) {
        if (row.providerId === 'fatiaoai-oauth') {
          assert.equal(row.subscribeUrl, undefined, `${row.providerId} status must not expose subscribeUrl`)
          continue
        }
        assert(typeof row.subscribeUrl === 'string' && row.subscribeUrl.trim().length > 0, `${row.providerId} status must have a non-empty subscribeUrl`)
        let parsed
        try {
          parsed = new URL(row.subscribeUrl)
        } catch {
          assert.fail(`${row.providerId} status subscribeUrl must be a valid URL, got ${JSON.stringify(row.subscribeUrl)}`)
        }
        assert.equal(parsed.protocol, 'https:', `${row.providerId} status subscribeUrl must use https:`)
      }
      pass('listOAuthProviderStatuses() propagates subscribeUrl on signed-in third-party statuses; fatiaoai has none')

      const offlineRuntime = {
        registeredProviders: [],
        registeredKeys: new Map(),
        registerProvider(id, cfg) {
          this.registeredProviders.push({ id, cfg })
        },
        async setRuntimeApiKey(id, key) {
          this.registeredKeys.set(id, key)
        },
      }
      await registerOAuthProvidersInRuntime(offlineRuntime, offlineBridge)
      const gatewayBaseUrl = getOAuthGatewayInfo().baseUrl.replace(/\/+$/, '')
      assert(gatewayBaseUrl.startsWith('http://127.0.0.1:'), `gateway baseUrl should bind loopback, got ${gatewayBaseUrl}`)
      for (const id of ['deepseek-oauth', 'minimax-oauth', 'fatiaoai-oauth']) {
        const reg = offlineRuntime.registeredProviders.find((r) => r.id === id)
        assert(reg !== undefined, `runtime should register ${id}`)
        assert(
          reg.cfg.baseUrl === `${gatewayBaseUrl}/${encodeURIComponent(id)}`,
          `${id} baseUrl should be ${gatewayBaseUrl}/${encodeURIComponent(id)}, got ${reg.cfg.baseUrl}`,
        )
        assert(reg.cfg.baseUrl.startsWith('http://127.0.0.1:'), `${id} baseUrl should bind 127.0.0.1, got ${reg.cfg.baseUrl}`)
        assert(reg.cfg.baseUrl.endsWith(`/oauth/${id}`), `${id} baseUrl should point at /oauth/${id}, got ${reg.cfg.baseUrl}`)
        assert(reg.cfg.apiKey === offlineBridge.gatewayBearer, `${id} apiKey should equal the gateway bearer`)
      }
      pass('deepseek-oauth + minimax-oauth + fatiaoai-oauth expose offline bridge providers pointing at the loopback /oauth gateway')
    } finally {
      globalThis.fetch = originalFetch
      if (originalDeepSeek) registerOAuthAdapter(originalDeepSeek)
      await store.delete('deepseek-oauth')
      await store.delete('minimax-oauth')
      await store.delete('fatiaoai-oauth')
    }
  }

  // Step 9: Logout and verify signed-out state
  await logoutOAuthProvider(mockProviderId)

  const postLogoutStatuses = await listOAuthProviderStatuses()
  const postLogoutStatus = postLogoutStatuses.find(s => s.providerId === mockProviderId)

  assert(postLogoutStatus !== undefined, 'post-logout status should exist')
  assert(postLogoutStatus.signedIn === false, 'signedIn should be false after logout')

  const postLogoutBridge = await buildWorkerOAuthBridge()
  assert(postLogoutBridge === undefined, 'bridge should be undefined after logout')
  passed++
  console.log(`✓ logoutOAuthProvider() sets signedOut and clears bridge`)

  // Step 5c: Assert oauth_quota_updated events carry providerId alongside snapshot
  let quotaEventReceived = false
  let eventProviderId = null
  let eventSnapshot = null

  const mockAdapterWithReadQuota = {
    id: 'mock-quota-provider',
    displayName: 'Mock Quota Provider',
    authKinds: ['pkce'],
    quotaSupport: 'active',
    defaultApi: 'openai-completions',
    readQuota: async () => ({ providerId: 'mock-quota-provider', status: 'ok', windows: [{ id: 'w1', name: '5h', used: 20 }], source: 'active' }),
    async login(ctx) {},
    async status(ctx, cred) {
      return { signedIn: true, status: 'connected', accountLabel: cred.accountLabel, plan: cred.plan }
    },
    async listModels(ctx, cred) {
      return [{ id: 'quota-model', name: 'Quota Model', api: 'openai-completions', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096 }]
    },
    async forwardRequest(ctx, req) {
      const url = `${upstreamUrl}${req.path}${req.search}`
      const headers = new Headers(req.headers)
      const actualToken = ctx.getCredential ? (await ctx.getCredential()).access : 'SECRET_QUOTA_TOKEN'
      headers.set('Authorization', `Bearer ${actualToken}`)
      const resp = await fetch(url, { method: req.method, headers: Object.fromEntries(headers), body: req.body.length > 0 ? req.body : undefined })
      const respClone = resp.clone()
      const contentType = respClone.headers.get('content-type') || ''
      if (contentType.includes('application/json')) return Response.json(await respClone.json())
      return respClone
    }
  }
  registryModule.registerOAuthAdapter(mockAdapterWithReadQuota)

  const mockQuotaCredential = {
    type: 'oauth',
    access: 'SECRET_QUOTA_TOKEN',
    refresh: 'SECRET_QUOTA_REFRESH',
    expires: Date.now() + 3600_000,
    accountLabel: 'quota@example.com',
    plan: 'enterprise',
    region: 'us-west-2'
  }
  await store.modify('mock-quota-provider', async () => mockQuotaCredential)

  // Configure sendEvent to capture quota events BEFORE Step 9 logout
  configureOAuthHost(dataRoot, {
    sendEvent: (payload) => {
      if (payload && typeof payload === 'object' && 'type' in payload && payload.type === 'oauth_quota_updated') {
        quotaEventReceived = true
        const p = payload
        eventProviderId = p.providerId ?? null
        eventSnapshot = p.snapshot ?? null
      }
    },
    credentialStore: store
  })

  // Re-init to pick up new sendEvent
  await initOAuthHost()

  // Force a quota refresh BEFORE Step 9 logout
  const quotaServicePath = join(__dirname, './quotaService.ts')
  const quotaServiceMod = await import(quotaServicePath)
  const refreshOAuthQuota = quotaServiceMod.createOAuthQuotaService({
    dataRoot,
    getCredential: async (providerId) => {
      const c = await store.read(providerId)
      return c && c.type === 'oauth' ? c : undefined
    },
    onSnapshotUpdated: (snap) => {
      if (snap.providerId === 'mock-quota-provider') {
        quotaEventReceived = true
        eventProviderId = snap.providerId
        eventSnapshot = snap
      }
    },
    onPassiveQuota: (snap) => {}
  })

  await refreshOAuthQuota?.refreshProvider('mock-quota-provider', { force: true })

  // Wait for async operation
  await new Promise(r => setTimeout(r, 100))

  assert(quotaEventReceived, 'oauth_quota_updated event should be sent')
  assert(eventProviderId === 'mock-quota-provider', 'event should carry top-level providerId matching snap.providerId')
  assert(eventSnapshot !== null, 'event should carry snapshot object')
  assert(eventSnapshot.providerId === 'mock-quota-provider', 'snapshot should have providerId matching event providerId')
  pass('oauth_quota_updated events carry top-level providerId alongside snapshot')

  // Test A1: Pre-listModels single-flight refresh with real `createCredentialStore` (no deadlock)
  {
    const registryModule = await import('./registry.ts')
    const modelAuthPath = join(__dirname, '../modelAuth.ts')
    const modelAuthMod = await import(modelAuthPath)

    let refreshCount = 0
    const mockRefreshAdapter = {
      id: 'mock-refresh-provider',
      displayName: 'Mock Refresh Provider',
      authKinds: ['pkce'],
      quotaSupport: 'active',
      defaultApi: 'openai-completions',
      needsRefresh: () => true,
      async refresh(ctx, cred) {
        refreshCount++
        return await store.modify('mock-refresh-provider', async (cur) => ({
          ...cur,
          access: 'REFRESHED_TOK',
          expires: Date.now() + 3600_000
        }))
      },
      async listModels(ctx, cred) {
        assert(ctx.signal instanceof AbortSignal, 'ctx.signal should be AbortSignal')
        return [{ id: `m-${cred.access}`, name: 'Refreshed Model', api: 'openai-completions' }]
      }
    }

    // Seed expired credential
    await store.modify('mock-refresh-provider', async () => ({
      type: 'oauth',
      access: 'STALE_TOK',
      refresh: 'STALE_REFRESH',
      expires: Date.now() - 10_000,
      accountLabel: 'stale@example.com',
      plan: 'free'
    }))

    // Register adapter
    registryModule.registerOAuthAdapter(mockRefreshAdapter)

    // Run parallel builds
    const [b1, b2] = await Promise.all([
      buildWorkerOAuthBridge(),
      buildWorkerOAuthBridge()
    ])

    assert(refreshCount === 1, `refreshCount should be 1, got ${refreshCount}`)
    assert(b1 !== undefined && b2 !== undefined, 'both bridges should be defined')
    assert(b1.providers.length > 0 && b2.providers.length > 0, 'both bridges should have providers')
    const b1Provider = b1.providers.find(p => p.id === 'mock-refresh-provider')
    const b2Provider = b2.providers.find(p => p.id === 'mock-refresh-provider')
    assert(b1Provider !== undefined && b2Provider !== undefined, 'both bridges should have mock-refresh-provider')
    assert(b1Provider.models[0].id === 'm-REFRESHED_TOK', 'b1 should list m-REFRESHED_TOK')
    assert(b2Provider.models[0].id === 'm-REFRESHED_TOK', 'b2 should list m-REFRESHED_TOK')

    // Check no raw tokens leaked in credential fields (not model IDs)
    const b1Json = JSON.stringify(b1)
    const b2Json = JSON.stringify(b2)
    // Check for credential-related fields containing the raw token
    assert(!b1Json.includes('\"access\":\"REFRESHED_TOK\"'), 'b1 should not leak REFRESHED_TOK in access field')
    assert(!b2Json.includes('\"access\":\"REFRESHED_TOK\"'), 'b2 should not leak REFRESHED_TOK in access field')
    assert(!b1Json.includes('\"refresh\":\"'), 'b1 should not have refresh field')
    assert(!b2Json.includes('\"refresh\":\"'), 'b2 should not have refresh field')

    // Cleanup
    await store.delete('mock-refresh-provider')
    registryModule.unregisterOAuthAdapter('mock-refresh-provider')

    pass('Pre-listModels single-flight refresh with real createCredentialStore (no deadlock)')
  }

  // Test A2: Invalidate-before-emit order on loginOAuthProvider and logoutOAuthProvider
  {
    const registryModule = await import('./registry.ts')
    const order = []
    configureOAuthHost(dataRoot, {
      sendEvent: (payload) => {
        if (payload?.type === 'oauth_providers_changed') {
          order.push('emit')
        }
      },
      credentialStore: store
    })

    // Re-register OAuth adapters to pick up new sendEvent config
    ensureBuiltinOAuthAdaptersRegistered()

    const mockOrderAdapter = {
      id: 'mock-order-provider',
      displayName: 'Mock Order Provider',
      authKinds: ['pkce'],
      quotaSupport: 'unavailable',
      defaultApi: 'v1',
      async login(ctx) {},
      logout() {}
    }
    registryModule.registerOAuthAdapter(mockOrderAdapter)

    // Test login
    try {
      // Set invalidator
      setOAuthRuntimeInvalidator(() => order.push('invalidate'))
      await loginOAuthProvider('mock-order-provider', {})
      assert(order.length === 2, `login order should be 2 items, got ${order.length}`)
      assert(order[0] === 'invalidate', `login first item should be 'invalidate', got ${order[0]}`)
      assert(order[1] === 'emit', `login second item should be 'emit', got ${order[1]}`)
    } finally {
      setOAuthRuntimeInvalidator(undefined)
      registryModule.unregisterOAuthAdapter('mock-order-provider')
    }

    // Test logout
    order.length = 0
    try {
      // Set invalidator again for logout test
      setOAuthRuntimeInvalidator(() => order.push('invalidate'))
      await logoutOAuthProvider('mock-order-provider')
      assert(order.length === 2, `logout order should be 2 items, got ${order.length}`)
      assert(order[0] === 'invalidate', `logout first item should be 'invalidate', got ${order[0]}`)
      assert(order[1] === 'emit', `logout second item should be 'emit', got ${order[1]}`)
    } finally {
      setOAuthRuntimeInvalidator(undefined)
      registryModule.unregisterOAuthAdapter('mock-order-provider')
    }

    pass('Invalidate-before-emit order on loginOAuthProvider and logoutOAuthProvider')
  }

  // Test A3: github-copilot OAuth bypasses MODEL_CATALOG_RETIRED in real ModelRuntime
  {
    const modelAuthPath = join(__dirname, '../modelAuth.ts')
    const modelAuthMod = await import(modelAuthPath)

    // Import required functions
    const { setModelAuthDataRoot, getCredentialStore: getModelAuthCredentialStore, invalidateModelAuthRuntime, listRunnableChatOptions, buildModelAuthStatus } = modelAuthMod

    // Initialize modelAuth module
    if (typeof modelAuthMod.initModelAuth === 'function') {
      await modelAuthMod.initModelAuth()
    }

    // Set data root
    const { setSettingsDataRoot } = await import('../../settings/store.ts')
    setSettingsDataRoot(dataRoot)
    setModelAuthDataRoot(dataRoot)
    const runtimeStore = getModelAuthCredentialStore(dataRoot)
    configureOAuthHost(dataRoot, { sendEvent: () => {}, credentialStore: runtimeStore })
    ensureBuiltinOAuthAdaptersRegistered()
    await runtimeStore.modify('github-copilot', async () => ({
      type: 'oauth',
      access: 'tid=test;exp=9999999999;proxy-ep=proxy.individual.githubcopilot.com',
      refresh: 'ghu_test',
      expires: Date.now() + 3600_000,
      extra: { proxyEp: 'https://api.individual.githubcopilot.com' },
    }))

    // Stub fetch to reject immediately
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => {
      throw new Error('Simulated network failure')
    }

    try {
      // Force refresh
      invalidateModelAuthRuntime()
      const opts = await listRunnableChatOptions()
      const status = await buildModelAuthStatus()

      // Check expected models
      for (const modelId of ['gpt-5.2', 'claude-opus-4.6', 'gpt-4o', 'claude-sonnet-4.6']) {
        assert(
          opts.some((opt) => opt.providerId === 'github-copilot' && opt.modelId === modelId),
          `opts should include github-copilot::${modelId}`,
        )
      }
      assert(!('github-copilot' in status.modelCatalogRetired), 'github-copilot should not be in modelCatalogRetired')

      pass('github-copilot OAuth bypasses MODEL_CATALOG_RETIRED in real ModelRuntime')
    } finally {
      // Restore fetch
      globalThis.fetch = originalFetch
      await runtimeStore.delete('github-copilot')
      invalidateModelAuthRuntime()
      configureOAuthHost(dataRoot, { sendEvent: () => {}, credentialStore: store })
    }
  }


  // Test A4: listOAuthProviderStatuses() preserves actionUrl / actionLabel
  {
    configureOAuthHost(dataRoot, { sendEvent: () => {}, credentialStore: store })
    ensureBuiltinOAuthAdaptersRegistered()
    const actionAdapter = {
      id: 'mock-action-provider',
      displayName: 'Mock Action Provider',
      authKinds: ['cli_bridge'],
      quotaSupport: 'unavailable',
      defaultApi: 'v1',
      async login() {},
      async logout() {},
      async status() {
        return {
          signedIn: false,
          status: 'action_required',
          actionUrl: 'https://example.com/verify',
          actionLabel: 'Verify account',
          error: 'validation required',
        }
      },
    }
    registerOAuthAdapter(actionAdapter)
    try {
      await store.modify('mock-action-provider', async () => ({ type: 'oauth', access: 'x', expires: Date.now() + 3600_000 }))
      const statuses = await listOAuthProviderStatuses()
      const row = statuses.find((r) => r.providerId === 'mock-action-provider')
      assert.ok(row, 'action provider row present')
      assert.equal(row.actionUrl, 'https://example.com/verify', 'actionUrl must be preserved')
      assert.equal(row.actionLabel, 'Verify account', 'actionLabel must be preserved')
      pass('listOAuthProviderStatuses() preserves actionUrl/actionLabel')
    } finally {
      await store.delete('mock-action-provider')
      unregisterOAuthAdapter('mock-action-provider')
    }
  }

  // Test A5: initOAuthHost wires quotaService.refreshCredential through
  // refreshInFlight with the real CredentialStore.
  //
  // Why: an expired credential must refresh before readQuota, and the refresh
  // must NOT be wrapped in CredentialStore.modify() (the adapters call modify()
  // themselves; the per-provider chain is non-reentrant and would deadlock).
  {
    const indexMod = await import('./index.ts')
    const registryMod = await import('./registry.ts')
    const providerId = 'mock-quota-refresh-provider'
    let refreshCalls = 0
    const quotaRefreshAdapter = {
      id: providerId,
      displayName: 'Mock Quota Refresh Provider',
      authKinds: ['pkce'],
      quotaSupport: 'active',
      usageUrl: 'https://example.test/usage',
      defaultApi: 'openai-completions',
      needsRefresh: () => true,
      async login() {},
      async status() {
        return { signedIn: true, status: 'connected' }
      },
      async listModels() {
        return []
      },
      async refresh(_ctx, cred) {
        refreshCalls++
        return await store.modify(providerId, async (cur) => ({
          ...cur,
          access: 'QUOTA_REFRESHED_TOK',
          expires: Date.now() + 3600_000,
        }))
      },
      async readQuota(_ctx, cred) {
        return {
          providerId,
          status: 'ok',
          windows: [{ id: 'w', name: 'ok', used: 1, note: cred.access === 'QUOTA_REFRESHED_TOK' ? 'refreshed' : 'stale' }],
          source: 'active',
        }
      },
      async forwardRequest() {
        return new Response('{}')
      },
    }
    registryMod.registerOAuthAdapter(quotaRefreshAdapter)
    await store.modify(providerId, async () => ({
      type: 'oauth',
      access: 'QUOTA_STALE_TOK',
      refresh: 'QUOTA_STALE_REFRESH',
      expires: Date.now() - 10_000,
    }))
    configureOAuthHost(dataRoot, { sendEvent: () => {}, credentialStore: store })
    await initOAuthHost()
    try {
      await Promise.race([
        indexMod.refreshOAuthQuota({ providerId, force: true }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('refreshOAuthQuota hung — CredentialStore.modify deadlock?')), 5000),
        ),
      ])
      assert.equal(refreshCalls, 1, `expired credential must refresh once before readQuota, got ${refreshCalls}`)
      const snap = indexMod.getOAuthQuotas()[providerId]
      assert.ok(snap, 'quota snapshot must exist after the refresh')
      assert.equal(snap.status, 'ok', `snapshot status should be ok, got ${snap.status}`)
      assert.equal(snap.windows[0].note, 'refreshed', 'readQuota must receive the refreshed token')
      assert.ok(!JSON.stringify(snap).includes('QUOTA_REFRESHED_TOK'), 'refreshed token must not leak into the snapshot')
      pass('initOAuthHost wires refreshCredential through refreshInFlight with real createCredentialStore (no deadlock)')
    } finally {
      await store.delete(providerId)
      registryMod.unregisterOAuthAdapter(providerId)
    }
  }

  // Test A6: discoverProviderModels retries listModels once after a 401.
  //
  // Why: a token that looks fresh locally (expires in the future) can still be
  // rejected upstream; dropping the provider's model list instead of refreshing
  // and retrying made it vanish from the composer.
  {
    const indexMod = await import('./index.ts')
    const registryMod = await import('./registry.ts')
    const { OAuthCredentialExpiredError } = await import('./types.ts')
    const providerId = 'mock-models-401-provider'
    let refreshCalls = 0
    let listModelsCalls = 0
    let failAlways = false
    const adapter401 = {
      id: providerId,
      displayName: 'Mock 401 Provider',
      authKinds: ['pkce'],
      quotaSupport: 'unavailable',
      defaultApi: 'openai-completions',
      async login() {},
      async status() {
        return { signedIn: true, status: 'connected' }
      },
      async listModels(_ctx, cred) {
        listModelsCalls++
        if (failAlways || cred.access !== 'FRESH_401_TOK') {
          throw new OAuthCredentialExpiredError('401 from /models')
        }
        return [{ id: 'm-after-refresh', name: 'After Refresh', api: 'openai-completions' }]
      },
      async refresh(_ctx, cred) {
        refreshCalls++
        return await store.modify(providerId, async (cur) => ({
          ...cur,
          access: 'FRESH_401_TOK',
          expires: Date.now() + 3600_000,
        }))
      },
      async forwardRequest() {
        return new Response('{}')
      },
    }
    registryMod.registerOAuthAdapter(adapter401)
    indexMod.invalidateOAuthModelsCache(providerId)
    try {
      const cred401 = {
        type: 'oauth',
        access: 'STALE_401_TOK',
        refresh: 'STALE_401_REFRESH',
        expires: Date.now() + 3600_000,
      }
      await store.modify(providerId, async () => cred401)
      const discovered = await indexMod.discoverProviderModels(adapter401, cred401)
      assert.equal(listModelsCalls, 2, `listModels must be retried once, got ${listModelsCalls} calls`)
      assert.equal(refreshCalls, 1, `adapter.refresh must be called once, got ${refreshCalls}`)
      assert.deepEqual(discovered.models.map((m) => m.id), ['m-after-refresh'], 'the retry result must be returned')
      assert.ok(!JSON.stringify(discovered).includes('FRESH_401_TOK'), 'refreshed token must not leak into the model list')

      // Negative control: when the retry also 401s, refresh still runs only once.
      indexMod.invalidateOAuthModelsCache(providerId)
      failAlways = true
      refreshCalls = 0
      listModelsCalls = 0
      const failed = await indexMod.discoverProviderModels(adapter401, cred401, { forceRefresh: true })
      assert.equal(refreshCalls, 1, `a failing retry must not refresh a second time, got ${refreshCalls}`)
      assert.equal(listModelsCalls, 2, `a failing retry must stop after two listModels calls, got ${listModelsCalls}`)
      assert.deepEqual(failed.models, [], 'a double 401 yields an empty model list')
      pass('discoverProviderModels retries once after OAuthCredentialExpiredError by calling adapter.refresh')
    } finally {
      await store.delete(providerId)
      registryMod.unregisterOAuthAdapter(providerId)
      indexMod.invalidateOAuthModelsCache(providerId)
    }
  }

  // Test A7: fallback lists are never cached by discoverProviderModels.
  //
  // Why: pinning an offline fallback in the 5-minute cache delayed recovery;
  // the next call (without forceRefresh) must fetch the live catalog again.
  {
    const indexMod = await import('./index.ts')
    const registryMod = await import('./registry.ts')
    const { markFallbackModelList } = await import('./providers/shared.ts')
    const providerId = 'mock-fallback-cache-provider'
    let listModelsCalls = 0
    const adapterFb = {
      id: providerId,
      displayName: 'Mock Fallback Provider',
      authKinds: ['pkce'],
      quotaSupport: 'unavailable',
      defaultApi: 'openai-completions',
      async login() {},
      async status() { return { signedIn: true, status: 'connected' } },
      async listModels() {
        listModelsCalls++
        if (listModelsCalls === 1) {
          return markFallbackModelList([{ id: 'fallback-model', name: 'Fallback', api: 'openai-completions' }])
        }
        return [{ id: 'live-model', name: 'Live', api: 'openai-completions' }]
      },
      async forwardRequest() { return new Response('{}') },
    }
    registryMod.registerOAuthAdapter(adapterFb)
    indexMod.invalidateOAuthModelsCache(providerId)
    try {
      const credFb = { type: 'oauth', access: 'FB_TOK', refresh: 'FB_REFRESH', expires: Date.now() + 3600_000 }
      const first = await indexMod.discoverProviderModels(adapterFb, credFb)
      assert.equal(listModelsCalls, 1)
      assert.deepEqual(first.models.map((m) => m.id), ['fallback-model'], 'fallback returned immediately')
      const second = await indexMod.discoverProviderModels(adapterFb, credFb)
      assert.equal(listModelsCalls, 2, 'fallback must not be cached; call 2 must invoke listModels again')
      assert.deepEqual(second.models.map((m) => m.id), ['live-model'], 'recovered live catalog returned and cached')
      const third = await indexMod.discoverProviderModels(adapterFb, credFb)
      assert.equal(listModelsCalls, 2, 'live result is cached after recovery')
      assert.deepEqual(third.models.map((m) => m.id), ['live-model'])
      pass('discoverProviderModels does not cache fallback lists; next call recovers live catalog')
    } finally {
      await store.delete(providerId)
      registryMod.unregisterOAuthAdapter(providerId)
      indexMod.invalidateOAuthModelsCache(providerId)
    }
  }

  // Test B1–B9 (Wave 2): discovered-model cache + the model-management API.
  //
  // Why: the picker used to pay a `/models` round-trip on EVERY turn, and the
  // user could not add/hide/restore a subscription model at all. These assertions
  // pin (a) the 5-minute cache and its explicit invalidation, (b) that the four
  // host CRUD functions persist through `settings.json`, and (c) that
  // buildWorkerOAuthBridge() honours those overrides — a hidden model must leave
  // the bridge, an added one must appear in it, and a provider with nothing left
  // to offer must be omitted instead of registering an empty model list.
  {
    const indexMod = await import('./index.ts')
    const settingsStore = await import('../../settings/store.ts')
    const registryMod2 = await import('./registry.ts')
    settingsStore.setSettingsDataRoot(dataRoot)

    const mgmtProviderId = 'mock-models-provider'
    const mgmtTokens = ['SECRET_MODELS_TOKEN', 'SECRET_MODELS_REFRESH']
    const notifyOrder = []
    configureOAuthHost(dataRoot, {
      sendEvent: (payload) => {
        if (payload && typeof payload === 'object' && payload.type === 'oauth_providers_changed') notifyOrder.push('emit')
      },
      credentialStore: store,
    })
    ensureBuiltinOAuthAdaptersRegistered()

    let listModelsCalls = 0
    const mgmtAdapter = {
      id: mgmtProviderId,
      displayName: 'Mock Models Provider',
      authKinds: ['pkce'],
      quotaSupport: 'unavailable',
      defaultApi: 'openai-completions',
      async login() {},
      async status() {
        return { signedIn: true, status: 'connected' }
      },
      async listModels() {
        listModelsCalls++
        return [
          { id: 'model-a', name: 'Model A', api: 'openai-completions', reasoning: true, input: ['text'], contextWindow: 200000, maxTokens: 8192 },
          { id: 'model-b', name: 'Model B', api: 'openai-completions' },
          { id: 'model-c', name: 'Model C', api: 'openai-completions' },
        ]
      },
      async forwardRequest() {
        throw new Error('forwardRequest is not used by this block')
      },
    }
    const seedMgmtCredential = async () => {
      await store.modify(mgmtProviderId, async () => ({
        type: 'oauth',
        access: 'SECRET_MODELS_TOKEN',
        refresh: 'SECRET_MODELS_REFRESH',
        expires: Date.now() + 3600_000,
        accountLabel: 'models@example.com',
        plan: 'pro',
      }))
    }

    registryMod2.registerOAuthAdapter(mgmtAdapter)
    await seedMgmtCredential()

    try {
      // ── B1: TTL constant + cache reuse ──
      assert.equal(indexMod.OAUTH_MODELS_CACHE_TTL_MS, 5 * 60 * 1000, 'discovery cache TTL must be 5 minutes')
      indexMod.invalidateOAuthModelsCache(mgmtProviderId)
      listModelsCalls = 0
      const snap1 = await indexMod.listOAuthManagedModels(mgmtProviderId)
      const snap2 = await indexMod.listOAuthManagedModels(mgmtProviderId)
      assert.equal(listModelsCalls, 1, `two listings inside the TTL must share one /models call, got ${listModelsCalls}`)
      assert.equal(snap1.models.length, 3, 'the snapshot must list all discovered models')
      assert.equal(snap2.refreshedAt, snap1.refreshedAt, 'the cached snapshot must keep the original fetchedAt')
      assert.equal(snap1.discoveredCount, 3, 'discoveredCount must be 3')
      assert.equal(snap1.hiddenCount, 0, 'nothing is hidden yet')
      assert.equal(snap1.customCount, 0, 'nothing is custom yet')
      assert.equal(snap1.displayName, 'Mock Models Provider', 'snapshot carries the adapter displayName')
      assert.equal(snap1.defaultApi, 'openai-completions', 'snapshot carries the adapter defaultApi')

      // The bridge reuses the same cache: building it must not hit /models again.
      const bridgeWarm = await buildWorkerOAuthBridge()
      assert.ok(bridgeWarm, 'bridge must be defined while the provider is signed in')
      const warmProvider = bridgeWarm.providers.find((p) => p.id === mgmtProviderId)
      assert.ok(warmProvider, 'bridge must list the mock models provider')
      assert.equal(warmProvider.models.length, 3, 'bridge lists the discovered models')
      assert.equal(listModelsCalls, 1, `buildWorkerOAuthBridge() must reuse the cache, got ${listModelsCalls} /models calls`)
      pass('discoverProviderModels() caches discovered models for 5 minutes and buildWorkerOAuthBridge() reuses it')

      // ── B2: invalidateOAuthModelsCache(providerId) ──
      indexMod.invalidateOAuthModelsCache(mgmtProviderId)
      await indexMod.listOAuthManagedModels(mgmtProviderId)
      assert.equal(listModelsCalls, 2, `invalidateOAuthModelsCache(providerId) must force a new /models call, got ${listModelsCalls}`)

      // invalidateOAuthModelsCache() with no argument clears everything.
      indexMod.invalidateOAuthModelsCache()
      await indexMod.listOAuthManagedModels(mgmtProviderId)
      assert.equal(listModelsCalls, 3, `invalidateOAuthModelsCache() must clear the whole cache, got ${listModelsCalls}`)

      // An explicit refresh bypasses the cache without touching it first.
      await indexMod.listOAuthManagedModels(mgmtProviderId, { refresh: true })
      assert.equal(listModelsCalls, 4, `{ refresh: true } must bypass the cache, got ${listModelsCalls}`)
      pass('invalidateOAuthModelsCache() (one provider / all) and {refresh:true} each force one /models call')

      // ── B3: addOAuthCustomModel() persists + notifies in order ──
      notifyOrder.length = 0
      const overridesAfterAdd = indexMod.addOAuthCustomModel(
        mgmtProviderId,
        { id: 'custom-model', name: 'Custom Model', api: 'openai-responses', reasoning: true, contextWindow: 64000, maxTokens: 4096 },
        { beforeNotify: () => notifyOrder.push('invalidate') },
      )
      assert.deepEqual(notifyOrder, ['invalidate', 'emit'], `beforeNotify must run before the event, got ${JSON.stringify(notifyOrder)}`)
      assert.deepEqual(overridesAfterAdd.customModels.map((m) => m.id), ['custom-model'], 'custom model must be persisted')
      const persisted = settingsStore.getOAuthModelOverrides(mgmtProviderId)
      assert.ok(persisted && persisted.customModels && persisted.customModels.length === 1, 'overrides must land in settings.json')

      const snapAdd = await indexMod.listOAuthManagedModels(mgmtProviderId)
      const customRow = snapAdd.models.find((m) => m.id === 'custom-model')
      assert.ok(customRow, 'custom model must appear in the managed list')
      assert.equal(customRow.source, 'custom', 'custom model must be tagged as custom')
      assert.equal(customRow.hidden, false, 'custom model is visible')
      assert.equal(customRow.name, 'Custom Model', 'custom model keeps its display name')
      assert.equal(customRow.api, 'openai-responses', 'custom model keeps its api')
      assert.equal(snapAdd.customCount, 1, 'customCount must be 1')

      const bridgeCustom = await buildWorkerOAuthBridge()
      const customBridge = bridgeCustom.providers.find((p) => p.id === mgmtProviderId)
      assert.ok(customBridge.models.some((m) => m.id === 'custom-model'), 'the bridge must carry the custom model')
      assert.equal(customBridge.models.find((m) => m.id === 'custom-model').api, 'openai-responses', 'the bridge must keep the custom api')
      pass('addOAuthCustomModel() persists the model and buildWorkerOAuthBridge() exposes it')

      // ── B4: removeOAuthModel() hides a discovered model ──
      notifyOrder.length = 0
      const hideResult = indexMod.removeOAuthModel(mgmtProviderId, 'model-a', { beforeNotify: () => notifyOrder.push('invalidate') })
      assert.equal(hideResult.action, 'hidden_discovered', `removing a discovered model must hide it, got ${hideResult.action}`)
      assert.deepEqual(hideResult.overrides.hiddenModelIds, ['model-a'], 'hiddenModelIds must name the removed model')
      assert.deepEqual(notifyOrder, ['invalidate', 'emit'], 'remove must invalidate before emitting')

      const snapHidden = await indexMod.listOAuthManagedModels(mgmtProviderId)
      assert.equal(snapHidden.hiddenCount, 1, 'hiddenCount must be 1')
      const hiddenRow = snapHidden.models.find((m) => m.id === 'model-a')
      assert.ok(hiddenRow, 'a hidden discovered model stays in the managed list')
      assert.equal(hiddenRow.hidden, true, 'the row must be flagged hidden')
      assert.equal(hiddenRow.source, 'discovered', 'the hidden row keeps its discovered source')
      assert.equal(snapHidden.discoveredCount, 3, 'hiding does not change the discovered count')

      const bridgeHidden = await buildWorkerOAuthBridge()
      const hiddenBridge = bridgeHidden.providers.find((p) => p.id === mgmtProviderId)
      assert.ok(!hiddenBridge.models.some((m) => m.id === 'model-a'), 'a hidden model must NOT reach the worker bridge')
      assert.ok(hiddenBridge.models.some((m) => m.id === 'model-b'), 'the other discovered models stay in the bridge')
      pass('removeOAuthModel() hides a discovered model and drops it from the worker bridge')

      // ── B5: hide everything + drop the custom model ⇒ provider omitted ──
      indexMod.removeOAuthModel(mgmtProviderId, 'model-b')
      indexMod.removeOAuthModel(mgmtProviderId, 'model-c')
      const deleteResult = indexMod.removeOAuthModel(mgmtProviderId, 'custom-model')
      assert.equal(deleteResult.action, 'deleted_custom', `removing a custom model must delete it, got ${deleteResult.action}`)
      const snapEmpty = await indexMod.listOAuthManagedModels(mgmtProviderId)
      assert.equal(snapEmpty.hiddenCount, 3, 'all three discovered models are hidden')
      assert.equal(snapEmpty.customCount, 0, 'the custom model is gone')

      const bridgeEmpty = await buildWorkerOAuthBridge()
      assert.ok(bridgeEmpty, 'other signed-in providers keep the bridge alive')
      assert.ok(!bridgeEmpty.providers.some((p) => p.id === mgmtProviderId), 'a provider with no visible model must be omitted from the bridge')
      pass('removeOAuthModel() deletes a custom model and the emptied provider leaves the bridge')

      // ── B6: restoreOAuthModel() single + all ──
      const restoredOne = indexMod.restoreOAuthModel(mgmtProviderId, 'model-a')
      assert.deepEqual(restoredOne.hiddenModelIds, ['model-b', 'model-c'], 'restoring one id keeps the others hidden')
      const restoredAll = indexMod.restoreOAuthModel(mgmtProviderId)
      assert.equal(restoredAll.hiddenModelIds, undefined, 'restoring everything leaves no hidden list behind')
      const snapRestored = await indexMod.listOAuthManagedModels(mgmtProviderId)
      assert.equal(snapRestored.hiddenCount, 0, 'nothing is hidden after a full restore')
      const bridgeRestored = await buildWorkerOAuthBridge()
      const restoredBridge = bridgeRestored.providers.find((p) => p.id === mgmtProviderId)
      assert.ok(restoredBridge, 'the provider returns to the bridge after a full restore')
      assert.equal(restoredBridge.models.length, 3, 'all three discovered models are back')
      pass('restoreOAuthModel() restores one id and then the whole hidden set')

      // ── B7: validation is fail-closed, errors carry the offending id ──
      assert.throws(() => indexMod.addOAuthCustomModel(mgmtProviderId, { id: 'bad::id' }), /Invalid OAuth model id/, 'a "::" id must be rejected')
      assert.throws(() => indexMod.addOAuthCustomModel(mgmtProviderId, { id: '   ' }), /Invalid OAuth model id/, 'a blank id must be rejected')
      assert.throws(() => indexMod.removeOAuthModel(mgmtProviderId, 'a::b'), /Invalid OAuth model id/, 'a "::" model id must be rejected')
      assert.throws(() => indexMod.restoreOAuthModel(mgmtProviderId, 'a::b'), /Invalid OAuth model id/, 'restore validates its id too')
      assert.throws(() => indexMod.addOAuthCustomModel('no-such-provider', { id: 'x' }), /Unknown OAuth provider/, 'an unknown provider must be rejected')

      const signedOutId = 'mock-signed-out-provider'
      registryMod2.registerOAuthAdapter({ ...mgmtAdapter, id: signedOutId, displayName: 'Mock Signed Out' })
      await store.delete(signedOutId)
      await assert.rejects(() => indexMod.listOAuthManagedModels(signedOutId), /Not signed in to Mock Signed Out/, 'listing a signed-out provider must reject')
      await assert.rejects(() => indexMod.listOAuthManagedModels('no-such-provider'), /Unknown OAuth provider/, 'listing an unknown provider must reject')
      registryMod2.unregisterOAuthAdapter(signedOutId)
      pass('model management validates ids/providers and rejects signed-out providers')

      // ── B8: no token ever reaches the snapshot ──
      const snapshotJson = JSON.stringify(await indexMod.listOAuthManagedModels(mgmtProviderId, { refresh: true }))
      for (const token of mgmtTokens) {
        assert(!snapshotJson.includes(token), `managed-model snapshot must NOT contain ${token}`)
      }
      const bridgeJson2 = JSON.stringify(await buildWorkerOAuthBridge())
      for (const token of mgmtTokens) {
        assert(!bridgeJson2.includes(token), `bridge must NOT contain ${token}`)
      }
      pass('listOAuthManagedModels() + buildWorkerOAuthBridge() stay token-free')

      // ── B9: logout drops the cache entry (next discovery asks again) ──
      await logoutOAuthProvider(mgmtProviderId)
      await seedMgmtCredential()
      const callsBeforeLogoutProbe = listModelsCalls
      await indexMod.listOAuthManagedModels(mgmtProviderId)
      assert.equal(listModelsCalls, callsBeforeLogoutProbe + 1, 'logoutOAuthProvider() must invalidate the discovered-model cache')
      pass('logoutOAuthProvider() invalidates the discovered-model cache')
    } finally {
      settingsStore.setOAuthModelOverrides(mgmtProviderId, undefined)
      await store.delete(mgmtProviderId)
      registryMod2.unregisterOAuthAdapter(mgmtProviderId)
      configureOAuthHost(dataRoot, { sendEvent: () => {}, credentialStore: store })
      ensureBuiltinOAuthAdaptersRegistered()
    }
  }

  // Step 9b: syncDiscoveredOAuthModels live FatiaoAI catalog sync.
  //
  // Why: a background public-catalog refresh must update the composer/worker
  // model list instantly when signed in — same list is a no-op, a changed
  // list invalidates ModelRuntime once and is served from cache next bridge.
  {
    const indexMod = await import('./index.ts')
    const registryModSync = await import('./registry.ts')
    assert.equal(typeof indexMod.syncDiscoveredOAuthModels, 'function', 'index must export syncDiscoveredOAuthModels')
    assert.equal(indexMod.OAUTH_MODELS_CACHE_TTL_MS, 5 * 60 * 1000, 'discovery cache TTL stays 5 minutes')
    const initialModels = [
      { id: 'fatiao-live-a', name: 'Fatiao Live A', api: 'openai-completions', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 8192 },
    ]
    const updatedModels = [
      ...initialModels.map((m) => ({ ...m, input: [...m.input] })),
      { id: 'fatiao-live-b', name: 'Fatiao Live B Renamed', api: 'openai-completions', reasoning: false, input: ['text', 'image'], contextWindow: 200000, maxTokens: 16384 },
    ]
    let syncListCalls = 0
    const syncAdapter = {
      id: 'fatiaoai-oauth',
      displayName: 'FatiaoAI',
      authKinds: ['email_password'],
      quotaSupport: 'active',
      defaultApi: 'openai-completions',
      async login() {},
      async status() { return { signedIn: true, status: 'connected' } },
      async listModels() {
        syncListCalls++
        return initialModels.map((m) => ({ ...m, input: [...m.input] }))
      },
      async forwardRequest() { return new Response('{}') },
    }
    configureOAuthHost(dataRoot, { sendEvent: () => {}, credentialStore: store })
    await initOAuthHost()
    indexMod.invalidateOAuthModelsCache('fatiaoai-oauth')
    registryModSync.registerOAuthAdapter(syncAdapter)
    await store.modify('fatiaoai-oauth', async () => ({
      type: 'oauth', access: 'SYNC_TOK', refresh: 'SYNC_REFRESH', expires: Date.now() + 3600_000, accountLabel: 'sync@example.com',
    }))
    let invalidatorCalls = 0
    setOAuthRuntimeInvalidator(() => { invalidatorCalls++ })
    try {
      const bridgeBefore = await buildWorkerOAuthBridge()
      assert.ok(bridgeBefore, 'bridge defined before sync')
      const beforeProvider = bridgeBefore.providers.find((p) => p.id === 'fatiaoai-oauth')
      assert.ok(beforeProvider, 'fatiaoai-oauth in bridge before sync')
      assert.deepEqual(beforeProvider.models.map((m) => m.id), ['fatiao-live-a'])
      assert.equal(syncListCalls, 1, 'initial bridge must discover once')

      const same = indexMod.syncDiscoveredOAuthModels('fatiaoai-oauth', initialModels.map((m) => ({ ...m, input: [...m.input] })))
      assert.deepEqual(same, { changed: false }, 'same model list after bridge must be unchanged')
      assert.equal(invalidatorCalls, 0, 'same list must NOT call runtime invalidator')

      assert.deepEqual(indexMod.syncDiscoveredOAuthModels('', updatedModels), { changed: false })
      assert.deepEqual(indexMod.syncDiscoveredOAuthModels('fatiaoai-oauth', []), { changed: false })
      assert.equal(invalidatorCalls, 0, 'empty sync must NOT call runtime invalidator')

      const changed = indexMod.syncDiscoveredOAuthModels('fatiaoai-oauth', updatedModels)
      assert.deepEqual(changed, { changed: true }, 'added/renamed model must report changed')
      assert.equal(invalidatorCalls, 1, 'changed list must call runtime invalidator exactly once')

      const again = indexMod.syncDiscoveredOAuthModels('fatiaoai-oauth', updatedModels.map((m) => ({ ...m, input: [...m.input] })))
      assert.deepEqual(again, { changed: false }, 're-syncing the now-applied list is unchanged')
      assert.equal(invalidatorCalls, 1)

      const bridgeAfter = await buildWorkerOAuthBridge()
      assert.ok(bridgeAfter, 'bridge defined after sync')
      const afterProvider = bridgeAfter.providers.find((p) => p.id === 'fatiaoai-oauth')
      assert.ok(afterProvider, 'fatiaoai-oauth in bridge after sync')
      assert.deepEqual(afterProvider.models.map((m) => m.id), ['fatiao-live-a', 'fatiao-live-b'], 'bridge must expose newly synced model')
      assert.equal(syncListCalls, 1, 'bridge after sync must reuse synced cache without hitting network again')
      pass('syncDiscoveredOAuthModels: same list no-op, changed list invalidates runtime and updates cache/bridge without network')
    } finally {
      setOAuthRuntimeInvalidator(undefined)
      await store.delete('fatiaoai-oauth')
      registryModSync.unregisterOAuthAdapter('fatiaoai-oauth')
      ensureBuiltinOAuthAdaptersRegistered()
      indexMod.invalidateOAuthModelsCache('fatiaoai-oauth')
    }
  }

  // Step 9c (Wave 2): sessionId header propagation + dispose fan-out.
  // The gateway routes ACP traffic by the `x-fatiao-session-id` header, so
  // both worker seats must stamp it, and session deletion must reach the
  // adapter's per-session teardown (the isolated `agy acp` subprocess).
  {
    const registryMod3 = await import('./registry.ts')
    const indexMod2 = await import('./index.ts')
    const sessionAdapter = {
      id: 'mock-session-provider',
      displayName: 'Mock Session Provider',
      authKinds: ['cli_bridge'],
      quotaSupport: 'unavailable',
      defaultApi: 'openai-completions',
      disposedSessions: [],
      disposeCalls: 0,
      async login() {},
      async status() {
        return { signedIn: true, status: 'connected' }
      },
      async listModels() {
        return [{ id: 'session-model', name: 'Session Model', api: 'openai-completions' }]
      },
      async forwardRequest() {
        return new Response('{}')
      },
      async disposeSession(sessionId) {
        this.disposedSessions.push(sessionId)
      },
      dispose() {
        this.disposeCalls++
      },
    }
    registryMod3.registerOAuthAdapter(sessionAdapter)
    try {
      await store.modify('mock-session-provider', async () => ({
        type: 'oauth',
        access: 'SECRET_SESSION_TOKEN',
        expires: Date.now() + 3600_000,
        accountLabel: 'session@example.com',
      }))
      const sessionBridge = await buildWorkerOAuthBridge()
      assert.ok(sessionBridge, 'bridge must be defined for the session provider')
      const fakeRuntime2 = {
        registeredProviders: [],
        registeredKeys: new Map(),
        registerProvider(id, cfg) {
          this.registeredProviders.push({ id, cfg })
        },
        async setRuntimeApiKey(id, key) {
          this.registeredKeys.set(id, key)
        },
      }
      // Negative control first: no sessionId => no `headers` field at all.
      const noHeaderRuntime = {
        registeredProviders: [],
        registeredKeys: new Map(),
        registerProvider(id, cfg) {
          this.registeredProviders.push({ id, cfg })
        },
        async setRuntimeApiKey(id, key) {
          this.registeredKeys.set(id, key)
        },
      }
      await registerOAuthProvidersInRuntime(noHeaderRuntime, sessionBridge)
      const bare = noHeaderRuntime.registeredProviders.find((r) => r.id === 'mock-session-provider')
      assert.ok(bare, 'provider must register without a sessionId too')
      assert.ok(!('headers' in bare.cfg), 'without sessionId the cfg must NOT carry a headers field')

      await registerOAuthProvidersInRuntime(fakeRuntime2, sessionBridge, { sessionId: 'sess-xyz' })
      const stamped = fakeRuntime2.registeredProviders.find((r) => r.id === 'mock-session-provider')
      assert.ok(stamped, 'session provider must register with a sessionId')
      assert.deepEqual(stamped.cfg.headers, { 'x-fatiao-session-id': 'sess-xyz' }, 'sessionId must ride as the x-fatiao-session-id header')
      // The header is stamped on EVERY provider in the bridge, built-ins included.
      for (const reg of fakeRuntime2.registeredProviders) {
        assert.deepEqual(reg.cfg.headers, { 'x-fatiao-session-id': 'sess-xyz' }, `${reg.id} must carry the session header`)
      }

      assert.equal(typeof indexMod2.disposeOAuthSession, 'function', 'index must export disposeOAuthSession')
      await disposeOAuthSession('sess-xyz')
      assert.deepEqual(sessionAdapter.disposedSessions, ['sess-xyz'], 'disposeOAuthSession must reach the adapter')
      await disposeOAuthSession('')
      assert.deepEqual(sessionAdapter.disposedSessions, ['sess-xyz'], 'empty session id must be a no-op')

      disposeOAuthHost()
      // dispose is fire-and-forget (void Promise.resolve(...).catch) — give the
      // microtask queue a tick before asserting.
      await new Promise((r) => setTimeout(r, 0))
      assert.equal(sessionAdapter.disposeCalls, 1, 'disposeOAuthHost must invoke adapter dispose')
      pass('registerOAuthProvidersInRuntime stamps x-fatiao-session-id; disposeOAuthSession/disposeOAuthHost fan out')
    } finally {
      await store.delete('mock-session-provider')
      registryMod3.unregisterOAuthAdapter('mock-session-provider')
      // Step 10 below calls disposeOAuthHost() again + closes the server; the
      // registry is already cleared, so re-configure a bare host so that call
      // stays a clean no-op (configure re-registers built-ins only).
      configureOAuthHost(dataRoot, { sendEvent: () => {}, credentialStore: store })
    }
  }

  // Test A8: discoverProviderModels gives refresh and listModels independent
  // phase signals and still honors opts.signal cancellation.
  //
  // Why: refresh + /models are sequential cross-region HTTPS calls; sharing one
  // 8s budget aborted /models mid-flight and silently fell back to static
  // models. Each phase must get its own signal, linked to opts.signal.
  {
    const indexMod = await import('./index.ts')
    const registryMod = await import('./registry.ts')
    const providerId = 'mock-phase-timeout-provider'
    const seen = { refresh: [], listModels: [] }
    let refreshCalls = 0
    let listModelsCalls = 0
    const adapter = {
      id: providerId,
      displayName: 'Mock Phase Provider',
      authKinds: ['pkce'],
      quotaSupport: 'unavailable',
      defaultApi: 'openai-completions',
      async login() {},
      async status() { return { signedIn: true, status: 'connected' } },
      needsRefresh: () => true,
      async refresh(ctx, cred) {
        refreshCalls++
        seen.refresh.push(ctx.signal)
        await new Promise((r) => setTimeout(r, 20))
        return { ...cred, access: 'PHASE_REFRESHED_TOK', expires: Date.now() + 3600_000 }
      },
      async listModels(ctx) {
        listModelsCalls++
        seen.listModels.push(ctx.signal)
        return [{ id: `phase-model-${listModelsCalls}`, name: 'Phase Model', api: 'openai-completions' }]
      },
      async forwardRequest() { return new Response('{}') },
    }
    registryMod.registerOAuthAdapter(adapter)
    indexMod.invalidateOAuthModelsCache(providerId)
    try {
      const cred = { type: 'oauth', access: 'PHASE_STALE_TOK', refresh: 'PHASE_REFRESH', expires: Date.now() - 10_000 }
      const discovered = await indexMod.discoverProviderModels(adapter, cred, { forceRefresh: true })
      assert.equal(refreshCalls, 1, `refresh should run once, got ${refreshCalls}`)
      assert.equal(listModelsCalls, 1, `listModels should run once, got ${listModelsCalls}`)
      assert.ok(seen.refresh[0] instanceof AbortSignal, 'refresh must receive an AbortSignal')
      assert.ok(seen.listModels[0] instanceof AbortSignal, 'listModels must receive an AbortSignal')
      assert.notStrictEqual(seen.refresh[0], seen.listModels[0], 'refresh and listModels must not share one phase signal')
      assert.equal(seen.refresh[0].aborted, false, 'refresh phase signal must not stay aborted after success')
      assert.equal(seen.listModels[0].aborted, false, 'listModels phase signal must not stay aborted after success')
      assert.deepEqual(discovered.models.map((m) => m.id), ['phase-model-1'])

      // Parent cancellation must abort an in-flight listModels phase promptly.
      indexMod.invalidateOAuthModelsCache(providerId)
      let waitingSignal
      let listModelsAborted = false
      const hangingAdapter = {
        ...adapter,
        needsRefresh: () => false,
        async listModels(ctx) {
          waitingSignal = ctx.signal
          return await new Promise((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => {
              listModelsAborted = true
              reject(ctx.signal.reason ?? new Error('aborted'))
            }, { once: true })
          })
        },
      }
      const ctrl = new AbortController()
      const pending = indexMod.discoverProviderModels(
        hangingAdapter,
        { type: 'oauth', access: 'PHASE_TOK', expires: Date.now() + 3600_000 },
        { forceRefresh: true, signal: ctrl.signal },
      )
      await new Promise((r) => setTimeout(r, 10))
      ctrl.abort()
      const abortedResult = await Promise.race([
        pending,
        new Promise((_, reject) => setTimeout(() => reject(new Error('discoverProviderModels did not honor opts.signal abort')), 1000)),
      ])
      assert.equal(listModelsAborted, true, 'listModels must observe the parent abort through its phase signal')
      assert.ok(waitingSignal?.aborted, 'phase signal must be aborted when opts.signal aborts')
      assert.deepEqual(abortedResult.models, [], 'aborted discovery returns an empty model list')
      pass('discoverProviderModels gives each network phase its own signal and honors opts.signal abort')
    } finally {
      registryMod.unregisterOAuthAdapter(providerId)
      indexMod.invalidateOAuthModelsCache(providerId)
    }
  }

  // Step 9d (Wave 2 Lane E integration): omp-pass builtin registration, the
  // sharing host wrappers used by ipc.ts, and the ChatGPT passive downgrade
  // observer wiring across initOAuthHost()/disposeOAuthHost().
  {
    const indexModWire = await import('./index.ts')
    const registryModWire = await import('./registry.ts')
    const settingsStoreWire = await import('../../settings/store.ts')
    settingsStoreWire.setSettingsDataRoot(dataRoot)

    assert.equal(typeof indexModWire.sharingSetProviderLimits, 'function', 'index must export sharingSetProviderLimits')
    assert.equal(typeof indexModWire.sharingRecheckChatgptDowngrade, 'function', 'index must export sharingRecheckChatgptDowngrade')
    assert.ok(registryModWire.getOAuthAdapter('omp-pass'), 'omp-pass must be registered as a builtin adapter')

    configureOAuthHost(dataRoot, { sendEvent: () => {}, credentialStore: store })
    ensureBuiltinOAuthAdaptersRegistered()
    await initOAuthHost()
    let chatgptAdapterRef = null
    try {
      const limitsSnap = await indexModWire.sharingSetProviderLimits({ providerId: 'omp-pass', maxConcurrency: 2, maxRpm: 10 })
      const ompRow = limitsSnap.providers.find((p) => p.providerId === 'omp-pass')
      assert.equal(ompRow?.maxConcurrency, 2, 'sharingSetProviderLimits must persist omp-pass maxConcurrency')
      assert.equal(ompRow?.maxRpm, 10, 'sharingSetProviderLimits must persist omp-pass maxRpm')
      await assert.rejects(
        () => indexModWire.sharingRecheckChatgptDowngrade(),
        /ChatGPT is not signed in/,
        'sharingRecheckChatgptDowngrade must probe through the host and reject when ChatGPT is signed out',
      )

      settingsStoreWire.setSharingSettings({ enabled: false, providerLimits: {} })
      await store.modify('chatgpt-api', async () => ({
        type: 'oauth',
        access: 'CHATGPT_PASSIVE_TOK',
        refresh: 'CHATGPT_PASSIVE_REFRESH',
        expires: Date.now() + 3600_000,
        accountLabel: 'chatgpt@example.com',
      }))
      const chatgptAdapter = registryModWire.getOAuthAdapter('chatgpt-api')
      assert.ok(chatgptAdapter, 'chatgpt-api adapter must be registered')
      chatgptAdapterRef = chatgptAdapter
      const cred = await store.read('chatgpt-api')
      const probeReq = {
        method: 'POST',
        path: '/responses',
        search: '',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'gpt-6.3-astra', input: [] })),
      }
      const originalFetchObs = globalThis.fetch
      const downgradeBody = 'data: {"type":"response.completed","response":{"model":"gpt-5.4-mini","usage":{"input_tokens":1,"output_tokens":1}}}\n\n'
      globalThis.fetch = async (url) => {
        if (String(url).includes('/codex/responses')) {
          return new Response(downgradeBody, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        }
        throw new Error('Simulated network failure in observer selfcheck')
      }
      try {
        const observedRes = await chatgptAdapter.forwardRequest(
          {
            dataRoot,
            signal: AbortSignal.timeout(5000),
            getCredential: async () => cred,
            forceRefresh: async () => cred,
            onResponse: async () => {},
          },
          probeReq,
        )
        // Drain the inspected SSE stream so the passive downgrade flush runs.
        await observedRes.text()
        let observedDowngrade = null
        for (let i = 0; i < 100; i++) {
          const sharing = settingsStoreWire.getSharingSettings()
          if (sharing.chatgptDowngrade?.downgraded === true) { observedDowngrade = sharing; break }
          await new Promise((r) => setTimeout(r, 10))
        }
        assert.ok(observedDowngrade, 'initOAuthHost must route passive ChatGPT downgrade observations into the sharing manager')
        assert.equal(observedDowngrade.chatgptDowngrade.downgraded, true, 'downgrade flag must be persisted')
        assert.notEqual(observedDowngrade.pausedProviders?.['chatgpt-api'], true, 'passive downgrade keeps chatgpt-api switch ON (not hard-paused)')

        await disposeOAuthHost()
        settingsStoreWire.setSharingSettings({ chatgptDowngrade: undefined })
        const afterDisposeRes = await chatgptAdapterRef.forwardRequest(
          {
            dataRoot,
            signal: AbortSignal.timeout(5000),
            getCredential: async () => cred,
            forceRefresh: async () => cred,
            onResponse: async () => {},
          },
          probeReq,
        )
        await afterDisposeRes.text().catch(() => {})
        await new Promise((r) => setTimeout(r, 50))
        const sharingAfterDispose = settingsStoreWire.getSharingSettings()
        assert.notEqual(sharingAfterDispose.chatgptDowngrade?.downgraded, true, 'disposeOAuthHost must clear the ChatGPT downgrade observer')
      } finally {
        globalThis.fetch = originalFetchObs
      }
      pass('omp-pass builtin + sharing host wrappers + ChatGPT downgrade observer lifecycle wired')
    } finally {
      await store.delete('chatgpt-api')
      if (chatgptAdapterRef) {
        // disposeOAuthHost cleared the registry; restore builtins for Step 10.
        configureOAuthHost(dataRoot, { sendEvent: () => {}, credentialStore: store })
      }
    }
  }

  // Step 9e (Wave 2 host wiring): host gateway in-flight count and protocol
  // config version bumps invalidate the discovered-model cache (#58/#60).
  {
    const indexModE = await import('./index.ts')
    const registryModE = await import('./registry.ts')
    const chatgptSiwcModE = await import('./providers/chatgptSiwc.ts')
    const settingsStoreE = await import('../../settings/store.ts')
    settingsStoreE.setSettingsDataRoot(dataRoot)
    settingsStoreE.setSharingSettings({ enabled: false, providerLimits: {} })
    configureOAuthHost(dataRoot, { sendEvent: () => {}, credentialStore: store })
    await initOAuthHost()
    const gw = ensureOAuthGateway()
    const info = getOAuthGatewayInfo()
    assert.ok(gw, 'ensureOAuthGateway() must return the initialized gateway after initOAuthHost()')
    assert.ok(info, 'getOAuthGatewayInfo() must return gateway info after initOAuthHost()')
    assert.strictEqual(info.baseUrl, gw.baseUrl, 'gateway info baseUrl matches the host gateway')
    assert.strictEqual(info.bearer, gw.bearer, 'gateway info bearer matches the host gateway')

    let releaseWiringGate
    const wiringGate = new Promise((resolve) => { releaseWiringGate = resolve })
    const wiringProviderId = 'mock-wiring-inflight'
    const wiringAdapter = {
      id: wiringProviderId,
      displayName: 'Mock Wiring Inflight',
      authKinds: ['pkce'],
      quotaSupport: 'active',
      defaultApi: 'openai-responses',
      async login() {},
      async status() { return { signedIn: true, status: 'connected' } },
      async listModels() { return [] },
      async forwardRequest() {
        const enc = new TextEncoder()
        let sentSecond = false
        const body = new ReadableStream({
          start(controller) { controller.enqueue(enc.encode('data: first\n\n')) },
          async pull(controller) {
            if (sentSecond) return
            sentSecond = true
            await wiringGate
            try {
              controller.enqueue(enc.encode('data: second\n\n'))
              controller.close()
            } catch {}
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    }
    registryModE.registerOAuthAdapter(wiringAdapter)
    await store.modify(wiringProviderId, async () => ({
      type: 'oauth',
      access: 'WIRING_INFLIGHT_TOK',
      refresh: 'WIRING_INFLIGHT_REF',
      expires: Date.now() + 3600_000,
    }))
    try {
      assert.strictEqual(gw.getInFlightCount(wiringProviderId), 0, 'host gateway in-flight count starts at 0')
      const url = `${info.baseUrl}/${encodeURIComponent(wiringProviderId)}/v1/chat/completions`
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${info.bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ stream: true }),
      })
      assert.strictEqual(res.status, 200, 'host gateway forwards the streaming request')
      assert.strictEqual(
        ensureOAuthGateway()?.getInFlightCount(wiringProviderId),
        1,
        'ensureOAuthGateway().getInFlightCount sees active host-gateway request',
      )
      const reader = res.body.getReader()
      await reader.read()
      releaseWiringGate()
      let done = false
      while (!done) {
        const next = await reader.read()
        if (next.done) done = true
      }
      for (let i = 0; i < 100 && gw.getInFlightCount(wiringProviderId) !== 0; i++) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.strictEqual(gw.getInFlightCount(wiringProviderId), 0, 'host gateway in-flight count returns to 0 after stream completes')
      pass('getOAuthGatewayInfo + ensureOAuthGateway()?.getInFlightCount() works end-to-end')
    } finally {
      releaseWiringGate?.()
      await store.delete(wiringProviderId)
      registryModE.unregisterOAuthAdapter(wiringProviderId)
    }

    const mgr = indexModE.getSharingManager()
    assert.ok(mgr, 'initOAuthHost() must initialize the sharing manager')
    const originalChatgptAdapter = registryModE.getOAuthAdapter('chatgpt-api')
    let chatgptListCalls = 0
    const mockChatgptAdapter = {
      id: 'chatgpt-api',
      displayName: 'Mock GPT Host',
      authKinds: ['pkce'],
      quotaSupport: 'active',
      defaultApi: 'openai-responses',
      async login() {},
      async status() { return { signedIn: true, status: 'connected' } },
      async listModels() {
        chatgptListCalls++
        return [{ id: `mock-gpt-v${chatgptListCalls}`, name: 'Mock GPT', api: 'openai-responses' }]
      },
      async forwardRequest() { return new Response('{}') },
    }
    const originalCodexVersion = chatgptSiwcModE.getCodexProtocolVersion()
    registryModE.registerOAuthAdapter(mockChatgptAdapter)
    indexModE.invalidateOAuthModelsCache('chatgpt-api')
    try {
      const cred = {
        type: 'oauth',
        access: 'CHATGPT_WIRING_TOK',
        refresh: 'CHATGPT_WIRING_REF',
        expires: Date.now() + 3600_000,
      }
      await indexModE.discoverProviderModels(mockChatgptAdapter, cred)
      assert.strictEqual(chatgptListCalls, 1, 'initial discovery hits listModels')
      await indexModE.discoverProviderModels(mockChatgptAdapter, cred)
      assert.strictEqual(chatgptListCalls, 1, 'second discovery is served from cache')

      await mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.welcome',
        protocol_config: { codex_client_version: '99.99.99' },
      }))
      assert.strictEqual(chatgptSiwcModE.getCodexProtocolVersion(), '99.99.99', 'protocol_config updates the codex version')
      await indexModE.discoverProviderModels(mockChatgptAdapter, cred)
      assert.strictEqual(chatgptListCalls, 2, 'codex protocol version bump invalidates chatgpt-api discovered-model cache')

      await mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.welcome',
        protocol_config: { codex_client_version: '99.99.99' },
      }))
      await indexModE.discoverProviderModels(mockChatgptAdapter, cred)
      assert.strictEqual(chatgptListCalls, 2, 'unchanged protocol_config must not invalidate the cache again')
      pass('onProtocolConfig version bump invalidates discovered-model cache for chatgpt-api')
    } finally {
      chatgptSiwcModE.setCodexProtocolVersion(originalCodexVersion)
      if (originalChatgptAdapter) registryModE.registerOAuthAdapter(originalChatgptAdapter)
      else registryModE.unregisterOAuthAdapter('chatgpt-api')
      indexModE.invalidateOAuthModelsCache('chatgpt-api')
    }

    // Grok protocol_config runtime version bump updates getGrokClientVersion and
    // invalidates the grok-oauth discovered-model cache (#65).
    const grokModE = await import('./providers/grok.ts')
    const originalGrokAdapter = registryModE.getOAuthAdapter('grok-oauth')
    const originalGrokVersion = grokModE.getGrokClientVersion()
    let grokListCalls = 0
    const mockGrokAdapter = {
      id: 'grok-oauth',
      displayName: 'Mock Grok Host',
      authKinds: ['device_code'],
      quotaSupport: 'hybrid',
      defaultApi: 'openai-responses',
      async login() {},
      async status() { return { signedIn: true, status: 'connected' } },
      async listModels() {
        grokListCalls++
        return [{ id: `mock-grok-v${grokListCalls}`, name: 'Mock Grok', api: 'openai-responses' }]
      },
      async forwardRequest() { return new Response('{}') },
    }
    registryModE.registerOAuthAdapter(mockGrokAdapter)
    indexModE.invalidateOAuthModelsCache('grok-oauth')
    try {
      const grokCred = {
        type: 'oauth',
        access: 'GROK_WIRING_TOK',
        refresh: 'GROK_WIRING_REF',
        expires: Date.now() + 3600_000,
      }
      await indexModE.discoverProviderModels(mockGrokAdapter, grokCred)
      assert.strictEqual(grokListCalls, 1, 'initial grok discovery hits listModels')
      await indexModE.discoverProviderModels(mockGrokAdapter, grokCred)
      assert.strictEqual(grokListCalls, 1, 'second grok discovery is served from cache')

      await mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.welcome',
        protocol_config: { grok_client_version: '99.0.0' },
      }))
      assert.strictEqual(grokModE.getGrokClientVersion(), '99.0.0', 'protocol_config updates the grok client version')
      assert.strictEqual(grokModE.grokCliHeaders()['User-Agent'], 'grok-cli/99.0.0', 'grok headers reflect runtime version')
      await indexModE.discoverProviderModels(mockGrokAdapter, grokCred)
      assert.strictEqual(grokListCalls, 2, 'grok protocol version bump invalidates grok-oauth discovered-model cache')

      await mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.welcome',
        protocol_config: { grok_client_version: '99.0.0' },
      }))
      await indexModE.discoverProviderModels(mockGrokAdapter, grokCred)
      assert.strictEqual(grokListCalls, 2, 'unchanged grok protocol_config must not invalidate the cache again')
      pass('onProtocolConfig grokClientVersion updates version and invalidates grok-oauth discovered-model cache')
    } finally {
      grokModE.setGrokClientVersion(originalGrokVersion)
      if (originalGrokAdapter) registryModE.registerOAuthAdapter(originalGrokAdapter)
      else registryModE.unregisterOAuthAdapter('grok-oauth')
      indexModE.invalidateOAuthModelsCache('grok-oauth')
    }
  }

  // Step 9f (Lane 2A host wiring): gateway downgrade lockout, unconditional
  // 72h auto-probe scheduler, downgrade transition notifications, and the
  // exported lockout descriptor.
  {
    const indexModHost = await import('./index.ts')
    const registryModHost = await import('./registry.ts')
    const settingsStoreHost = await import('../../settings/store.ts')
    settingsStoreHost.setSettingsDataRoot(dataRoot)

    await disposeOAuthHost()
    const events = []
    const sendEvent = (payload) => { events.push(payload) }
    const downgradeMessage = 'E_CHATGPT_DOWNGRADED: ChatGPT account is currently downgraded; sharing and local use are paused until recovered.'

    try {
      // 9f-1: gateway lockout when downgraded + health stays reachable + clearing restores forwarding.
      let chatgptForwardCalls = 0
      const gatewayChatgptAdapter = {
        id: 'chatgpt-api',
        displayName: 'Mock GPT Gateway',
        authKinds: ['pkce'],
        quotaSupport: 'active',
        defaultApi: 'openai-responses',
        async login() {},
        async status() { return { signedIn: true, status: 'connected' } },
        async listModels() { return [{ id: 'gpt-6.3-astra', name: 'GPT Astra', api: 'openai-responses' }] },
        async forwardRequest() {
          chatgptForwardCalls++
          return Response.json({ ok: true })
        },
      }
      registryModHost.registerOAuthAdapter(gatewayChatgptAdapter)
      await store.modify('chatgpt-api', async () => ({
        type: 'oauth',
        access: 'CHATGPT_HOST_WIRING_TOK',
        refresh: 'CHATGPT_HOST_WIRING_REF',
        expires: Date.now() + 3600_000,
        accountLabel: 'wiring-chatgpt@example.com',
      }))
      settingsStoreHost.setSharingSettings({
        enabled: false,
        pausedProviders: {},
        providerLimits: {},
        chatgptDowngrade: { downgraded: true, requestedModel: 'gpt-6.3-astra', reason: 'probe_candy_wrong_answer' },
      })
      configureOAuthHost(dataRoot, { sendEvent, credentialStore: store })
      await initOAuthHost()

      const gwInfo = getOAuthGatewayInfo()
      assert.ok(gwInfo, 'gateway must be initialized for downgrade lockout check')
      const lockedRes = await fetch(`${gwInfo.baseUrl}/chatgpt-api/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gwInfo.bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6.3-astra' }),
      })
      assert.equal(lockedRes.status, 403, `downgraded chatgpt-api forward must return 403, got ${lockedRes.status}`)
      const lockedJson = await lockedRes.json()
      assert.equal(lockedJson?.error?.code, 'E_CHATGPT_DOWNGRADED', '403 body must carry error.code E_CHATGPT_DOWNGRADED')
      assert.equal(chatgptForwardCalls, 0, 'downgraded gateway request must not invoke adapter.forwardRequest')

      const healthRes = await fetch(`${gwInfo.baseUrl}/chatgpt-api/_fatiao-ai/health`, {
        headers: { Authorization: `Bearer ${gwInfo.bearer}` },
      })
      assert.equal(healthRes.status, 200, `health check must remain 200 while downgraded, got ${healthRes.status}`)
      await healthRes.text()

      settingsStoreHost.setSharingSettings({ chatgptDowngrade: undefined })
      const allowedRes = await fetch(`${gwInfo.baseUrl}/chatgpt-api/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gwInfo.bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6.3-astra' }),
      })
      assert.equal(allowedRes.status, 200, `clearing chatgptDowngrade must allow forwarding, got ${allowedRes.status}`)
      await allowedRes.text()
      assert.equal(chatgptForwardCalls, 1, 'healthy gateway request must invoke adapter.forwardRequest once')
      pass('gateway blocks downgraded chatgpt-api with 403 E_CHATGPT_DOWNGRADED while health stays 200 and clearing restores forwarding')

      // 9f-2: initOAuthHost always arms the 72h auto-probe scheduler with sharing disabled.
      await disposeOAuthHost()
      settingsStoreHost.setSharingSettings({
        enabled: false,
        pausedProviders: {},
        providerLimits: {},
        chatgptDowngrade: undefined,
      })
      configureOAuthHost(dataRoot, { sendEvent, credentialStore: store })
      await initOAuthHost()
      const schedulerMgr = indexModHost.getSharingManager()
      assert.ok(schedulerMgr, 'initOAuthHost() must initialize the sharing manager')
      const nextDelayMs = schedulerMgr.getNextChatgptAutoProbeDelayMs()
      assert.ok(typeof nextDelayMs === 'number' && nextDelayMs >= 0, `getNextChatgptAutoProbeDelayMs() must return a non-negative number, got ${nextDelayMs}`)
      assert.ok(schedulerMgr.autoProbeTimer !== null, 'initOAuthHost() must arm the auto-probe timer even when sharing.enabled === false')
      assert.equal(schedulerMgr.autoProbeSchedulerActive, true, 'auto-probe scheduler must be active after initOAuthHost()')
      await disposeOAuthHost()
      assert.equal(schedulerMgr.autoProbeTimer, null, 'disposeOAuthHost() must clear the auto-probe timer')
      assert.equal(schedulerMgr.autoProbeSchedulerActive, false, 'disposeOAuthHost() must stop the auto-probe scheduler')
      pass('initOAuthHost() arms the 72h auto-probe scheduler with sharing disabled and disposeOAuthHost() clears it')

      // 9f-3: healthy -> downgraded -> healthy emits oauth_providers_changed through sendEvent.
      settingsStoreHost.setSharingSettings({
        enabled: false,
        pausedProviders: {},
        providerLimits: {},
        chatgptDowngrade: undefined,
      })
      events.length = 0
      configureOAuthHost(dataRoot, { sendEvent, credentialStore: store })
      await initOAuthHost()
      const notifyMgr = indexModHost.getSharingManager()
      assert.ok(notifyMgr, 'sharing manager must exist for downgrade transition notifications')
      const oauthChangedCount = () => events.filter((e) => e && typeof e === 'object' && e.type === 'oauth_providers_changed').length
      await notifyMgr.handleChatgptObservation({
        kind: 'healthy',
        requestedModel: 'gpt-6.3-astra',
        actualModel: 'gpt-6.3-astra',
        source: 'passive',
        observedAt: new Date().toISOString(),
      })
      assert.equal(oauthChangedCount(), 0, 'healthy observation on an already healthy state must not emit oauth_providers_changed')
      await notifyMgr.handleChatgptObservation({
        kind: 'downgraded',
        requestedModel: 'gpt-6.3-astra',
        actualModel: 'gpt-5.4-mini',
        reason: 'probe_candy_wrong_answer',
        source: 'probe',
        observedAt: new Date().toISOString(),
      })
      assert.equal(oauthChangedCount(), 1, 'healthy -> downgraded must emit oauth_providers_changed')
      await notifyMgr.handleChatgptObservation({
        kind: 'healthy',
        requestedModel: 'gpt-6.3-astra',
        actualModel: 'gpt-6.3-astra',
        source: 'probe',
        observedAt: new Date().toISOString(),
      })
      assert.equal(oauthChangedCount(), 2, 'downgraded -> healthy must emit oauth_providers_changed')
      pass('handleChatgptObservation healthy -> downgraded -> healthy emits oauth_providers_changed each transition')

      // 9f-4: getChatgptDowngradeBlock() follows the sharing settings downgrade flag.
      settingsStoreHost.setSharingSettings({
        chatgptDowngrade: { downgraded: true, requestedModel: 'gpt-6.3-astra', reason: 'probe_candy_wrong_answer' },
      })
      assert.deepEqual(
        indexModHost.getChatgptDowngradeBlock(),
        { code: 'E_CHATGPT_DOWNGRADED', message: downgradeMessage },
        'getChatgptDowngradeBlock() must return the E_CHATGPT_DOWNGRADED descriptor while downgraded',
      )
      settingsStoreHost.setSharingSettings({ chatgptDowngrade: { downgraded: false } })
      assert.equal(indexModHost.getChatgptDowngradeBlock(), null, 'getChatgptDowngradeBlock() must return null when healthy')
      pass('getChatgptDowngradeBlock() returns the lockout descriptor when downgraded and null when healthy')
    } finally {
      await disposeOAuthHost()
      await store.delete('chatgpt-api')
      settingsStoreHost.setSharingSettings({
        enabled: false,
        pausedProviders: {},
        providerLimits: {},
        chatgptDowngrade: undefined,
      })
    }
  }

  // Step 10: Dispose and close server
  disposeOAuthHost()
  passed++
  console.log(`✓ disposeOAuthHost() called`)

  // Close server cleanly
  await new Promise((resolve) => {
    if (server) {
      server.close(() => {
        server = null
        resolve(undefined)
      })
    } else {
      resolve(undefined)
    }
  })

  passed++
  console.log(`✓ Fake upstream server closed cleanly`)

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)

} catch (err) {
  fail('unexpected error', err)
  console.error('\n0 passed, 1 failed')
  process.exit(1)
} finally {
  cleanup()
}
