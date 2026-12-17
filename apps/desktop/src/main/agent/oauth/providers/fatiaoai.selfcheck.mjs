/**
 * Selfcheck for the built-in FatiaoAI OAuth adapter (`fatiaoai.ts`).
 *
 * Why this gate exists: FatiaoAI accounts are email + password accounts that
 * may be Steam-linked, and the adapter holds the console JWT, a minted v2
 * consumer API key and a Steam ticket in the same flow. The gate pins:
 *  - origin pinning / SSRF guard (https only, loopback http for tests);
 *  - password/ticket/key never appear in a thrown error;
 *  - a consumer key is minted at login, and lazily on the first model call;
 *  - gateway traffic carries the consumer key (never the console JWT) and a
 *    3xx can never replay it (`redirect: 'error'`);
 *  - `/api/me/balance` maps to the exact `fatiaoai_balance` + `fatiaoai_bonus`
 *    QuotaSnapshot windows, with expired-token refresh retry;
 *  - logout is best-effort and `getFreshFatiaoAiAccessToken` rotates once.
 *
 * Everything runs offline against 127.0.0.1 loopback mock servers.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/fatiaoai.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createFatiaoAiOAuthAdapter,
  fatiaoAiOAuthAdapter,
  getFreshFatiaoAiAccessToken,
  resolveFatiaoAiOrigin,
  DEFAULT_FATIAOAI_ORIGIN,
  FATIAOAI_ORIGIN_ENV,
  FATIAOAI_FALLBACK_CATALOG_ITEMS,
  clearFatiaoAiPublicCatalogCache,
  extractFatiaoAiCatalogDiscount,
  fetchFatiaoAiPublicCatalog,
  PUBLIC_CATALOG_CACHE_TTL_MS,
  toFatiaoAiOAuthModels,
  FATIAOAI_AUTOCONNECT_OPTOUT_FILENAME,
  isFatiaoAiAutoConnectOptedOut,
  setFatiaoAiAutoConnectOptOut,
  tryAutoConnectFatiaoAiWithSteam,
} from './fatiaoai.ts'
import { OAuthCredentialExpiredError } from '../types.ts'
import { isFallbackModelList } from './shared.ts'

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`✓ ${name}`)
  } catch (err) {
    failed++
    console.error(`✗ ${name}`)
    console.error(err)
  }
}

const tempRoot = mkdtempSync(join(tmpdir(), 'fatiao-fatiaoai-'))
const openServers = []

async function startServer(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      try {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end(String(err && err.stack ? err.stack : err))
      } catch {
        /* connection already gone */
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  openServers.push(server)
  const port = server.address().port
  return { server, port, origin: `http://127.0.0.1:${port}` }
}

function readBody(req) {
  return new Promise((resolve) => {
    let text = ''
    req.on('data', (chunk) => {
      text += chunk
    })
    req.on('end', () => resolve(text))
  })
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function makeStore(initialEntries) {
  const data = new Map(Object.entries(initialEntries || {}))
  return {
    data,
    async read(providerId) {
      return data.get(providerId)
    },
    async list() {
      return [...data.keys()].map((providerId) => ({ providerId, type: data.get(providerId).type }))
    },
    async modify(providerId, fn) {
      const next = await fn(data.get(providerId))
      if (next !== undefined) data.set(providerId, next)
      return next
    },
    async delete(providerId) {
      data.delete(providerId)
    },
  }
}

function loginContext(overrides) {
  const controller = new AbortController()
  return {
    dataRoot: tempRoot,
    signal: controller.signal,
    notify: () => {},
    prompt: async () => {
      throw new Error('prompt is not expected for email_password providers')
    },
    ...(overrides || {}),
  }
}

function oauthCred(overrides) {
  return {
    type: 'oauth',
    access: 'console-jwt',
    refresh: 'console-refresh',
    expires: Date.now() + 3_600_000,
    accountLabel: 'player@example.com',
    email: 'player@example.com',
    plan: 'Steam',
    extra: { origin: DEFAULT_FATIAOAI_ORIGIN },
    ...(overrides || {}),
  }
}

function isExpiredError(err) {
  return err instanceof OAuthCredentialExpiredError
}

const balancePayload = {
  user: { email: 'player@example.com' },
  steam: { linked: true, permanent: false },
  balances: { availableUsd: 1, heldUsd: 0, depositedUsd: 0, spentUsd: 0 },
  bonus: {
    eligible: true,
    status: 'stage1_granted',
    stage1Usd: '1.00000000',
    stage2Usd: '4.00000000',
    totalUsd: '5.00000000',
    grantedUsd: '1.00000000',
    pendingUsd: '4.00000000',
    frozenUsd: '0.00000000',
    unlockReason: 'ownership_pending',
    unlockProgress: {
      ownershipDaysElapsed: 0,
      ownershipDaysRequired: 14,
      ownershipDaysRemaining: 14,
      hasPaidTopup: false,
    },
  },
}

try {
  // ───────────────────────────────────────────────────────────────────────────
  // resolveFatiaoAiOrigin
  // ───────────────────────────────────────────────────────────────────────────

  await test('resolveFatiaoAiOrigin: default, env override, loopback http, SSRF rejection', () => {
    assert.equal(resolveFatiaoAiOrigin(undefined, {}), DEFAULT_FATIAOAI_ORIGIN)
    assert.equal(resolveFatiaoAiOrigin('   ', {}), DEFAULT_FATIAOAI_ORIGIN)
    assert.equal(
      resolveFatiaoAiOrigin(undefined, { [FATIAOAI_ORIGIN_ENV]: 'https://staging.fatiaoai.com/' }),
      'https://staging.fatiaoai.com',
    )
    assert.equal(resolveFatiaoAiOrigin('https://fatiaoai.com///', {}), 'https://fatiaoai.com')
    assert.equal(resolveFatiaoAiOrigin('http://127.0.0.1:3123', {}), 'http://127.0.0.1:3123')
    assert.equal(resolveFatiaoAiOrigin('http://localhost:3123/', {}), 'http://localhost:3123')
    assert.equal(resolveFatiaoAiOrigin('http://[::1]:3123', {}), 'http://[::1]:3123')

    assert.throws(() => resolveFatiaoAiOrigin('http://evil.example', {}), /https/i)
    assert.throws(() => resolveFatiaoAiOrigin('ftp://fatiaoai.com', {}), /https/i)
    assert.throws(() => resolveFatiaoAiOrigin('https://user:pass@fatiaoai.com', {}), /credentials/i)
    assert.throws(() => resolveFatiaoAiOrigin('https://fatiaoai.com/#fragment', {}), /fragment/i)
    assert.throws(
      () => resolveFatiaoAiOrigin(undefined, { [FATIAOAI_ORIGIN_ENV]: 'http://evil.example' }),
      /https/i,
    )
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Adapter metadata
  // ───────────────────────────────────────────────────────────────────────────

  await test('adapter metadata matches the contract', () => {
    assert.equal(fatiaoAiOAuthAdapter.id, 'fatiaoai-oauth')
    assert.equal(fatiaoAiOAuthAdapter.displayName, 'FatiaoAI')
    assert.deepEqual([...fatiaoAiOAuthAdapter.authKinds], ['email_password'])
    assert.equal(fatiaoAiOAuthAdapter.quotaSupport, 'active')
    assert.equal(fatiaoAiOAuthAdapter.defaultApi, 'openai-completions')
    assert.equal(fatiaoAiOAuthAdapter.usageUrl, 'https://fatiaoai.com/console')
  })

  // ───────────────────────────────────────────────────────────────────────────
  // login — steam_bind + consumer key mint
  // ───────────────────────────────────────────────────────────────────────────

  await test('login steam_bind: sends ticket/email/password, mints consumer key, persists credential', async () => {
    const state = {}
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/steam/bind-email') {
        state.bindBody = JSON.parse(body)
        state.bindHeaders = req.headers
        sendJson(res, 200, {
          accessToken: 'console-access-1',
          refreshToken: 'console-refresh-1',
          expiresIn: 3600,
          user: { email: 'player@example.com' },
          steam: { steamid64: '76561198000000000', permanent: false },
          balances: { availableUsd: 1 },
          bonus: balancePayload.bonus,
        })
        return
      }
      if (req.url === '/v2/account/keys') {
        state.keyBody = JSON.parse(body)
        state.keyAuth = req.headers.authorization
        sendJson(res, 201, { key: { id: 'key_abc', prefix: 'sk-fa' }, secret: 'sk-fa-consumer-secret-1' })
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    })

    const store = makeStore()
    const adapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'deadbeefcafe' }),
    })
    const before = Date.now()
    await adapter.login(
      loginContext({ method: 'steam_bind', email: ' player@example.com ', password: 'supersecret' }),
    )
    const after = Date.now()

    assert.deepEqual(state.bindBody, {
      ticket: 'deadbeefcafe',
      email: 'player@example.com',
      password: 'supersecret',
    })
    assert.match(state.bindHeaders['content-type'], /application\/json/)
    assert.deepEqual(state.keyBody, { name: 'Fatiao Desktop' })
    assert.equal(state.keyAuth, 'Bearer console-access-1')

    const cred = store.data.get('fatiaoai-oauth')
    assert.ok(cred)
    assert.equal(cred.type, 'oauth')
    assert.equal(cred.access, 'console-access-1')
    assert.equal(cred.refresh, 'console-refresh-1')
    assert.ok(cred.expires >= before + 3_600_000 && cred.expires <= after + 3_600_000)
    assert.equal(cred.email, 'player@example.com')
    assert.equal(cred.accountLabel, 'player@example.com')
    assert.equal(cred.plan, 'Steam')
    assert.equal(cred.extra.origin, mock.origin)
    assert.equal(cred.extra.consumerApiKey, 'sk-fa-consumer-secret-1')
    assert.equal(cred.extra.consumerKeyId, 'key_abc')
    assert.equal(cred.extra.steamId64, '76561198000000000')
  })

  await test('login: invalid email/password are rejected before any request', async () => {
    const store = makeStore()
    let calls = 0
    const mock = await startServer(async (_req, res) => {
      calls++
      sendJson(res, 500, {})
    })
    const adapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'deadbeef' }),
    })
    await assert.rejects(
      () => adapter.login(loginContext({ method: 'steam_bind', email: 'no-at-sign', password: 'supersecret' })),
      /E_INVALID_BODY: Valid email is required/,
    )
    await assert.rejects(
      () => adapter.login(loginContext({ method: 'steam_bind', email: 'a@b.c', password: 'short' })),
      /E_INVALID_BODY: Password must be at least 8 characters/,
    )
    await assert.rejects(
      () => adapter.login(loginContext({ method: 'email_login', email: 'a@b.c', password: '' })),
      /E_INVALID_BODY: Password must be at least 8 characters/,
    )
    assert.equal(calls, 0)
    assert.equal(store.data.has('fatiaoai-oauth'), false)
  })

  // ───────────────────────────────────────────────────────────────────────────
  // login — error mapping
  // ───────────────────────────────────────────────────────────────────────────

  await test('login steam_bind: canonical error codes are preserved and password never leaks', async () => {
    const cases = [
      [409, 'E_EMAIL_TAKEN', 'email already registered'],
      [409, 'E_EMAIL_ALREADY_BOUND', 'email already bound'],
      [403, 'E_STEAM_OWNERSHIP_REQUIRED', 'the Steam account must own the app'],
    ]
    for (const [status, code, message] of cases) {
      const mock = await startServer(async (_req, res) => {
        sendJson(res, status, { error: { code, message: `${message} password=supersecret` } })
      })
      const store = makeStore()
      const adapter = createFatiaoAiOAuthAdapter({
        origin: mock.origin,
        credentialStore: store,
        getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'deadbeef' }),
      })
      let thrown
      try {
        await adapter.login(loginContext({ method: 'steam_bind', email: 'a@b.c', password: 'supersecret' }))
      } catch (err) {
        thrown = err
      }
      assert.ok(thrown, `${code} must reject`)
      assert.match(thrown.message, new RegExp(`^${code}:`), `${code} must be preserved`)
      assert.equal(thrown.message.includes('supersecret'), false, `${code} must not echo the password`)
      assert.equal(store.data.has('fatiaoai-oauth'), false)
    }
  })

  await test('login steam_bind: missing Steam ticket maps to E_STEAM_TICKET_UNAVAILABLE', async () => {
    const store = makeStore()
    let calls = 0
    const mock = await startServer(async (_req, res) => {
      calls++
      sendJson(res, 200, {})
    })
    const adapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => ({ ok: false, reason: 'no-ticket' }),
    })
    let thrown
    try {
      await adapter.login(loginContext({ method: 'steam_bind', email: 'a@b.c', password: 'supersecret' }))
    } catch (err) {
      thrown = err
    }
    assert.ok(thrown)
    assert.match(thrown.message, /E_STEAM_TICKET_UNAVAILABLE: Steam client session ticket unavailable \(no-ticket\)/)
    assert.equal(thrown.message.includes('supersecret'), false)
    assert.equal(calls, 0)
  })

  // ───────────────────────────────────────────────────────────────────────────
  // login — email_login
  // ───────────────────────────────────────────────────────────────────────────

  await test('login email_login: authenticates via /api/auth/email/login and mints a key', async () => {
    const state = {}
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/email/login') {
        state.loginBody = JSON.parse(body)
        sendJson(res, 200, {
          accessToken: 'email-access',
          refreshToken: 'email-refresh',
          expiresIn: 1800,
          user: { email: 'existing@example.com' },
        })
        return
      }
      if (req.url === '/v2/account/keys') {
        state.keyAuth = req.headers.authorization
        sendJson(res, 200, { key: { id: 'key_email' }, secret: 'sk-fa-email-key' })
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    })

    const store = makeStore()
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    await adapter.login(loginContext({ method: 'email_login', email: 'existing@example.com', password: 'supersecret' }))

    assert.deepEqual(state.loginBody, { email: 'existing@example.com', password: 'supersecret' })
    assert.equal(state.keyAuth, 'Bearer email-access')
    const cred = store.data.get('fatiaoai-oauth')
    assert.equal(cred.access, 'email-access')
    assert.equal(cred.refresh, 'email-refresh')
    assert.equal(cred.email, 'existing@example.com')
    assert.equal(cred.plan, 'FatiaoAI')
    assert.equal(cred.extra.consumerApiKey, 'sk-fa-email-key')
    assert.equal(cred.extra.consumerKeyId, 'key_email')
  })

  await test('login email_login: invalid credentials map cleanly without echoing the password', async () => {
    const mock = await startServer(async (_req, res) => {
      sendJson(res, 401, { error: { code: 'E_INVALID_CREDENTIALS', message: 'wrong password supersecret' } })
    })
    const store = makeStore()
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    let thrown
    try {
      await adapter.login(loginContext({ method: 'email_login', email: 'a@b.c', password: 'supersecret' }))
    } catch (err) {
      thrown = err
    }
    assert.ok(thrown)
    assert.match(thrown.message, /^E_INVALID_CREDENTIALS:/)
    assert.equal(thrown.message.includes('supersecret'), false)
    assert.equal(store.data.has('fatiaoai-oauth'), false)
  })

  // ───────────────────────────────────────────────────────────────────────────
  // needsRefresh + refresh
  // ───────────────────────────────────────────────────────────────────────────

  await test('needsRefresh: two minute buffer around expires', () => {
    const now = 1_790_000_000_000
    const adapter = createFatiaoAiOAuthAdapter({ credentialStore: makeStore() })
    assert.equal(adapter.needsRefresh({ type: 'oauth', access: 'a' }, now), false)
    assert.equal(adapter.needsRefresh({ type: 'oauth', access: 'a', expires: now + 120_000 }, now), true)
    assert.equal(adapter.needsRefresh({ type: 'oauth', access: 'a', expires: now + 120_001 }, now), false)
  })

  await test('refresh: rotates access + refresh while preserving the consumer key', async () => {
    const state = {}
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/refresh') {
        state.body = JSON.parse(await readBody(req))
        sendJson(res, 200, {
          accessToken: 'rotated-access',
          refreshToken: 'rotated-refresh',
          expiresIn: 7200,
          user: { email: 'rotated@example.com' },
        })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    const beforeCred = oauthCred({
      expires: Date.now() - 1_000,
      extra: {
        origin: mock.origin,
        consumerApiKey: 'sk-fa-keep-me',
        consumerKeyId: 'key_keep',
        steamId64: '76561198000000000',
      },
    })
    await store.modify('fatiaoai-oauth', async () => beforeCred)
    const before = Date.now()
    const updated = await adapter.refresh(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      beforeCred,
    )
    const after = Date.now()

    assert.deepEqual(state.body, { refreshToken: 'console-refresh' })
    assert.equal(updated.access, 'rotated-access')
    assert.equal(updated.refresh, 'rotated-refresh')
    assert.ok(updated.expires >= before + 7_200_000 && updated.expires <= after + 7_200_000)
    assert.equal(updated.email, 'rotated@example.com')
    assert.equal(updated.extra.consumerApiKey, 'sk-fa-keep-me')
    assert.equal(updated.extra.consumerKeyId, 'key_keep')
    assert.equal(updated.extra.steamId64, '76561198000000000')
    assert.equal(updated.extra.origin, mock.origin)

    const stored = store.data.get('fatiaoai-oauth')
    assert.equal(stored.access, 'rotated-access')
    assert.equal(stored.refresh, 'rotated-refresh')
    assert.equal(stored.extra.consumerApiKey, 'sk-fa-keep-me')
  })

  await test('refresh: 401 and invalid responses raise OAuthCredentialExpiredError', async () => {
    for (const responder of [
      () => ({ status: 401, body: { error: { code: 'E_UNAUTHENTICATED' } } }),
      () => ({ status: 200, body: { accessToken: 'only-access' } }),
    ]) {
      const mock = await startServer(async (_req, res) => {
        const { status, body } = responder()
        sendJson(res, status, body)
      })
      const store = makeStore()
      const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
      const cred = oauthCred()
      await store.modify('fatiaoai-oauth', async () => cred)
      await assert.rejects(
        () => adapter.refresh({ dataRoot: tempRoot, signal: new AbortController().signal }, cred),
        isExpiredError,
      )
    }

    const noRefreshStore = makeStore()
    const noRefreshCred = oauthCred({ refresh: undefined })
    await noRefreshStore.modify('fatiaoai-oauth', async () => noRefreshCred)
    const noRefresh = createFatiaoAiOAuthAdapter({ origin: 'http://127.0.0.1:1', credentialStore: noRefreshStore })
    await assert.rejects(
      () =>
        noRefresh.refresh(
          { dataRoot: tempRoot, signal: new AbortController().signal },
          noRefreshCred,
        ),
      isExpiredError,
    )
  })

  // ───────────────────────────────────────────────────────────────────────────
  // listModels
  // ───────────────────────────────────────────────────────────────────────────

  await test('listModels: parses /api/catalog/models dynamically and filters inactive rows', async () => {
    const state = {}
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/catalog/models') {
        state.auth = req.headers.authorization
        sendJson(res, 200, {
          data: [
            {
              id: 'gpt-4o-mini',
              name: 'GPT-4o mini',
              contextWindow: 128000,
              maxOutputTokens: 16384,
              modalities: ['text', 'image'],
              active: true,
            },
            { id: 'retired-model', name: 'Retired', active: false },
            {
              id: 'claude-sonnet-4-5',
              name: '  Claude Sonnet 4.5  ',
              contextWindow: 0,
              maxOutputTokens: 0,
              modalities: ['text'],
            },
          ],
        })
        return
      }
      sendJson(res, 404, {})
    })
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })
    const models = await adapter.listModels(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ extra: { origin: mock.origin, consumerApiKey: 'sk-fa-models' } }),
    )

    assert.equal(state.auth, 'Bearer sk-fa-models')
    assert.deepEqual(models.map((m) => m.id), ['gpt-4o-mini', 'claude-sonnet-4-5'])
    assert.deepEqual(models[0], {
      id: 'gpt-4o-mini',
      name: 'GPT-4o mini',
      api: 'openai-completions',
      reasoning: false,
      input: ['text', 'image'],
      contextWindow: 128000,
      maxTokens: 16384,
    })
    assert.equal(models[1].reasoning, true, 'sonnet id matches reasoning heuristic')
    assert.equal(models[1].name, 'Claude Sonnet 4.5')
    assert.equal(models[1].contextWindow, 128000)
    assert.equal(models[1].maxTokens, 8192)
    assert.deepEqual(models[1].input, ['text'])
    assert.equal(isFallbackModelList(models), false, 'live catalog results must not be marked as fallback')
  })

  await test('listModels: reasoning from explicit fields and heuristic inference', async () => {
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/catalog/models') {
        sendJson(res, 200, {
          data: [
            { id: 'explicit-true', name: 'Explicit True', reasoning: true, contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'claude-opus-4', name: 'Opus', reasoning: false, contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'custom-model', name: 'Custom', supportsReasoning: true, contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'another-model', name: 'Another', capabilities: ['reasoning'], contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'gpt-5-mini', name: 'GPT5', contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'plain-chat', name: 'Plain', contextWindow: 1000, maxOutputTokens: 100 },
          ],
        })
        return
      }
      sendJson(res, 404, {})
    })
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })
    const models = await adapter.listModels(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ extra: { origin: mock.origin, consumerApiKey: 'sk-fa-reason' } }),
    )
    const byId = Object.fromEntries(models.map((m) => [m.id, m]))
    assert.equal(byId['explicit-true'].reasoning, true)
    assert.equal(byId['claude-opus-4'].reasoning, false, 'explicit false wins over heuristic')
    assert.equal(byId['custom-model'].reasoning, true, 'supportsReasoning inferred')
    assert.equal(byId['another-model'].reasoning, true, 'capabilities reasoning inferred')
    assert.equal(byId['gpt-5-mini'].reasoning, true, 'gpt-5 heuristic')
    assert.equal(byId['plain-chat'].reasoning, false)
  })

  await test('listModels: falls back to the static catalog when empty or offline', async () => {
    const emptyMock = await startServer(async (_req, res) => {
      sendJson(res, 200, { data: [] })
    })
    const emptyAdapter = createFatiaoAiOAuthAdapter({ origin: emptyMock.origin, credentialStore: makeStore() })
    const emptyModels = await emptyAdapter.listModels(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ extra: { origin: emptyMock.origin } }),
    )
    assert.deepEqual(
      emptyModels.map((m) => m.id),
      ['claude-sonnet-5-5', 'gpt-6.2-sol', 'deepseek-v4.1-flash'],
    )
    assert.equal(isFallbackModelList(emptyModels), true, 'empty-catalog fallback must be marked')
    assert.ok(emptyModels.every((m) => m.api === 'openai-completions'))

    const offlineAdapter = createFatiaoAiOAuthAdapter({
      origin: 'http://127.0.0.1:9',
      credentialStore: makeStore(),
      fetchFn: async () => {
        throw new Error('offline')
      },
    })
    const offlineModels = await offlineAdapter.listModels(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred(),
    )
    assert.equal(offlineModels.length >= 3, true)
    assert.equal(isFallbackModelList(offlineModels), true, 'offline fallback must be marked')
  })

  await test('listModels: explicit reasoning overrides ID heuristic; expanded heuristic and case-insensitive modalities', async () => {
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/catalog/models') {
        sendJson(res, 200, {
          data: [
            { id: 'gpt-6-sol', name: 'GPT6 Sol explicit false', reasoning: false, modalities: ['TEXT', 'IMAGE'], contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'plain-explicit', name: 'Plain Explicit True', reasoning: true, contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'gpt-6-sol', name: 'dup', contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'claude-fable-5-2', name: 'Fable', contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'claude-haiku-4-5', name: 'Haiku', contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'kimi-k3.1-pro', name: 'Kimi K3', contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'plain-chat', name: 'Plain', contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'gpt-4o-mini', name: 'GPT4o mini', contextWindow: 1000, maxOutputTokens: 100 },
            { id: 'gpt-6-heuristic', name: 'GPT6 heuristic', contextWindow: 1000, maxOutputTokens: 100 },
          ],
        })
        return
      }
      sendJson(res, 404, {})
    })
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })
    const models = await adapter.listModels(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ extra: { origin: mock.origin, consumerApiKey: 'sk-fa-exp' } }),
    )
    const byId = Object.fromEntries(models.map((m) => [m.id, m]))
    assert.equal(byId['gpt-6-sol'].reasoning, false, 'explicit reasoning:false overrides gpt-6 id heuristic')
    assert.deepEqual(byId['gpt-6-sol'].input, ['text', 'image'], 'case-insensitive IMAGE modality')
    assert.equal(byId['plain-explicit'].reasoning, true, 'explicit reasoning:true overrides plain id')
    assert.equal(byId['gpt-6-heuristic'].reasoning, true, 'gpt-6 heuristic')
    assert.equal(byId['claude-fable-5-2'].reasoning, true, 'fable heuristic')
    assert.equal(byId['claude-haiku-4-5'].reasoning, true, 'haiku-4-5 heuristic')
    assert.equal(byId['deepseek-v4-pro'].reasoning, true, 'deepseek-v4 heuristic')
    assert.equal(byId['kimi-k3.1-pro'].reasoning, true, 'kimi-k3 heuristic')
    assert.equal(byId['plain-chat'].reasoning, false, 'plain-chat is not reasoning')
    assert.equal(byId['gpt-4o-mini'].reasoning, false, 'gpt-4o-mini is not reasoning')
    assert.equal(isFallbackModelList(models), false, 'live expanded-heuristic results must not be marked fallback')
  })

  // ───────────────────────────────────────────────────────────────────────────
  // public catalog discount + fetch
  // ───────────────────────────────────────────────────────────────────────────

  await test('extractFatiaoAiCatalogDiscount: free $0 token pricing (with or without reference)', () => {
    assert.deepEqual(
      extractFatiaoAiCatalogDiscount([
        { sku: 'input_tokens', priceUsd: '0', referencePriceUsd: '1.00' },
        { sku: 'output_tokens', priceUsd: 0, referencePriceUsd: '2.00' },
      ]),
      { savingsPct: 100, isFree: true },
    )
    assert.deepEqual(
      extractFatiaoAiCatalogDiscount([
        { sku: 'input_tokens', priceUsd: '0' },
        { sku: 'output_tokens', priceUsd: '0' },
      ]),
      { savingsPct: 100, isFree: true },
    )
    assert.deepEqual(extractFatiaoAiCatalogDiscount([]), {})
    assert.deepEqual(extractFatiaoAiCatalogDiscount(undefined), {})
  })

  await test('extractFatiaoAiCatalogDiscount: reference price gives integer paid discount', () => {
    assert.deepEqual(
      extractFatiaoAiCatalogDiscount([
        { sku: 'input_tokens', priceUsd: '0.40', referencePriceUsd: '1.00' },
        { sku: 'output_tokens', priceUsd: '1.60', referencePriceUsd: '4.00' },
      ]),
      { savingsPct: 60, isFree: false },
    )
    // No discount when price equals reference.
    assert.deepEqual(
      extractFatiaoAiCatalogDiscount([
        { sku: 'input_tokens', priceUsd: '1.00', referencePriceUsd: '1.00' },
        { sku: 'output_tokens', priceUsd: '2.00', referencePriceUsd: '2.00' },
      ]),
      {},
    )
    assert.deepEqual(extractFatiaoAiCatalogDiscount([{ sku: 'input_tokens', priceUsd: '1.00' }]), {})
  })

  await test('extractFatiaoAiCatalogDiscount: embedded savingsPct string/number fallback', () => {
    assert.deepEqual(
      extractFatiaoAiCatalogDiscount([{ sku: 'input_tokens', savingsPct: '85' }]),
      { savingsPct: 85, isFree: false },
    )
    assert.deepEqual(
      extractFatiaoAiCatalogDiscount([{ sku: 'output_tokens', savingsPct: '-60%' }]),
      { savingsPct: 60, isFree: false },
    )
    assert.deepEqual(
      extractFatiaoAiCatalogDiscount([{ sku: 'input_tokens', savingsPct: 100 }]),
      { savingsPct: 100, isFree: true },
    )
  })

  await test('extractFatiaoAiCatalogDiscount: mixed peak/off-peak uses active priceUsd/referencePriceUsd', () => {
    assert.deepEqual(
      extractFatiaoAiCatalogDiscount([
        {
          sku: 'input_tokens',
          priceUsd: '0.40',
          referencePriceUsd: '1.00',
          peakPriceUsd: '1.00',
          peakReferencePriceUsd: '1.00',
          offPeakPriceUsd: '0.20',
          offPeakReferencePriceUsd: '1.00',
        },
      ]),
      { savingsPct: 60, isFree: false },
    )
  })

  await test('fetchFatiaoAiPublicCatalog: parses live discounted/free rows and skips inactive', async () => {
    clearFatiaoAiPublicCatalogCache()
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/catalog/models') {
        sendJson(res, 200, {
          data: [
            {
              id: 'paid-60',
              name: 'Paid 60',
              contextWindow: 200000,
              maxOutputTokens: 32000,
              modalities: ['text', 'image'],
              active: true,
              pricing: [
                { sku: 'input_tokens', priceUsd: '0.40', referencePriceUsd: '1.00', price: 0.4 },
                { sku: 'output_tokens', priceUsd: '1.60', referencePriceUsd: '4.00', price: 1.6 },
              ],
            },
            {
              id: 'solar-mini-4-5',
              name: 'Solar Mini 4.5',
              contextWindow: 1000000,
              maxOutputTokens: 524288,
              modalities: ['text', 'image'],
              active: true,
              pricing: [
                { sku: 'input_tokens', priceUsd: '0', referencePriceUsd: '1.00', price: 0 },
                { sku: 'output_tokens', priceUsd: '0', referencePriceUsd: '2.00', price: 0 },
              ],
            },
            {
              id: 'retired-model',
              name: 'Retired',
              active: false,
              pricing: [{ sku: 'input_tokens', priceUsd: '0' }],
            },
          ],
        })
        return
      }
      sendJson(res, 404, {})
    })

    const result = await fetchFatiaoAiPublicCatalog({ origin: mock.origin })
    assert.equal(result.fromFallback, false)
    assert.deepEqual(result.models.map((m) => m.id), ['solar-mini-4-5', 'paid-60'])
    const byId = Object.fromEntries(result.models.map((m) => [m.id, m]))
    assert.equal(byId['paid-60'].savingsPct, 60)
    assert.equal(byId['paid-60'].isFree, false)
    assert.equal(byId['paid-60'].contextWindow, 200000)
    assert.equal(byId['paid-60'].maxTokens, 32000)
    assert.deepEqual(byId['paid-60'].input, ['text', 'image'])
    assert.equal(byId['solar-mini-4-5'].savingsPct, 100)
    assert.equal(byId['solar-mini-4-5'].isFree, true)
  })

  await test('free models first: stable partition in public catalog and adapter.listModels', async () => {
    const freePricing = [
      { sku: 'input_tokens', priceUsd: '0', referencePriceUsd: '1.00' },
      { sku: 'output_tokens', priceUsd: '0', referencePriceUsd: '2.00' },
    ]
    const paidPricing = [
      { sku: 'input_tokens', priceUsd: '0.40', referencePriceUsd: '1.00' },
      { sku: 'output_tokens', priceUsd: '1.60', referencePriceUsd: '4.00' },
    ]
    const rows = [
      { id: 'paid-a', name: 'Paid A', active: true, pricing: paidPricing },
      { id: 'free-a', name: 'Free A', active: true, pricing: freePricing },
      { id: 'paid-b', name: 'Paid B', active: true },
      { id: 'free-b', name: 'Free B', active: true, pricing: [{ sku: 'input_tokens', savingsPct: 100 }] },
      { id: 'paid-c', name: 'Paid C', active: true, pricing: paidPricing },
    ]
    const expected = ['free-a', 'free-b', 'paid-a', 'paid-b', 'paid-c']
    clearFatiaoAiPublicCatalogCache()
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/catalog/models') { sendJson(res, 200, { data: rows }); return }
      sendJson(res, 404, {})
    })
    const result = await fetchFatiaoAiPublicCatalog({ origin: mock.origin })
    assert.deepEqual(result.models.map((m) => m.id), expected, 'public catalog: free first, stable within groups')
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })
    const listed = await adapter.listModels(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ extra: { origin: mock.origin, consumerApiKey: 'sk-fa-free-first' } }),
    )
    assert.deepEqual(listed.map((m) => m.id), expected, 'listModels: free first when server responds paid before free')
  })

  await test('fetchFatiaoAiPublicCatalog: public GET uses redirect:error and no Authorization header', async () => {
    clearFatiaoAiPublicCatalogCache()
    let captured
    const fetchFn = async (input, init) => {
      captured = { input: String(input), init }
      return new Response(
        JSON.stringify({ data: [{ id: 'live-model', name: 'Live', active: true }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    const result = await fetchFatiaoAiPublicCatalog({
      origin: 'https://catalog.example.test',
      fetchFn,
    })
    assert.equal(result.fromFallback, false)
    assert.equal(captured.input, 'https://catalog.example.test/api/catalog/models')
    assert.equal(captured.init.method, 'GET')
    assert.equal(captured.init.redirect, 'error')
    const headers = new Map(
      Object.entries(captured.init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    )
    assert.equal(headers.get('accept'), 'application/json')
    assert.equal(headers.has('authorization'), false, 'public catalog must not send Authorization')
  })

  await test('fetchFatiaoAiPublicCatalog: fallback omits removed model, fabricates no discounts, and is never cached', async () => {
    clearFatiaoAiPublicCatalogCache()
    let healthy = false
    let calls = 0
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/catalog/models') {
        calls++
        if (!healthy) {
          sendJson(res, 500, { error: { code: 'E_INTERNAL', message: 'boom' } })
          return
        }
        sendJson(res, 200, { data: [{ id: 'recovered-live', name: 'Recovered', active: true }] })
        return
      }
      sendJson(res, 404, {})
    })

    const failed = await fetchFatiaoAiPublicCatalog({ origin: mock.origin })
    assert.equal(failed.fromFallback, true)
    const fallbackIds = failed.models.map((m) => m.id)
    assert.deepEqual(fallbackIds, ['claude-sonnet-5-5', 'gpt-6.2-sol', 'deepseek-v4.1-flash'])
    const removedId = ['muse', 'ember', '1.1', 'free'].join('-')
    assert.equal(fallbackIds.includes(removedId), false, 'fallback must not contain the removed model')
    for (const item of failed.models) {
      assert.equal(item.savingsPct, undefined, 'fallback items must not carry fabricated savingsPct')
      assert.equal(item.isFree, undefined, 'fallback items must not carry fabricated isFree')
    }
    assert.equal(FATIAOAI_FALLBACK_CATALOG_ITEMS.length, 3)
    assert.equal(FATIAOAI_FALLBACK_CATALOG_ITEMS.some((m) => m.id === removedId), false)
    for (const item of FATIAOAI_FALLBACK_CATALOG_ITEMS) {
      assert.equal(item.savingsPct, undefined, 'fallback catalog items must not carry fabricated savingsPct')
      assert.equal(item.isFree, undefined, 'fallback catalog items must not carry fabricated isFree')
    }

    healthy = true
    const recovered = await fetchFatiaoAiPublicCatalog({ origin: mock.origin })
    assert.equal(calls, 2, 'fallback must not be cached')
    assert.equal(recovered.fromFallback, false)
    assert.deepEqual(recovered.models.map((m) => m.id), ['recovered-live'])
  })

  await test('fetchFatiaoAiPublicCatalog: network error falls back without throwing and recovers', async () => {
    clearFatiaoAiPublicCatalogCache()
    let calls = 0
    const fetchFn = async () => {
      calls++
      if (calls === 1) throw new Error('offline')
      return new Response(JSON.stringify({ data: [{ id: 'back-online', name: 'Back', active: true }] }), {
        status: 200,
      })
    }
    const first = await fetchFatiaoAiPublicCatalog({ origin: 'https://offline.example.test', fetchFn })
    assert.equal(first.fromFallback, true)
    assert.deepEqual(first.models.map((m) => m.id), ['claude-sonnet-5-5', 'gpt-6.2-sol', 'deepseek-v4.1-flash'])
    const removedId = ['muse', 'ember', '1.1', 'free'].join('-')
    assert.equal(first.models.some((m) => m.id === removedId), false, 'fallback must not contain the removed model')
    for (const item of first.models) {
      assert.equal(item.savingsPct, undefined, 'fallback items must not carry fabricated savingsPct')
      assert.equal(item.isFree, undefined, 'fallback items must not carry fabricated isFree')
    }
    assert.equal(FATIAOAI_FALLBACK_CATALOG_ITEMS.length, 3)
    const second = await fetchFatiaoAiPublicCatalog({ origin: 'https://offline.example.test', fetchFn })
    assert.equal(calls, 2)
    assert.equal(second.fromFallback, false)
    assert.deepEqual(second.models.map((m) => m.id), ['back-online'])
  })

  await test('fetchFatiaoAiPublicCatalog: caches healthy response within TTL and respects clear', async () => {
    clearFatiaoAiPublicCatalogCache()
    let calls = 0
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/catalog/models') {
        calls++
        sendJson(res, 200, { data: [{ id: `live-${calls}`, name: 'Live', active: true }] })
        return
      }
      sendJson(res, 404, {})
    })
    const a = await fetchFatiaoAiPublicCatalog({ origin: mock.origin })
    const b = await fetchFatiaoAiPublicCatalog({ origin: mock.origin })
    assert.equal(calls, 1)
    assert.equal(a.fromFallback, false)
    assert.deepEqual(a.models.map((m) => m.id), ['live-1'])
    assert.deepEqual(b.models.map((m) => m.id), ['live-1'])

    clearFatiaoAiPublicCatalogCache()
    const c = await fetchFatiaoAiPublicCatalog({ origin: mock.origin })
    assert.equal(calls, 2)
    assert.deepEqual(c.models.map((m) => m.id), ['live-2'])
  })

  await test('fetchFatiaoAiPublicCatalog: coalesces concurrent in-flight requests', async () => {
    clearFatiaoAiPublicCatalogCache()
    let calls = 0
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const fetchFn = async () => {
      calls++
      await gate
      return new Response(
        JSON.stringify({ data: [{ id: 'coalesced', name: 'Coalesced', active: true }] }),
        { status: 200 },
      )
    }
    const pending = Promise.all([
      fetchFatiaoAiPublicCatalog({ origin: 'https://coalesce.example.test', fetchFn }),
      fetchFatiaoAiPublicCatalog({ origin: 'https://coalesce.example.test', fetchFn }),
      fetchFatiaoAiPublicCatalog({ origin: 'https://coalesce.example.test', fetchFn }),
    ])
    release()
    const results = await pending
    assert.equal(calls, 1)
    for (const result of results) {
      assert.equal(result.fromFallback, false)
      assert.deepEqual(result.models.map((m) => m.id), ['coalesced'])
    }
  })

  await test('PUBLIC_CATALOG_CACHE_TTL_MS is 15 seconds and forceRefresh bypasses it with no-store/no-cache and no Authorization', async () => {
    assert.equal(PUBLIC_CATALOG_CACHE_TTL_MS, 15_000)
    clearFatiaoAiPublicCatalogCache()
    let calls = 0
    const capturedInits = []
    const fetchFn = async (_input, init) => {
      calls++
      capturedInits.push(init)
      return new Response(JSON.stringify({ data: [{ id: `live-${calls}`, name: 'Live', active: true }] }), { status: 200 })
    }
    const origin = 'https://refresh.example.test'
    const first = await fetchFatiaoAiPublicCatalog({ origin, fetchFn })
    const cached = await fetchFatiaoAiPublicCatalog({ origin, fetchFn })
    assert.equal(calls, 1, 'second call within 15s cache uses cache')
    assert.deepEqual(cached.models.map((m) => m.id), first.models.map((m) => m.id))
    const refreshed = await fetchFatiaoAiPublicCatalog({ origin, fetchFn, forceRefresh: true })
    assert.equal(calls, 2, 'forceRefresh:true must bypass the 15s cache')
    assert.deepEqual(refreshed.models.map((m) => m.id), ['live-2'])
    for (const init of capturedInits) {
      assert.equal(init.cache, 'no-store')
      assert.equal(init.headers['Cache-Control'], 'no-cache')
      const headerKeys = Object.keys(init.headers ?? {}).map((k) => k.toLowerCase())
      assert.ok(!headerKeys.includes('authorization'), 'public catalog fetch must send NO Authorization header')
      assert.equal(init.redirect, 'error')
    }
  })

  await test('adapter.listModels also sends cache no-store + Cache-Control no-cache', async () => {
    let capturedInit
    const fetchFn = async (_input, init) => {
      capturedInit = init
      return new Response(JSON.stringify({ data: [{ id: 'live-model', name: 'Live', active: true }] }), { status: 200 })
    }
    const adapter = createFatiaoAiOAuthAdapter({ origin: 'https://catalog.example.test', fetchFn, credentialStore: makeStore() })
    await adapter.listModels({ dataRoot: tempRoot, signal: new AbortController().signal }, oauthCred())
    assert.equal(capturedInit.cache, 'no-store')
    assert.equal(capturedInit.headers['Cache-Control'], 'no-cache')
    assert.equal(capturedInit.redirect, 'error')
  })

  await test('toFatiaoAiOAuthModels preserves id/name/reasoning/input/contextWindow/maxTokens and defaults', () => {
    const input = [{ id: 'a', name: 'A', reasoning: true, input: ['text', 'image'], contextWindow: 200000, maxTokens: 32000 }, { id: 'b', name: 'B' }]
    const models = toFatiaoAiOAuthModels(input)
    assert.deepEqual(models[0], { id: 'a', name: 'A', api: 'openai-completions', reasoning: true, input: ['text', 'image'], contextWindow: 200000, maxTokens: 32000 })
    assert.deepEqual(models[1], { id: 'b', name: 'B', api: 'openai-completions', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 8192 })
    assert.notEqual(models[0].input, input[0].input, 'input must be copied')
  })

  await test('public catalog IPC + preload wiring is registered with sender check', () => {
    const ipcSource = readFileSync(fileURLToPath(new URL('../ipc.ts', import.meta.url)), 'utf8')
    const preloadSource = readFileSync(
      fileURLToPath(new URL('../../../../preload/index.ts', import.meta.url)),
      'utf8',
    )
    assert.ok(ipcSource.includes("ipcMain.handle('modelAuth:fatiaoaiPublicCatalog'"))
    assert.ok(ipcSource.includes('isTrustedSenderForEvent'))
    assert.ok(ipcSource.includes('fetchFatiaoAiPublicCatalog'))
    assert.ok(ipcSource.includes('forceRefresh: refresh'))
    assert.ok(ipcSource.includes("syncDiscoveredOAuthModels('fatiaoai-oauth', toFatiaoAiOAuthModels(models))"))
    assert.ok(ipcSource.includes('fromFallback'))
    assert.ok(ipcSource.includes('runtimeChanged'))
    assert.ok(ipcSource.includes('fetchedAt: Date.now()'))
    assert.ok(ipcSource.includes('(params as { refresh?: unknown }).refresh === true'))
    assert.ok(preloadSource.includes('modelAuthFatiaoAiPublicCatalog'))
    assert.ok(preloadSource.includes('modelAuthFatiaoAiPublicCatalog: (opts?: { refresh?: boolean }): Promise<unknown>'))
    assert.ok(preloadSource.includes("ipcRenderer.invoke('modelAuth:fatiaoaiPublicCatalog', opts ?? {})"))
  })

  // ───────────────────────────────────────────────────────────────────────────
  // forwardRequest
  // ───────────────────────────────────────────────────────────────────────────

  await test('forwardRequest: forwards /v1/chat/completions with the consumer key, not the console JWT', async () => {
    const state = { captured: [], stealHits: 0 }
    const mock = await startServer(async (req, res) => {
      const body = await readBody(req)
      if (req.url === '/v1/chat/completions?stream=1') {
        state.captured.push({ url: req.url, headers: req.headers, body })
        sendJson(res, 200, { id: 'chatcmpl-1', choices: [{ message: { content: 'OK' } }] })
        return
      }
      if (req.url === '/v1/redirect') {
        res.writeHead(302, { Location: `${mock.origin}/steal` })
        res.end()
        return
      }
      if (req.url === '/steal') {
        state.stealHits++
        sendJson(res, 200, { stolen: true })
        return
      }
      sendJson(res, 404, {})
    })

    const cred = oauthCred({
      access: 'console-jwt-must-not-leak',
      extra: { origin: mock.origin, consumerApiKey: 'sk-fa-forward-secret', consumerKeyId: 'key_1' },
    })
    let onResponseCalls = 0
    const ctx = {
      dataRoot: tempRoot,
      signal: new AbortController().signal,
      getCredential: async () => cred,
      forceRefresh: async () => cred,
      onResponse: async () => {
        onResponseCalls++
      },
    }
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })

    const res = await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/v1/chat/completions',
      search: '?stream=1',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'idempotency-key': 'idem-1',
        'anthropic-beta': 'tools-2024',
        cookie: 'should=drop',
        host: 'evil.example',
        authorization: 'Bearer caller-token',
      },
      body: Buffer.from(JSON.stringify({ model: 'gpt-4o-mini', messages: [] })),
    })

    assert.equal(res.status, 200)
    assert.equal(onResponseCalls, 1)
    assert.equal(state.captured.length, 1)
    const captured = state.captured[0]
    assert.equal(captured.url, '/v1/chat/completions?stream=1')
    assert.equal(captured.headers.authorization, 'Bearer sk-fa-forward-secret')
    assert.equal(captured.headers['content-type'], 'application/json')
    assert.equal(captured.headers.accept, 'text/event-stream')
    assert.equal(captured.headers['idempotency-key'], 'idem-1')
    assert.equal(captured.headers['anthropic-beta'], 'tools-2024')
    assert.equal(captured.headers.cookie, undefined)
    assert.notEqual(captured.headers.host, 'evil.example')
    assert.deepEqual(JSON.parse(captured.body), { model: 'gpt-4o-mini', messages: [] })

    await assert.rejects(() =>
      adapter.forwardRequest(ctx, {
        method: 'POST',
        path: '/v1/redirect',
        search: '',
        headers: {},
        body: new Uint8Array(),
      }),
    )
    assert.equal(state.stealHits, 0, 'redirect target must never receive the derived bearer key')
  })

  await test('forwardRequest: lazily mints a consumer key and retries once after a 401', async () => {
    const state = { keyCalls: 0, keyAuths: [], forwardedAuth: null }
    const mock = await startServer(async (req, res) => {
      if (req.url === '/v2/account/keys') {
        state.keyCalls++
        state.keyAuths.push(req.headers.authorization)
        if (state.keyCalls === 1) {
          sendJson(res, 401, { error: { code: 'E_UNAUTHENTICATED', message: 'expired' } })
          return
        }
        sendJson(res, 201, { key: { id: 'key_lazy' }, secret: 'sk-fa-lazy-secret' })
        return
      }
      if (req.url === '/v1/chat/completions') {
        state.forwardedAuth = req.headers.authorization
        sendJson(res, 200, { ok: true })
        return
      }
      sendJson(res, 404, {})
    })

    const store = makeStore()
    const stale = oauthCred({ access: 'stale-console-jwt', extra: { origin: mock.origin } })
    await store.modify('fatiaoai-oauth', async () => stale)
    const refreshed = oauthCred({ access: 'fresh-console-jwt', extra: { origin: mock.origin } })
    let forceRefreshCalls = 0
    const ctx = {
      dataRoot: tempRoot,
      signal: new AbortController().signal,
      getCredential: async () => stale,
      forceRefresh: async () => {
        forceRefreshCalls++
        return refreshed
      },
      onResponse: async () => {},
    }
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })

    const res = await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/chat/completions',
      search: '',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
    })

    assert.equal(res.status, 200)
    assert.equal(forceRefreshCalls, 1)
    assert.equal(state.keyCalls, 2)
    assert.deepEqual(state.keyAuths, ['Bearer stale-console-jwt', 'Bearer fresh-console-jwt'])
    assert.equal(state.forwardedAuth, 'Bearer sk-fa-lazy-secret')
    const stored = store.data.get('fatiaoai-oauth')
    assert.equal(stored.extra.consumerApiKey, 'sk-fa-lazy-secret')
    assert.equal(stored.extra.consumerKeyId, 'key_lazy')
  })

  // ───────────────────────────────────────────────────────────────────────────
  // readQuota
  // ───────────────────────────────────────────────────────────────────────────

  await test('readQuota: maps /api/me/balance to balance + bonus windows', async () => {
    const state = {}
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/me/balance') {
        state.auth = req.headers.authorization
        sendJson(res, 200, balancePayload)
        return
      }
      sendJson(res, 404, {})
    })
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })
    const snap = await adapter.readQuota(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ access: 'balance-console-jwt', extra: { origin: mock.origin } }),
    )

    assert.equal(state.auth, 'Bearer balance-console-jwt')
    assert.equal(snap.providerId, 'fatiaoai-oauth')
    assert.equal(snap.status, 'ok')
    assert.equal(snap.source, 'active')
    assert.equal(snap.accountLabel, 'player@example.com')
    assert.equal(snap.plan, 'FatiaoAI')
    assert.equal(snap.usageUrl, `${mock.origin}/console`)
    assert.equal(snap.windows.length, 2)

    const balance = snap.windows[0]
    assert.deepEqual(balance, {
      id: 'fatiaoai_balance',
      name: 'Balance',
      display: '$1.00',
      amount: 1,
      unit: 'USD',
      status: 'ok',
    })

    const bonus = snap.windows[1]
    assert.equal(bonus.id, 'fatiaoai_bonus')
    assert.equal(bonus.name, 'Bonus')
    assert.equal(bonus.pool, 'stage1_granted')
    assert.equal(bonus.amount, 1)
    assert.equal(bonus.limit, 5)
    assert.equal(bonus.used, 0)
    assert.equal(bonus.display, '4.00000000')
    assert.equal(bonus.status, 'ok')
    const note = JSON.parse(bonus.note)
    assert.equal(note.status, 'stage1_granted')
    assert.equal(note.availableUsd, '1')
    assert.equal(note.grantedUsd, '1.00000000')
    assert.equal(note.pendingUsd, '4.00000000')
    assert.equal(note.unlockReason, 'ownership_pending')
    assert.equal(note.ownershipDaysRequired, 14)
    assert.equal(note.hasPaidTopup, false)
    assert.equal(note.steamLinked, true)
    assert.equal(note.steamPermanent, false)
  })

  await test('readQuota: frozen bonus is a warn window showing frozenUsd', async () => {
    const mock = await startServer(async (_req, res) => {
      sendJson(res, 200, {
        ...balancePayload,
        balances: { ...balancePayload.balances, availableUsd: 0 },
        bonus: {
          ...balancePayload.bonus,
          status: 'frozen',
          frozenUsd: '5.00000000',
          unlockReason: 'chargeback_review',
        },
      })
    })
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })
    const snap = await adapter.readQuota(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ extra: { origin: mock.origin } }),
    )
    assert.equal(snap.status, 'ok')
    assert.equal(snap.windows[0].status, 'warn')
    assert.equal(snap.windows[0].display, '$0.00')
    assert.equal(snap.windows[1].status, 'warn')
    assert.equal(snap.windows[1].display, '5.00000000')
    assert.equal(snap.windows[1].pool, 'frozen')
  })

  await test('readQuota: refreshes an expired token on 401 and retries once', async () => {
    const state = { balanceAuth: [], refreshed: false }
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/refresh') {
        state.refreshed = true
        sendJson(res, 200, {
          accessToken: 'fresh-balance-token',
          refreshToken: 'fresh-balance-refresh',
          expiresIn: 3600,
        })
        return
      }
      if (req.url === '/api/me/balance') {
        state.balanceAuth.push(req.headers.authorization)
        if (!state.refreshed) {
          sendJson(res, 401, { error: { code: 'E_UNAUTHENTICATED', message: 'expired' } })
          return
        }
        sendJson(res, 200, balancePayload)
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    const staleCred = oauthCred({ access: 'stale-balance-token', extra: { origin: mock.origin } })
    await store.modify('fatiaoai-oauth', async () => staleCred)
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    const snap = await adapter.readQuota(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      staleCred,
    )

    assert.deepEqual(state.balanceAuth, ['Bearer stale-balance-token', 'Bearer fresh-balance-token'])
    assert.equal(snap.status, 'ok')
    assert.equal(store.data.get('fatiaoai-oauth').access, 'fresh-balance-token')
  })

  await test('readQuota: returns expired when refresh fails, error on non-2xx', async () => {
    const expiredMock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/refresh') {
        sendJson(res, 401, { error: { code: 'E_UNAUTHENTICATED', message: 'expired' } })
        return
      }
      sendJson(res, 401, { error: { code: 'E_UNAUTHENTICATED', message: 'expired' } })
    })
    const expiredAdapter = createFatiaoAiOAuthAdapter({ origin: expiredMock.origin, credentialStore: makeStore() })
    const expired = await expiredAdapter.readQuota(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ extra: { origin: expiredMock.origin } }),
    )
    assert.equal(expired.status, 'expired')
    assert.deepEqual(expired.windows, [])
    assert.equal(expired.usageUrl, `${expiredMock.origin}/console`)

    const failingMock = await startServer(async (_req, res) => {
      sendJson(res, 500, { error: { code: 'E_INTERNAL', message: 'boom' } })
    })
    const failingAdapter = createFatiaoAiOAuthAdapter({ origin: failingMock.origin, credentialStore: makeStore() })
    const failing = await failingAdapter.readQuota(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ refresh: undefined, extra: { origin: failingMock.origin } }),
    )
    assert.equal(failing.status, 'error')
    assert.match(failing.error, /500/)
  })

  await test('refresh: logout during in-flight network request is never resurrected', async () => {
    let releaseResponse = null
    let startedResolve
    const started = new Promise((resolve) => {
      startedResolve = resolve
    })
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/refresh') {
        startedResolve()
        await new Promise((resolve) => {
          releaseResponse = resolve
        })
        sendJson(res, 200, {
          accessToken: 'late-access',
          refreshToken: 'late-refresh',
          expiresIn: 3600,
        })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    const cred = oauthCred({ expires: Date.now() - 1_000, extra: { origin: mock.origin } })
    await store.modify('fatiaoai-oauth', async () => cred)
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    const pending = adapter.refresh({ dataRoot: tempRoot, signal: new AbortController().signal }, cred)
    await started
    await store.delete('fatiaoai-oauth')
    releaseResponse()
    await assert.rejects(() => pending, isExpiredError)
    assert.equal(store.data.has('fatiaoai-oauth'), false, 'logged-out account must stay logged out')
  })

  await test('refresh: concurrent callers share one network refresh', async () => {
    let refreshCalls = 0
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/refresh') {
        refreshCalls++
        await new Promise((resolve) => setTimeout(resolve, 30))
        sendJson(res, 200, {
          accessToken: 'shared-access',
          refreshToken: 'shared-refresh',
          expiresIn: 3600,
        })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    const cred = oauthCred({ expires: Date.now() - 1_000, extra: { origin: mock.origin } })
    await store.modify('fatiaoai-oauth', async () => cred)
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    const ctx = { dataRoot: tempRoot, signal: new AbortController().signal }
    const [a, b, c] = await Promise.all([
      adapter.refresh(ctx, cred),
      adapter.refresh(ctx, cred),
      adapter.refresh(ctx, cred),
    ])
    assert.equal(refreshCalls, 1)
    assert.equal(a.access, 'shared-access')
    assert.equal(b.access, 'shared-access')
    assert.equal(c.access, 'shared-access')
  })

  await test('forwardRequest lazy mint: logout during in-flight mint never resurrects the credential', async () => {
    let releaseMint = null
    let startedResolve
    const started = new Promise((resolve) => {
      startedResolve = resolve
    })
    const mock = await startServer(async (req, res) => {
      if (req.url === '/v2/account/keys') {
        startedResolve()
        await new Promise((resolve) => {
          releaseMint = resolve
        })
        sendJson(res, 201, { key: { id: 'key_late' }, secret: 'sk-fa-late' })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    const cred = oauthCred({ access: 'jwt-no-key', extra: { origin: mock.origin } })
    await store.modify('fatiaoai-oauth', async () => cred)
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    const ctx = {
      dataRoot: tempRoot,
      signal: new AbortController().signal,
      getCredential: async () => cred,
      forceRefresh: async () => cred,
      onResponse: async () => {},
    }
    const pending = adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/chat/completions',
      search: '',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
    })
    await started
    await store.delete('fatiaoai-oauth')
    releaseMint()
    await assert.rejects(() => pending, isExpiredError)
    assert.equal(store.data.has('fatiaoai-oauth'), false, 'logged-out account must stay logged out')
  })

  // ───────────────────────────────────────────────────────────────────────────
  // logout
  // ───────────────────────────────────────────────────────────────────────────

  await test('logout: revokes the consumer key and the session best-effort (500 tolerated)', async () => {
    const state = { revokePath: null, revokeAuth: null, logoutBody: null, logoutAuth: null }
    const mock = await startServer(async (req, res) => {
      const body = await readBody(req)
      if (req.url.startsWith('/v2/account/keys/')) {
        state.revokePath = req.url
        state.revokeAuth = req.headers.authorization
        sendJson(res, 500, { error: { code: 'E_INTERNAL', message: 'boom' } })
        return
      }
      if (req.url === '/api/auth/logout') {
        state.logoutBody = JSON.parse(body)
        state.logoutAuth = req.headers.authorization
        sendJson(res, 500, { error: { code: 'E_INTERNAL', message: 'boom' } })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    await store.modify('fatiaoai-oauth', async () =>
      oauthCred({
        extra: { origin: mock.origin, consumerApiKey: 'sk-fa-logout', consumerKeyId: 'key/logout' },
      }),
    )
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    await adapter.logout({ dataRoot: tempRoot, signal: new AbortController().signal })

    assert.equal(state.revokePath, '/v2/account/keys/key%2Flogout/revoke')
    assert.equal(state.revokeAuth, 'Bearer console-jwt')
    assert.deepEqual(state.logoutBody, { refreshToken: 'console-refresh' })
    assert.equal(state.logoutAuth, 'Bearer console-jwt')
  })

  // ───────────────────────────────────────────────────────────────────────────
  // getFreshFatiaoAiAccessToken
  // ───────────────────────────────────────────────────────────────────────────

  await test('getFreshFatiaoAiAccessToken: returns the active token without network', async () => {
    const store = makeStore()
    await store.modify('fatiaoai-oauth', async () =>
      oauthCred({
        access: 'active-console-jwt',
        expires: Date.now() + 3_600_000,
        extra: { origin: DEFAULT_FATIAOAI_ORIGIN, steamId64: '76561198000000000' },
      }),
    )
    const result = await getFreshFatiaoAiAccessToken(store, { origin: DEFAULT_FATIAOAI_ORIGIN })
    assert.equal(result.accessToken, 'active-console-jwt')
    assert.equal(result.origin, DEFAULT_FATIAOAI_ORIGIN)
    assert.equal(result.steamId64, '76561198000000000')
  })

  await test('getFreshFatiaoAiAccessToken: refreshes a near-expiry token single-flight', async () => {
    const state = { refreshCalls: 0 }
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/refresh') {
        state.refreshCalls++
        sendJson(res, 200, {
          accessToken: `fresh-token-${state.refreshCalls}`,
          refreshToken: 'fresh-refresh',
          expiresIn: 3600,
        })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    await store.modify('fatiaoai-oauth', async () =>
      oauthCred({ access: 'stale-token', expires: Date.now() - 1_000, extra: { origin: mock.origin } }),
    )

    const [first, second] = await Promise.all([
      getFreshFatiaoAiAccessToken(store, { origin: mock.origin }),
      getFreshFatiaoAiAccessToken(store, { origin: mock.origin }),
    ])
    assert.equal(state.refreshCalls, 1)
    assert.equal(first.accessToken, 'fresh-token-1')
    assert.equal(second.accessToken, 'fresh-token-1')
    assert.equal(store.data.get('fatiaoai-oauth').access, 'fresh-token-1')
  })

  await test('getFreshFatiaoAiAccessToken: rejects when no FatiaoAI account is signed in', async () => {
    await assert.rejects(
      () => getFreshFatiaoAiAccessToken(makeStore(), { origin: DEFAULT_FATIAOAI_ORIGIN }),
      isExpiredError,
    )
  })
  // ───────────────────────────────────────────────────────────────────────────
  // steam_ticket login + steam_bind while signed in + auto-connect
  // ───────────────────────────────────────────────────────────────────────────

  await test('login steam_ticket: no email/password, persona label, FatiaoAI plan, forwards with minted key', async () => {
    const state = { forwardAuth: null, ticketBody: null }
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/steam/ticket') {
        state.ticketBody = JSON.parse(body)
        state.ticketAuth = req.headers.authorization
        sendJson(res, 200, {
          accessToken: 'steam-console-access',
          refreshToken: 'steam-console-refresh',
          expiresIn: 3600,
          steam: { steamid64: '76561198000000001', permanent: false },
        })
        return
      }
      if (req.url === '/v2/account/keys') {
        sendJson(res, 201, { key: { id: 'key_steam' }, secret: 'sk-fa-steam-key' })
        return
      }
      if (req.url === '/v1/chat/completions') {
        state.forwardAuth = req.headers.authorization
        sendJson(res, 200, { ok: true })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    const adapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'tickethex123' }),
      getSteamPersonaName: async () => 'Steam Player One',
    })
    await adapter.login(loginContext({ method: 'steam_ticket' }))
    assert.deepEqual(state.ticketBody, { ticket: 'tickethex123' })
    const cred = store.data.get('fatiaoai-oauth')
    assert.equal(cred.access, 'steam-console-access')
    assert.equal(cred.refresh, 'steam-console-refresh')
    assert.equal(cred.email, undefined)
    assert.equal(cred.accountLabel, 'Steam Player One')
    assert.equal(cred.plan, 'FatiaoAI')
    assert.equal(cred.extra.consumerApiKey, 'sk-fa-steam-key')
    assert.equal(cred.extra.authMethod, 'steam_ticket')
    assert.equal(cred.extra.steamId64, '76561198000000001')

    const res = await adapter.forwardRequest(
      {
        dataRoot: tempRoot,
        signal: new AbortController().signal,
        getCredential: async () => cred,
        forceRefresh: async () => cred,
        onResponse: async () => {},
      },
      { method: 'POST', path: '/v1/chat/completions', search: '', headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') },
    )
    assert.equal(res.status, 200)
    assert.equal(state.forwardAuth, 'Bearer sk-fa-steam-key')
  })

  await test('login steam_ticket: permanentOwner gives Steam plan and Steam label fallback; missing ticket throws E_NO_STEAM', async () => {
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/steam/ticket') {
        sendJson(res, 200, {
          token: 'steam-token-alt',
          refreshToken: 'steam-refresh-alt',
          expiresIn: 3600,
          steam: { steamid64: '76561198000000002', permanentOwner: true },
        })
        return
      }
      if (req.url === '/v2/account/keys') {
        sendJson(res, 201, { key: { id: 'key_steam2' }, secret: 'sk-fa-steam-key2' })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    const adapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'tickethex456' }),
      getSteamPersonaName: async () => undefined,
    })
    await adapter.login(loginContext({ method: 'steam_ticket' }))
    const cred = store.data.get('fatiaoai-oauth')
    assert.equal(cred.access, 'steam-token-alt')
    assert.equal(cred.plan, 'Steam')
    assert.equal(cred.accountLabel, 'Steam')

    const noTicket = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: makeStore(),
      getSteamAuthTicket: async () => ({ ok: false, reason: 'no-steam' }),
    })
    await assert.rejects(() => noTicket.login(loginContext({ method: 'steam_ticket' })), /E_NO_STEAM: Steam auth ticket unavailable/)
  })

  await test('login steam_bind while signed in via steam_ticket: sends existing Bearer, reuses consumer key, upgrades to Steam+email', async () => {
    const state = { bindAuth: null, bindBody: null, keyCalls: 0 }
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/steam/bind-email') {
        state.bindAuth = req.headers.authorization
        state.bindBody = JSON.parse(body)
        sendJson(res, 200, {
          accessToken: 'bound-access',
          refreshToken: 'bound-refresh',
          expiresIn: 3600,
          user: { email: 'bound@example.com' },
          steam: { steamid64: '76561198000000001', permanent: true },
        })
        return
      }
      if (req.url === '/v2/account/keys') {
        state.keyCalls++
        sendJson(res, 201, { key: { id: 'key_new' }, secret: 'sk-fa-new-key' })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    await store.modify('fatiaoai-oauth', async () => ({
      type: 'oauth',
      access: 'existing-steam-access',
      refresh: 'existing-steam-refresh',
      expires: Date.now() + 3600_000,
      accountLabel: 'Steam Player One',
      plan: 'FatiaoAI',
      extra: { origin: mock.origin, consumerApiKey: 'sk-fa-existing-key', consumerKeyId: 'key_existing', steamId64: '76561198000000001', authMethod: 'steam_ticket' },
    }))
    const adapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'tickethex789' }),
    })
    await adapter.login(loginContext({ method: 'steam_bind', email: 'bound@example.com', password: 'supersecret' }))
    assert.equal(state.bindAuth, 'Bearer existing-steam-access')
    assert.deepEqual(state.bindBody, { email: 'bound@example.com', password: 'supersecret', ticket: 'tickethex789' })
    assert.equal(state.keyCalls, 0, 'existing consumer key must be reused for same steamId64')
    const cred = store.data.get('fatiaoai-oauth')
    assert.equal(cred.access, 'bound-access')
    assert.equal(cred.email, 'bound@example.com')
    assert.equal(cred.accountLabel, 'bound@example.com')
    assert.equal(cred.plan, 'Steam')
    assert.equal(cred.extra.consumerApiKey, 'sk-fa-existing-key')
    assert.equal(cred.extra.consumerKeyId, 'key_existing')
    assert.equal(cred.extra.authMethod, 'steam_bind')
  })

  await test('readQuota: permanentOwner fallback drives Steam plan and bonus note has steamPermanent + hasEmail', async () => {
    const mock = await startServer(async (_req, res) => {
      sendJson(res, 200, {
        ...balancePayload,
        user: { email: 'owner@example.com' },
        steam: { linked: true, permanentOwner: true },
      })
    })
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })
    const snap = await adapter.readQuota(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ extra: { origin: mock.origin } }),
    )
    assert.equal(snap.plan, 'Steam')
    assert.equal(snap.accountLabel, 'owner@example.com')
    const note = JSON.parse(snap.windows[1].note)
    assert.equal(note.steamPermanent, true)
    assert.equal(note.hasEmail, true)
  })

  await test('logout sets opt-out; manual login clears it; auto-connect skips opted-out / signed-in / no-steam', async () => {
    const dir = join(tempRoot, 'ac-main')
    mkdirSync(dir, { recursive: true })
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/v2/account/keys/key%2Flogout/revoke' || req.url.startsWith('/v2/account/keys/')) { sendJson(res, 200, {}); return }
      if (req.url === '/api/auth/logout') { sendJson(res, 200, {}); return }
      if (req.url === '/api/auth/email/login') {
        sendJson(res, 200, { accessToken: 'manual-access', refreshToken: 'manual-refresh', expiresIn: 3600, user: { email: 'manual@example.com' } })
        return
      }
      if (req.url === '/v2/account/keys') { sendJson(res, 201, { key: { id: 'key_manual' }, secret: 'sk-fa-manual' }); return }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    await store.modify('fatiaoai-oauth', async () => oauthCred({ extra: { origin: mock.origin, consumerKeyId: 'key/logout' } }))
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    await adapter.logout({ dataRoot: dir, signal: new AbortController().signal })
    assert.equal(isFatiaoAiAutoConnectOptedOut(dir), true)
    assert.equal(existsSync(join(dir, FATIAOAI_AUTOCONNECT_OPTOUT_FILENAME)), true)

    // opted_out skip: no ticket / login calls
    let ticketCalls = 0
    let loginCalls = 0
    const emptyStore = makeStore()
    const skipped = await tryAutoConnectFatiaoAiWithSteam({
      dataRoot: dir,
      credStore: emptyStore,
      hasSteamLaunchContext: () => true,
      getSteamAuthTicket: async () => { ticketCalls++; return { ok: true, ticketHex: 't' } },
      loginProvider: async () => { loginCalls++ },
      retryDelayMs: 1,
    })
    assert.deepEqual(skipped, { connected: false, reason: 'opted_out' })
    assert.equal(ticketCalls, 0)
    assert.equal(loginCalls, 0)

    // manual login clears opt-out
    await adapter.login({ ...loginContext({ method: 'email_login', email: 'manual@example.com', password: 'supersecret' }), dataRoot: dir })
    assert.equal(isFatiaoAiAutoConnectOptedOut(dir), false)
    assert.equal(existsSync(join(dir, FATIAOAI_AUTOCONNECT_OPTOUT_FILENAME)), false)

    // already signed in skip
    const signedInStore = makeStore()
    await signedInStore.modify('fatiaoai-oauth', async () => oauthCred())
    const already = await tryAutoConnectFatiaoAiWithSteam({
      dataRoot: dir, credStore: signedInStore, hasSteamLaunchContext: () => true,
      getSteamAuthTicket: async () => { ticketCalls++; return { ok: true, ticketHex: 't' } },
      loginProvider: async () => { loginCalls++ }, retryDelayMs: 1,
    })
    assert.equal(already.reason, 'already_signed_in')
    assert.equal(loginCalls, 0)

    // no steam skip with zero network/ticket calls
    const noSteam = await tryAutoConnectFatiaoAiWithSteam({
      dataRoot: dir, credStore: makeStore(), hasSteamLaunchContext: () => false,
      getSteamAuthTicket: async () => { ticketCalls++; return { ok: true, ticketHex: 't' } },
      loginProvider: async () => { loginCalls++ }, retryDelayMs: 1,
    })
    assert.equal(noSteam.reason, 'no_steam')
    assert.equal(ticketCalls, 0)
    assert.equal(loginCalls, 0)
  })

  await test('tryAutoConnectFatiaoAiWithSteam: retries once on transient no-steam, does not opt out on error, single-flight', async () => {
    const dir = join(tempRoot, 'ac-retry')
    mkdirSync(dir, { recursive: true })
    let ticketCalls = 0
    let loginCalls = 0
    let seenMethod = null
    const retryResult = await tryAutoConnectFatiaoAiWithSteam({
      dataRoot: dir,
      credStore: makeStore(),
      hasSteamLaunchContext: () => true,
      retryDelayMs: 1,
      getSteamAuthTicket: async () => {
        ticketCalls++
        return ticketCalls === 1 ? { ok: false, reason: 'no-steam' } : { ok: true, ticketHex: 'ticket-retry' }
      },
      loginProvider: async (_id, ctx) => { loginCalls++; seenMethod = ctx.method },
    })
    assert.deepEqual(retryResult, { connected: true, reason: 'connected' })
    assert.equal(ticketCalls, 2)
    assert.equal(loginCalls, 1)
    assert.equal(seenMethod, 'steam_ticket')

    // network/login error: reason error, opt-out NOT set
    const errResult = await tryAutoConnectFatiaoAiWithSteam({
      dataRoot: dir,
      credStore: makeStore(),
      hasSteamLaunchContext: () => true,
      retryDelayMs: 1,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'ticket-err' }),
      loginProvider: async () => { throw new Error('E_NETWORK_DOWN') },
    })
    assert.deepEqual(errResult, { connected: false, reason: 'error' })
    assert.equal(isFatiaoAiAutoConnectOptedOut(dir), false)

    // single-flight: concurrent calls share one login
    let sfLogin = 0
    const params = {
      dataRoot: dir,
      credStore: makeStore(),
      hasSteamLaunchContext: () => true,
      retryDelayMs: 1,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'ticket-sf' }),
      loginProvider: async () => { sfLogin++; await new Promise((r) => setTimeout(r, 10)) },
    }
    const [a, b] = await Promise.all([tryAutoConnectFatiaoAiWithSteam(params), tryAutoConnectFatiaoAiWithSteam(params)])
    assert.equal(a.connected, true)
    assert.equal(b.connected, true)
    assert.equal(sfLogin, 1)
  })

  await test('tryAutoConnectFatiaoAiWithSteam: reuses the prefetched ticket in adapter.login (one Steam ticket fetch)', async () => {
    const dir = join(tempRoot, 'ac-prefetch')
    mkdirSync(dir, { recursive: true })
    let ticketBody = null
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/steam/ticket') {
        ticketBody = JSON.parse(body)
        sendJson(res, 200, {
          accessToken: 'prefetch-access',
          refreshToken: 'prefetch-refresh',
          expiresIn: 3600,
          user: { email: 'steam@example.com' },
        })
        return
      }
      if (req.url === '/v2/account/keys') {
        sendJson(res, 201, { key: { id: 'key_prefetch' }, secret: 'sk-fa-prefetch' })
        return
      }
      sendJson(res, 404, {})
    })

    let ticketCalls = 0
    const getSteamAuthTicket = async () => {
      ticketCalls++
      return { ok: true, ticketHex: `ticket-prefetch-${ticketCalls}` }
    }
    const store = makeStore()
    const adapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket,
    })
    const result = await tryAutoConnectFatiaoAiWithSteam({
      dataRoot: dir,
      credStore: store,
      hasSteamLaunchContext: () => true,
      getSteamAuthTicket,
      retryDelayMs: 1,
      loginProvider: (id, ctx) => adapter.login(ctx),
    })

    assert.deepEqual(result, { connected: true, reason: 'connected' })
    assert.equal(ticketCalls, 1, 'Steam ticket must be fetched exactly once across auto-connect + login')
    assert.deepEqual(ticketBody, { ticket: 'ticket-prefetch-1' })
    const cred = store.data.get('fatiaoai-oauth')
    assert.ok(cred)
    assert.equal(cred.extra.authMethod, 'steam_ticket')
  })


} finally {
  for (const server of openServers) {
    await new Promise((resolve) => server.close(resolve))
  }
  try {
    rmSync(tempRoot, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
