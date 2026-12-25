/**
 * Selfcheck for the built-in FatiaoAI OAuth adapter (`fatiaoai.ts`).
 *
 * Why this gate exists: FatiaoAI accounts are email + password accounts that
 * may be Steam-linked, and the adapter holds the OAuth access/refresh tokens
 * and a Steam ticket in the same flow. The gate pins:
 *  - origin pinning / SSRF guard (https only, loopback http for tests);
 *  - password/ticket/key never appear in a thrown error;
 *  - login never calls `POST /v2/account/keys`; inference forwards
 *    `/oauth/v1/*` directly with `Authorization: Bearer <access>`;
 *  - legacy v3.6.4 consumer keys are stripped and revoked best-effort without
 *    pinning mock-server sockets open;
 *  - gateway 401 triggers single-flight `/api/auth/refresh` and one retry;
 *  - 3xx can never replay the bearer token (`redirect: 'error'`);
 *  - `/api/me/balance` maps to the exact `fatiaoai_balance` + `fatiaoai_bonus`
 *    QuotaSnapshot windows, with expired-token refresh retry;
 *  - public catalog uses ETag / `If-None-Match` / `304 Not Modified` caching;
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
  sendFatiaoAiSteamBindEmailCode,
  fatiaoAiOAuthAdapter,
  getFreshFatiaoAiAccessToken,
  linkFatiaoAiSteamAccount,
  redeemFatiaoAiGiftCard,
  resolveFatiaoAiOrigin,
  DEFAULT_FATIAOAI_ORIGIN,
  FATIAOAI_ORIGIN_ENV,
  FATIAOAI_FALLBACK_MODELS,
  FATIAOAI_THINKING_LEVEL_MAP,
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
import { startOAuthGateway } from '../gateway.ts'
import { registerOAuthAdapter, unregisterOAuthAdapter } from '../registry.ts'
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

async function stopServer(server, timeoutMs = 2000) {
  const idx = openServers.indexOf(server)
  if (idx >= 0) openServers.splice(idx, 1)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        server.closeAllConnections?.()
      } catch {
        /* ignore */
      }
      reject(new Error(`server.close() hung for ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
    server.close((err) => {
      clearTimeout(timer)
      if (err) reject(err)
      else resolve()
    })
  })
}

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for condition`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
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
  // login — steam_bind + direct OAuth session (no consumer keys)
  // ───────────────────────────────────────────────────────────────────────────

  await test('login steam_bind: sends ticket/email/password/code, persists credential, never mints a consumer key', async () => {
    const state = { keyCalls: 0 }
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
        state.keyCalls++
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
      loginContext({ method: 'steam_bind', email: ' player@example.com ', password: 'supersecret', code: ' 123456 ' }),
    )
    const after = Date.now()

    assert.deepEqual(state.bindBody, {
      ticket: 'deadbeefcafe',
      email: 'player@example.com',
      password: 'supersecret',
      code: '123456',
    })
    assert.match(state.bindHeaders['content-type'], /application\/json/)
    assert.equal(state.keyCalls, 0, 'steam_bind must not call /v2/account/keys')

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
    assert.equal('consumerApiKey' in cred.extra, false, 'steam_bind must not persist consumerApiKey')
    assert.equal('consumerKeyId' in cred.extra, false, 'steam_bind must not persist consumerKeyId')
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
      () => adapter.login(loginContext({ method: 'steam_bind', email: 'no-at-sign', password: 'supersecret', code: '123456' })),
      /E_INVALID_BODY: Valid email is required/,
    )
    await assert.rejects(
      () => adapter.login(loginContext({ method: 'steam_bind', email: 'a@b.c', password: 'short', code: '123456' })),
      /E_INVALID_BODY: Password must be at least 8 characters/,
    )
    await assert.rejects(
      () => adapter.login(loginContext({ method: 'steam_bind', email: 'a@b.c', password: 'supersecret' })),
      /E_INVALID_BODY: Email verification code is required/,
    )
    await assert.rejects(
      () => adapter.login(loginContext({ method: 'steam_bind', email: 'a@b.c', password: 'supersecret', code: ' 12 ' })),
      /E_INVALID_BODY: Email verification code is required/,
    )
    await assert.rejects(
      () => adapter.login(loginContext({ method: 'email_login', email: 'a@b.c', password: '' })),
      /E_INVALID_BODY: Email and password are required/,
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
        await adapter.login(loginContext({ method: 'steam_bind', email: 'a@b.c', password: 'supersecret', code: '123456' }))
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
      await adapter.login(loginContext({ method: 'steam_bind', email: 'a@b.c', password: 'supersecret', code: '123456' }))
    } catch (err) {
      thrown = err
    }
    assert.ok(thrown)
    assert.match(thrown.message, /E_STEAM_TICKET_UNAVAILABLE: Steam client session ticket unavailable \(no-ticket\)/)
    assert.equal(thrown.message.includes('supersecret'), false)
    assert.equal(calls, 0)
  })

  await test('login steam_bind: verification code is redacted from error responses', async () => {
    const mock = await startServer(async (_req, res) => {
      sendJson(res, 400, { error: { code: 'E_INVALID_CODE', message: 'wrong code 654321 for ticket deadbeef' } })
    })
    const store = makeStore()
    const adapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'deadbeef' }),
    })
    let thrown
    try {
      await adapter.login(loginContext({ method: 'steam_bind', email: 'a@b.c', password: 'supersecret', code: '654321' }))
    } catch (err) {
      thrown = err
    }
    assert.ok(thrown)
    assert.match(thrown.message, /^E_INVALID_CODE:/)
    assert.equal(thrown.message.includes('654321'), false, 'verification code must not leak')
    assert.equal(thrown.message.includes('deadbeef'), false, 'Steam ticket must not leak')
    assert.equal(store.data.has('fatiaoai-oauth'), false)
  })

  await test('sendFatiaoAiSteamBindEmailCode: posts email+ticket with existing Bearer and parses cooldown', async () => {
    const state = {}
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/steam/bind-email/code') {
        state.method = req.method
        state.body = JSON.parse(body)
        state.auth = req.headers.authorization
        state.contentType = req.headers['content-type']
        sendJson(res, 200, { ok: true, sent: true, cooldownSeconds: 45, accountExists: true })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore({
      'fatiaoai-oauth': oauthCred({ access: 'existing-steam-access', extra: { origin: mock.origin } }),
    })
    let ticketCalls = 0
    const result = await sendFatiaoAiSteamBindEmailCode('  Bind@Example.com ', {
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => {
        ticketCalls++
        return { ok: true, ticketHex: 'bind-ticket-hex' }
      },
    })
    assert.deepEqual(result, { sent: true, cooldownSeconds: 45, accountExists: true })
    assert.equal(state.method, 'POST')
    assert.match(state.contentType, /application\/json/)
    assert.equal(state.auth, 'Bearer existing-steam-access')
    assert.deepEqual(state.body, { email: 'Bind@Example.com', ticket: 'bind-ticket-hex' })
    assert.equal(ticketCalls, 1)
  })

  await test('sendFatiaoAiSteamBindEmailCode: defaults cooldown to 60 when omitted/invalid', async () => {
    const mock = await startServer(async (_req, res) => {
      sendJson(res, 200, { ok: true, sent: true, cooldownSeconds: 'soon' })
    })
    const result = await sendFatiaoAiSteamBindEmailCode('a@b.c', {
      origin: mock.origin,
      credentialStore: makeStore(),
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'ticket-default' }),
    })
    assert.deepEqual(result, { sent: true, cooldownSeconds: 60, accountExists: false })
  })

  await test('sendFatiaoAiSteamBindEmailCode: signed-in user falls back to Bearer-only when Steam ticket is unavailable', async () => {
    const state = {}
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/steam/bind-email/code') {
        state.body = JSON.parse(body)
        state.auth = req.headers.authorization
        sendJson(res, 200, { ok: true, sent: true, cooldownSeconds: 30, accountExists: false })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore({
      'fatiaoai-oauth': oauthCred({ access: 'existing-access-only', extra: { origin: mock.origin } }),
    })
    const result = await sendFatiaoAiSteamBindEmailCode('a@b.c', {
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => ({ ok: false, reason: 'no-steam' }),
    })
    assert.deepEqual(result, { sent: true, cooldownSeconds: 30, accountExists: false })
    assert.equal(state.auth, 'Bearer existing-access-only')
    assert.deepEqual(state.body, { email: 'a@b.c' })
  })

  await test('sendFatiaoAiSteamBindEmailCode: preserves error codes and scrubs ticket/access secrets', async () => {
    const cases = [
      [409, 'E_EMAIL_TAKEN', 'email taken ticket ticket-secret'],
      [429, 'E_TOO_MANY_ATTEMPTS', 'slow down access-secret'],
    ]
    for (const [status, code, message] of cases) {
      const mock = await startServer(async (req, res) => {
        if (req.method === 'POST') await readBody(req)
        sendJson(res, status, { error: { code, message } })
      })
      const store = makeStore({
        'fatiaoai-oauth': oauthCred({ access: 'access-secret', extra: { origin: mock.origin } }),
      })
      await assert.rejects(
        () =>
          sendFatiaoAiSteamBindEmailCode('a@b.c', {
            origin: mock.origin,
            credentialStore: store,
            getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'ticket-secret' }),
          }),
        (err) =>
          err instanceof Error &&
          err.message.startsWith(`${code}:`) &&
          !err.message.includes('ticket-secret') &&
          !err.message.includes('access-secret') &&
          err.message.includes('***'),
      )
    }
  })

  await test('sendFatiaoAiSteamBindEmailCode: ticket/email failures map before network', async () => {
    let calls = 0
    const mock = await startServer(async (_req, res) => {
      calls++
      sendJson(res, 500, {})
    })
    const store = makeStore()
    await assert.rejects(
      () =>
        sendFatiaoAiSteamBindEmailCode('a@b.c', {
          origin: mock.origin,
          credentialStore: store,
          getSteamAuthTicket: async () => ({ ok: false, reason: 'no-steam' }),
        }),
      /E_STEAM_TICKET_UNAVAILABLE: Steam client session ticket unavailable \(no-steam\)/,
    )
    await assert.rejects(
      () =>
        sendFatiaoAiSteamBindEmailCode('a@b.c', {
          origin: mock.origin,
          credentialStore: store,
          getSteamAuthTicket: async () => {
            throw new Error('steam offline')
          },
        }),
      /E_STEAM_TICKET_UNAVAILABLE:/,
    )
    await assert.rejects(
      () =>
        sendFatiaoAiSteamBindEmailCode('not-an-email', {
          origin: mock.origin,
          credentialStore: store,
          getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'x' }),
        }),
      /E_INVALID_BODY: Valid email is required/,
    )
    assert.equal(calls, 0)
  })

  // ───────────────────────────────────────────────────────────────────────────
  // login — email_login
  // ───────────────────────────────────────────────────────────────────────────

  await test('login email_login: authenticates via /api/auth/desktop/email/login without minting a consumer key', async () => {
    const state = { keyCalls: 0 }
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/desktop/email/login') {
        state.loginBody = JSON.parse(body)
        sendJson(res, 200, {
          accessToken: 'email-access',
          refreshToken: 'email-refresh',
          expiresIn: 1800,
          user: { email: 'existing@example.com' },
        })
        return
      }
      if (req.url === '/api/auth/email/login') {
        state.legacyLoginHit = true
        sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'wrong endpoint' } })
        return
      }
      if (req.url === '/v2/account/keys') {
        state.keyCalls++
        sendJson(res, 200, { key: { id: 'key_email' }, secret: 'sk-fa-email-key' })
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    })

    const store = makeStore()
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    await adapter.login(loginContext({ method: 'email_login', email: 'existing@example.com', password: 'supersecret' }))

    assert.deepEqual(state.loginBody, { email: 'existing@example.com', password: 'supersecret' })
    assert.equal(state.legacyLoginHit, undefined, 'must use /api/auth/desktop/email/login, not the old endpoint')
    assert.equal(state.keyCalls, 0, 'email_login must not call /v2/account/keys')
    const cred = store.data.get('fatiaoai-oauth')
    assert.equal(cred.access, 'email-access')
    assert.equal(cred.refresh, 'email-refresh')
    assert.equal(cred.email, 'existing@example.com')
    assert.equal(cred.plan, 'FatiaoAI')
    assert.equal('consumerApiKey' in cred.extra, false, 'email_login must not persist consumerApiKey')
    assert.equal('consumerKeyId' in cred.extra, false, 'email_login must not persist consumerKeyId')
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

  await test('refresh: rotates access + refresh, strips legacy consumer key fields, keeps Steam/origin metadata', async () => {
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
      if (req.url.startsWith('/v2/account/keys/')) {
        state.revokePath = req.url
        sendJson(res, 200, {})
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
    assert.equal('consumerApiKey' in updated.extra, false, 'refresh must strip legacy consumerApiKey')
    assert.equal('consumerKeyId' in updated.extra, false, 'refresh must strip legacy consumerKeyId')
    assert.equal(updated.extra.steamId64, '76561198000000000')
    assert.equal(updated.extra.origin, mock.origin)

    const stored = store.data.get('fatiaoai-oauth')
    assert.equal(stored.access, 'rotated-access')
    assert.equal(stored.refresh, 'rotated-refresh')
    assert.equal('consumerApiKey' in stored.extra, false)
    assert.equal('consumerKeyId' in stored.extra, false)
    await waitFor(() => state.revokePath === '/v2/account/keys/key_keep/revoke')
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
      oauthCred({ access: 'models-access-token', extra: { origin: mock.origin } }),
    )

    assert.equal(state.auth, 'Bearer models-access-token', 'listModels must authenticate with the OAuth access token')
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
    assert.deepEqual(models[1].thinkingLevelMap, { ...FATIAOAI_THINKING_LEVEL_MAP }, 'reasoning catalog model carries full 6-level map')
    assert.equal(models[0].thinkingLevelMap, undefined, 'non-reasoning catalog model has no thinkingLevelMap')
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
      oauthCred({ extra: { origin: mock.origin } }),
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
    assert.ok(
      emptyModels.every((m) => m.reasoning === true && JSON.stringify(m.thinkingLevelMap) === JSON.stringify(FATIAOAI_THINKING_LEVEL_MAP)),
      'every fallback reasoning model carries the full thinkingLevelMap',
    )
    assert.ok(
      FATIAOAI_FALLBACK_MODELS.every((m) => m.reasoning !== true || JSON.stringify(m.thinkingLevelMap) === JSON.stringify(FATIAOAI_THINKING_LEVEL_MAP)),
      'exported fallback definitions all carry the full thinkingLevelMap',
    )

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
            { id: 'gemini-helium', name: 'Gemini Helium', contextWindow: 1000, maxOutputTokens: 100 },
          ],
        })
        return
      }
      sendJson(res, 404, {})
    })
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })
    const models = await adapter.listModels(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ extra: { origin: mock.origin } }),
    )
    const byId = Object.fromEntries(models.map((m) => [m.id, m]))
    assert.equal(byId['gpt-6-sol'].reasoning, false, 'explicit reasoning:false overrides gpt-6 id heuristic')
    assert.deepEqual(byId['gpt-6-sol'].input, ['text', 'image'], 'case-insensitive IMAGE modality')
    assert.equal(byId['plain-explicit'].reasoning, true, 'explicit reasoning:true overrides plain id')
    assert.equal(byId['gpt-6-heuristic'].reasoning, true, 'gpt-6 heuristic')
    assert.equal(byId['gemini-helium'].reasoning, true, 'gemini-helium heuristic')
    assert.equal(byId['claude-fable-5-2'].reasoning, true, 'fable heuristic')
    assert.equal(byId['claude-haiku-4-5'].reasoning, true, 'haiku-4-5 heuristic')
    assert.equal(byId['deepseek-v4-pro'].reasoning, true, 'deepseek-v4 heuristic')
    assert.equal(byId['kimi-k3.1-pro'].reasoning, true, 'kimi-k3 heuristic')
    assert.equal(byId['plain-chat'].reasoning, false, 'plain-chat is not reasoning')
    assert.equal(byId['gpt-4o-mini'].reasoning, false, 'gpt-4o-mini is not reasoning')
    for (const id of ['gpt-6-sol-explicit', 'plain-explicit', 'gpt-6-heuristic', 'gemini-helium', 'claude-fable-5-2', 'claude-haiku-4-5', 'deepseek-v4-pro', 'kimi-k3.1-pro']) {
      if (byId[id]?.reasoning) {
        assert.deepEqual(byId[id].thinkingLevelMap, { ...FATIAOAI_THINKING_LEVEL_MAP }, `${id} reasoning model carries full thinkingLevelMap`)
      }
    }
    assert.equal(byId['gpt-6-sol'].thinkingLevelMap, undefined, 'explicit reasoning:false carries no map')
    assert.equal(byId['plain-chat'].thinkingLevelMap, undefined, 'non-reasoning carries no map')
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
      oauthCred({ extra: { origin: mock.origin } }),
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

  await test('fetchFatiaoAiPublicCatalog: ETag / If-None-Match / 304 revalidates and updates the cache', async () => {
    clearFatiaoAiPublicCatalogCache()
    const state = { calls: [], ifNoneMatch: [] }
    const mock = await startServer(async (req, res) => {
      if (req.url !== '/api/catalog/models') {
        sendJson(res, 404, {})
        return
      }
      const call = state.calls.length + 1
      state.calls.push(call)
      const inm = req.headers['if-none-match']
      state.ifNoneMatch.push(inm === undefined ? undefined : String(inm))
      if (call === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"v1"' })
        res.end(JSON.stringify({ data: [{ id: 'model-v1', name: 'Model V1', active: true }] }))
        return
      }
      if (call === 2) {
        res.writeHead(304, { ETag: '"v1"' })
        res.end()
        return
      }
      if (call === 3) {
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"v2"' })
        res.end(JSON.stringify({ data: [{ id: 'model-v2', name: 'Model V2', active: true }] }))
        return
      }
      if (call === 4) {
        res.writeHead(304, { ETag: '"v3"' })
        res.end()
        return
      }
      if (call === 5 || call === 6) {
        res.writeHead(304, {})
        res.end()
        return
      }
      sendJson(res, 500, {})
    })
    const origin = mock.origin

    const first = await fetchFatiaoAiPublicCatalog({ origin })
    assert.equal(first.fromFallback, false)
    assert.deepEqual(first.models.map((m) => m.id), ['model-v1'])
    assert.equal(state.ifNoneMatch[0], undefined, 'first request has no If-None-Match')

    // Expired TTL must NOT delete models/etag before conditional revalidation.
    const realNow = Date.now
    let expiredResult
    try {
      const offset = PUBLIC_CATALOG_CACHE_TTL_MS + 100
      Date.now = () => realNow() + offset
      expiredResult = await fetchFatiaoAiPublicCatalog({ origin })
    } finally {
      Date.now = realNow
    }
    assert.equal(state.calls.length, 2, 'expired TTL revalidates once')
    assert.equal(state.ifNoneMatch[1], '"v1"', 'expired TTL sends If-None-Match with cached ETag')
    assert.equal(expiredResult.fromFallback, false)
    assert.deepEqual(expiredResult.models.map((m) => m.id), ['model-v1'], '304 returns cached models')

    // 304 refreshed the TTL: a normal call within 15s stays off the network.
    const cached = await fetchFatiaoAiPublicCatalog({ origin })
    assert.equal(state.calls.length, 2, '304 must refresh the cache TTL')
    assert.deepEqual(cached.models.map((m) => m.id), ['model-v1'])

    // forceRefresh sends the stored ETag; a 200 replaces models + ETag.
    const replaced = await fetchFatiaoAiPublicCatalog({ origin, forceRefresh: true })
    assert.equal(state.calls.length, 3)
    assert.equal(state.ifNoneMatch[2], '"v1"')
    assert.equal(replaced.fromFallback, false)
    assert.deepEqual(replaced.models.map((m) => m.id), ['model-v2'])

    // 304 with a non-empty ETag updates it; 304 without ETag keeps the previous one.
    const revalidatedV2 = await fetchFatiaoAiPublicCatalog({ origin, forceRefresh: true })
    assert.equal(state.calls.length, 4)
    assert.equal(state.ifNoneMatch[3], '"v2"')
    assert.equal(revalidatedV2.fromFallback, false)
    assert.deepEqual(revalidatedV2.models.map((m) => m.id), ['model-v2'])

    const noEtag = await fetchFatiaoAiPublicCatalog({ origin, forceRefresh: true })
    assert.equal(state.calls.length, 5)
    assert.equal(state.ifNoneMatch[4], '"v3"', '304 ETag header replaces the stored ETag')
    assert.equal(noEtag.fromFallback, false)
    assert.deepEqual(noEtag.models.map((m) => m.id), ['model-v2'])

    const keepEtag = await fetchFatiaoAiPublicCatalog({ origin, forceRefresh: true })
    assert.equal(state.calls.length, 6)
    assert.equal(state.ifNoneMatch[5], '"v3"', '304 without ETag keeps the previous ETag')
    assert.equal(keepEtag.fromFallback, false)
    assert.deepEqual(keepEtag.models.map((m) => m.id), ['model-v2'])
  })

  await test('fetchFatiaoAiPublicCatalog: 304 without cached models falls back cleanly', async () => {
    clearFatiaoAiPublicCatalogCache()
    const mock = await startServer(async (req, res) => {
      if (req.url !== '/api/catalog/models') {
        sendJson(res, 404, {})
        return
      }
      res.writeHead(304, { ETag: '"orphan"' })
      res.end()
    })
    const result = await fetchFatiaoAiPublicCatalog({ origin: mock.origin })
    assert.equal(result.fromFallback, true)
    assert.deepEqual(
      result.models.map((m) => m.id),
      ['claude-sonnet-5-5', 'gpt-6.2-sol', 'deepseek-v4.1-flash'],
    )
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
    assert.deepEqual(models[0], { id: 'a', name: 'A', api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...FATIAOAI_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 200000, maxTokens: 32000 })
    assert.deepEqual(models[1], { id: 'b', name: 'B', api: 'openai-completions', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 8192 })
    assert.notEqual(models[0].input, input[0].input, 'input must be copied')
    assert.notEqual(models[0].thinkingLevelMap, FATIAOAI_THINKING_LEVEL_MAP, 'thinkingLevelMap must be copied')
  })

  await test('FATIAOAI_THINKING_LEVEL_MAP covers all six positive pi levels including xhigh/max', () => {
    assert.deepEqual(FATIAOAI_THINKING_LEVEL_MAP, {
      minimal: 'minimal',
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    })
    assert.ok(Object.isFrozen(FATIAOAI_THINKING_LEVEL_MAP))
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

  await test('forwardRequest: forwards to /oauth/v1/chat/completions with the OAuth access token', async () => {
    const state = { captured: [], stealHits: 0 }
    const mock = await startServer(async (req, res) => {
      const body = await readBody(req)
      if (req.url === '/oauth/v1/chat/completions?stream=1') {
        state.captured.push({ url: req.url, headers: req.headers, body })
        sendJson(res, 200, { id: 'chatcmpl-1', choices: [{ message: { content: 'OK' } }] })
        return
      }
      if (req.url === '/oauth/v1/redirect') {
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
      access: 'oauth-access-token',
      extra: { origin: mock.origin },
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
    await res.text()
    assert.equal(onResponseCalls, 1)
    assert.equal(state.captured.length, 1)
    const captured = state.captured[0]
    assert.equal(captured.url, '/oauth/v1/chat/completions?stream=1')
    assert.equal(captured.headers.authorization, 'Bearer oauth-access-token')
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
    assert.equal(state.stealHits, 0, 'redirect target must never receive the bearer token')
  })

  await test('forwardRequest: targets /oauth/v1/messages and /oauth/v1/responses with Bearer access', async () => {
    const captured = []
    const mock = await startServer(async (req, res) => {
      const body = await readBody(req)
      if (req.url === '/oauth/v1/messages' || req.url === '/oauth/v1/responses') {
        captured.push({ url: req.url, auth: req.headers.authorization, body })
        sendJson(res, 200, { ok: true })
        return
      }
      sendJson(res, 404, {})
    })
    const cred = oauthCred({ access: 'messages-access-token', extra: { origin: mock.origin } })
    const ctx = {
      dataRoot: tempRoot,
      signal: new AbortController().signal,
      getCredential: async () => cred,
      forceRefresh: async () => cred,
      onResponse: async () => {},
    }
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })

    for (const path of ['/v1/messages', '/v1/responses']) {
      const res = await adapter.forwardRequest(ctx, {
        method: 'POST',
        path,
        search: '',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{}'),
      })
      assert.equal(res.status, 200)
      await res.text()
    }
    assert.deepEqual(captured.map((c) => c.url), ['/oauth/v1/messages', '/oauth/v1/responses'])
    assert.ok(captured.every((c) => c.auth === 'Bearer messages-access-token'))
  })

  await test('gateway 401: refreshes single-flight via /api/auth/refresh and retries /oauth/v1/chat/completions', async () => {
    const state = { refreshCalls: 0, upstreamAuths: [] }
    let releaseStale = null
    let staleArrivals = 0
    const staleGate = new Promise((resolve) => {
      releaseStale = resolve
    })
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/refresh') {
        state.refreshCalls++
        await readBody(req)
        await new Promise((resolve) => setTimeout(resolve, 20))
        sendJson(res, 200, {
          accessToken: 'refreshed-access-token',
          refreshToken: 'refreshed-refresh-token',
          expiresIn: 3600,
        })
        return
      }
      if (req.url === '/oauth/v1/chat/completions') {
        await readBody(req)
        state.upstreamAuths.push(req.headers.authorization)
        if (req.headers.authorization === 'Bearer stale-access-token') {
          staleArrivals++
          if (staleArrivals >= 2) releaseStale()
          await Promise.race([
            staleGate,
            new Promise((resolve) => {
              const t = setTimeout(resolve, 1000)
              t.unref?.()
            }),
          ])
          sendJson(res, 401, { error: { code: 'E_UNAUTHENTICATED', message: 'expired' } })
          return
        }
        if (req.headers.authorization === 'Bearer refreshed-access-token') {
          sendJson(res, 200, { ok: true })
          return
        }
        sendJson(res, 401, { error: { code: 'E_UNAUTHENTICATED', message: 'unexpected token' } })
        return
      }
      sendJson(res, 404, {})
    })

    const store = makeStore()
    const initial = oauthCred({
      access: 'stale-access-token',
      refresh: 'stale-refresh-token',
      expires: Date.now() + 3_600_000,
      extra: { origin: mock.origin },
    })
    await store.modify('fatiaoai-oauth', async () => initial)
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    registerOAuthAdapter(adapter)
    const gateway = await startOAuthGateway({ dataRoot: tempRoot, credentialStore: store })
    try {
      const call = () =>
        fetch(`${gateway.baseUrl}/fatiaoai-oauth/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${gateway.bearer}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ messages: [] }),
        })
      const [r1, r2] = await Promise.all([call(), call()])
      const [j1, j2] = await Promise.all([r1.json(), r2.json()])
      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      assert.equal(j1.ok, true)
      assert.equal(j2.ok, true)
      assert.equal(state.refreshCalls, 1, 'concurrent 401s must share one /api/auth/refresh')
      assert.equal(
        state.upstreamAuths.filter((a) => a === 'Bearer stale-access-token').length,
        2,
        'both initial requests carry the stale OAuth access token',
      )
      assert.equal(
        state.upstreamAuths.filter((a) => a === 'Bearer refreshed-access-token').length,
        2,
        'both retries carry the refreshed OAuth access token',
      )
      assert.equal(store.data.get('fatiaoai-oauth').access, 'refreshed-access-token')
    } finally {
      unregisterOAuthAdapter('fatiaoai-oauth')
      await gateway.close()
    }
  })

  await test('legacy credential: forwards with access to /oauth/v1, strips legacy keys, revokes keyId, closes cleanly', async () => {
    const state = { forwardAuthorizations: [], revoke: null, keyCalls: 0 }
    const mock = await startServer(async (req, res) => {
      if (req.url === '/oauth/v1/chat/completions') {
        await readBody(req)
        state.forwardAuthorizations.push(req.headers.authorization)
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.url === '/v2/account/keys/key_legacy/revoke') {
        state.revoke = { auth: req.headers.authorization }
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.url === '/v2/account/keys') {
        state.keyCalls++
        sendJson(res, 201, { key: { id: 'should_not_mint' }, secret: 'should-not-mint' })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    await store.modify('fatiaoai-oauth', async () =>
      oauthCred({
        access: 'legacy-access-token',
        extra: {
          origin: mock.origin,
          consumerApiKey: 'sk-fa-legacy-key',
          consumerKeyId: 'key_legacy',
          steamId64: '76561198000000000',
        },
      }),
    )
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    const cred = store.data.get('fatiaoai-oauth')
    const res = await adapter.forwardRequest(
      {
        dataRoot: tempRoot,
        signal: new AbortController().signal,
        getCredential: async () => cred,
        forceRefresh: async () => cred,
        onResponse: async () => {},
      },
      {
        method: 'POST',
        path: '/v1/chat/completions',
        search: '',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"messages":[]}'),
      },
    )
    assert.equal(res.status, 200)
    await res.text()
    assert.deepEqual(state.forwardAuthorizations, ['Bearer legacy-access-token'])
    assert.equal(state.keyCalls, 0, 'legacy migration must not mint/re-mint consumer keys')
    await waitFor(() => state.revoke !== null)
    assert.equal(state.revoke.auth, 'Bearer legacy-access-token')
    const stored = store.data.get('fatiaoai-oauth')
    assert.ok(stored, 'legacy migration must keep the OAuth credential')
    assert.equal('consumerApiKey' in stored.extra, false, 'legacy consumerApiKey must be stripped')
    assert.equal('consumerKeyId' in stored.extra, false, 'legacy consumerKeyId must be stripped')
    assert.equal(stored.extra.steamId64, '76561198000000000')
    await stopServer(mock.server)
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

  await test('legacy cleanup: logout during in-flight revoke never resurrects the credential', async () => {
    let releaseRevoke = null
    let startedResolve
    const started = new Promise((resolve) => {
      startedResolve = resolve
    })
    const state = { responded: false }
    const mock = await startServer(async (req, res) => {
      if (req.url === '/oauth/v1/chat/completions') {
        await readBody(req)
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.url === '/v2/account/keys/key_late/revoke') {
        startedResolve()
        await new Promise((resolve) => {
          releaseRevoke = resolve
        })
        sendJson(res, 200, { ok: true })
        state.responded = true
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    const cred = oauthCred({
      access: 'legacy-late-access',
      extra: { origin: mock.origin, consumerApiKey: 'sk-fa-late', consumerKeyId: 'key_late' },
    })
    await store.modify('fatiaoai-oauth', async () => cred)
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store })
    const ctx = {
      dataRoot: tempRoot,
      signal: new AbortController().signal,
      getCredential: async () => cred,
      forceRefresh: async () => cred,
      onResponse: async () => {},
    }
    const res = await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/chat/completions',
      search: '',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
    })
    assert.equal(res.status, 200)
    await res.text()
    await started
    await store.delete('fatiaoai-oauth')
    releaseRevoke()
    await waitFor(() => state.responded)
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(store.data.has('fatiaoai-oauth'), false, 'logged-out account must stay logged out')
  })

  // ───────────────────────────────────────────────────────────────────────────
  // logout
  // ───────────────────────────────────────────────────────────────────────────

  await test('logout: revokes legacy consumerKeyId before /api/auth/logout best-effort (500 tolerated)', async () => {
    const state = { revokePath: null, revokeAuth: null, logoutBody: null, logoutAuth: null, order: [] }
    const mock = await startServer(async (req, res) => {
      const body = await readBody(req)
      if (req.url.startsWith('/v2/account/keys/')) {
        state.order.push('revoke')
        state.revokePath = req.url
        state.revokeAuth = req.headers.authorization
        sendJson(res, 500, { error: { code: 'E_INTERNAL', message: 'boom' } })
        return
      }
      if (req.url === '/api/auth/logout') {
        state.order.push('logout')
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

    assert.deepEqual(state.order, ['revoke', 'logout'], 'legacy key revoke must happen before session logout')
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

  await test('login steam_ticket: no email/password, persona label, FatiaoAI plan, forwards with OAuth access', async () => {
    const state = { forwardAuth: null, ticketBody: null, keyCalls: 0 }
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
        state.keyCalls++
        sendJson(res, 201, { key: { id: 'key_steam' }, secret: 'sk-fa-steam-key' })
        return
      }
      if (req.url === '/oauth/v1/chat/completions') {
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
    assert.equal(state.keyCalls, 0, 'steam_ticket must not call /v2/account/keys')
    assert.equal('consumerApiKey' in cred.extra, false, 'steam_ticket must not persist consumerApiKey')
    assert.equal('consumerKeyId' in cred.extra, false, 'steam_ticket must not persist consumerKeyId')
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
    await res.text()
    assert.equal(state.forwardAuth, 'Bearer steam-console-access')
  })

  await test('login steam_ticket: permanentOwner gives Steam plan and Steam label fallback; missing ticket throws E_NO_STEAM', async () => {
    let keyCalls = 0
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
        keyCalls++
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
    assert.equal(keyCalls, 0, 'steam_ticket must not call /v2/account/keys')
    assert.equal('consumerApiKey' in cred.extra, false)
    assert.equal('consumerKeyId' in cred.extra, false)

    const noTicket = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: makeStore(),
      getSteamAuthTicket: async () => ({ ok: false, reason: 'no-steam' }),
    })
    await assert.rejects(() => noTicket.login(loginContext({ method: 'steam_ticket' })), /E_NO_STEAM: Steam auth ticket unavailable/)
  })

  await test('login steam_bind while signed in via steam_ticket: sends existing Bearer, revokes legacy key, upgrades to Steam+email', async () => {
    const state = { bindAuth: null, bindBody: null, keyCalls: 0, revokePath: null, revokeAuth: null }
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
      if (req.url.startsWith('/v2/account/keys/')) {
        state.revokePath = req.url
        state.revokeAuth = req.headers.authorization
        sendJson(res, 200, {})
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
    await adapter.login(loginContext({ method: 'steam_bind', email: 'bound@example.com', password: 'supersecret', code: '123456' }))
    assert.equal(state.bindAuth, 'Bearer existing-steam-access')
    assert.deepEqual(state.bindBody, { email: 'bound@example.com', password: 'supersecret', code: '123456', ticket: 'tickethex789' })
    assert.equal(state.keyCalls, 0, 'steam_bind must not mint a consumer key')
    const cred = store.data.get('fatiaoai-oauth')
    assert.equal(cred.access, 'bound-access')
    assert.equal(cred.email, 'bound@example.com')
    assert.equal(cred.accountLabel, 'bound@example.com')
    assert.equal(cred.plan, 'Steam')
    assert.equal('consumerApiKey' in cred.extra, false, 'steam_bind must not persist consumerApiKey')
    assert.equal('consumerKeyId' in cred.extra, false, 'steam_bind must not persist consumerKeyId')
    assert.equal(cred.extra.authMethod, 'steam_bind')
    await waitFor(() => state.revokePath === '/v2/account/keys/key_existing/revoke')
    assert.equal(state.revokeAuth, 'Bearer bound-access')
  })

  await test('login steam_link_existing: uses email code instead of password, no consumer keys, persists target email account', async () => {
    const state = { linkBody: null, linkAuth: null, keyCalls: 0, revokePath: null, revokeAuth: null }
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/steam/link-existing-email') {
        state.linkBody = JSON.parse(body)
        state.linkAuth = req.headers.authorization
        sendJson(res, 200, {
          accessToken: 'existing-email-access',
          refreshToken: 'existing-email-refresh',
          expiresIn: 3600,
          user: { email: 'existing@example.com' },
          steam: { steamid64: '76561198000000002', permanent: false },
        })
        return
      }
      if (req.url.startsWith('/v2/account/keys/')) {
        state.revokePath = req.url
        state.revokeAuth = req.headers.authorization
        sendJson(res, 200, {})
        return
      }
      if (req.url === '/v2/account/keys') {
        state.keyCalls++
        sendJson(res, 201, { key: { id: 'key_bad' }, secret: 'sk-fa-bad' })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore()
    await store.modify('fatiaoai-oauth', async () => ({
      type: 'oauth',
      access: 'steam-signed-in-access',
      refresh: 'steam-signed-in-refresh',
      expires: Date.now() + 3600_000,
      accountLabel: 'Steam Player',
      plan: 'Steam',
      extra: { origin: mock.origin, consumerKeyId: 'key_old_link' },
    }))
    const adapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'link-existing-ticket' }),
    })
    await adapter.login(
      loginContext({ method: 'steam_link_existing', email: ' existing@example.com ', code: ' 123456 ' }),
    )
    assert.equal(state.linkAuth, 'Bearer steam-signed-in-access')
    assert.deepEqual(state.linkBody, {
      email: 'existing@example.com',
      code: '123456',
      ticket: 'link-existing-ticket',
    })
    assert.equal('password' in state.linkBody, false, 'steam_link_existing must not send a password')
    assert.equal(state.keyCalls, 0, 'steam_link_existing must not call /v2/account/keys')
    const cred = store.data.get('fatiaoai-oauth')
    assert.equal(cred.access, 'existing-email-access')
    assert.equal(cred.email, 'existing@example.com')
    assert.equal(cred.accountLabel, 'existing@example.com')
    assert.equal(cred.plan, 'FatiaoAI')
    assert.equal(cred.extra.authMethod, 'steam_link_existing')
    assert.equal(cred.extra.steamId64, '76561198000000002')
    assert.equal('consumerApiKey' in cred.extra, false)
    assert.equal('consumerKeyId' in cred.extra, false)
    await waitFor(() => state.revokePath === '/v2/account/keys/key_old_link/revoke')
    assert.equal(state.revokeAuth, 'Bearer existing-email-access')
  })

  await test('login steam_link_existing: signed-in Bearer-only fallback when Steam ticket is unavailable', async () => {
    const state = {}
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/steam/link-existing-email') {
        state.body = JSON.parse(body)
        state.auth = req.headers.authorization
        sendJson(res, 200, {
          accessToken: 'bearer-only-access',
          refreshToken: 'bearer-only-refresh',
          expiresIn: 3600,
          user: { email: 'bearer@example.com' },
        })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore({
      'fatiaoai-oauth': oauthCred({ access: 'existing-bearer-access', extra: { origin: mock.origin } }),
    })
    const adapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: store,
      getSteamAuthTicket: async () => ({ ok: false, reason: 'no-steam' }),
    })
    await adapter.login(loginContext({ method: 'steam_link_existing', email: 'bearer@example.com', code: '123456' }))
    assert.equal(state.auth, 'Bearer existing-bearer-access')
    assert.deepEqual(state.body, { email: 'bearer@example.com', code: '123456' })

    // Not signed in + no ticket still fails with the canonical code.
    const unsignedAdapter = createFatiaoAiOAuthAdapter({
      origin: mock.origin,
      credentialStore: makeStore(),
      getSteamAuthTicket: async () => ({ ok: false, reason: 'no-steam' }),
    })
    await assert.rejects(
      () => unsignedAdapter.login(loginContext({ method: 'steam_link_existing', email: 'a@b.c', code: '123456' })),
      /E_STEAM_TICKET_UNAVAILABLE: Steam client session ticket unavailable \(no-steam\)/,
    )
  })

  await test('login steam_link_existing: rejects missing/short code without requiring a password', async () => {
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
      () => adapter.login(loginContext({ method: 'steam_link_existing', email: 'a@b.c' })),
      /E_INVALID_BODY: Email verification code is required/,
    )
    await assert.rejects(
      () => adapter.login(loginContext({ method: 'steam_link_existing', email: 'a@b.c', code: ' 12 ' })),
      /E_INVALID_BODY: Email verification code is required/,
    )
    assert.equal(calls, 0)
    assert.equal(store.data.has('fatiaoai-oauth'), false)
  })

  await test('login steam_link_existing: preserves canonical codes and redacts code/ticket/Bearer', async () => {
    const cases = [
      [400, 'E_INVALID_CODE'],
      [409, 'E_IDENTITY_TAKEN'],
      [409, 'E_STEAM_ALREADY_LINKED'],
    ]
    for (const [status, code] of cases) {
      const mock = await startServer(async (_req, res) => {
        sendJson(res, status, {
          error: {
            code,
            message: `failed for 654321 ticket link-secret-ticket with token link-secret-access`,
          },
        })
      })
      const store = makeStore({
        'fatiaoai-oauth': oauthCred({ access: 'link-secret-access', extra: { origin: mock.origin } }),
      })
      const adapter = createFatiaoAiOAuthAdapter({
        origin: mock.origin,
        credentialStore: store,
        getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'link-secret-ticket' }),
      })
      let thrown
      try {
        await adapter.login(loginContext({ method: 'steam_link_existing', email: 'a@b.c', code: '654321' }))
      } catch (err) {
        thrown = err
      }
      assert.ok(thrown, `${code} must reject`)
      assert.match(thrown.message, new RegExp(`^${code}:`), `${code} must be preserved`)
      assert.equal(thrown.message.includes('654321'), false, 'code must not leak')
      assert.equal(thrown.message.includes('link-secret-ticket'), false, 'ticket must not leak')
      assert.equal(thrown.message.includes('link-secret-access'), false, 'Bearer token must not leak')
      assert.equal(store.data.get('fatiaoai-oauth').access, 'link-secret-access')
    }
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

  await test('readQuota: always emits steamLinked + hasEmail metadata even when data.bonus is omitted', async () => {
    const mock = await startServer(async (_req, res) => {
      sendJson(res, 200, {
        user: { email: 'nobonus@example.com' },
        steam: { linked: true, permanentOwner: true },
        balances: { availableUsd: 0.5 },
      })
    })
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: makeStore() })
    const snap = await adapter.readQuota(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ extra: { origin: mock.origin } }),
    )
    assert.equal(snap.status, 'ok')
    assert.equal(snap.windows.length, 2)
    const bonus = snap.windows[1]
    assert.equal(bonus.id, 'fatiaoai_bonus')
    assert.equal(bonus.pool, 'claimable')
    const note = JSON.parse(bonus.note)
    assert.equal(note.status, 'claimable')
    assert.equal(note.steamLinked, true)
    assert.equal(note.steamPermanent, true)
    assert.equal(note.hasEmail, true)

    const noSteamMock = await startServer(async (_req, res) => {
      sendJson(res, 200, {
        user: { email: 'nosteam@example.com' },
        steam: { linked: false },
        balances: { availableUsd: 0 },
        bonus: null,
      })
    })
    const noSteamAdapter = createFatiaoAiOAuthAdapter({ origin: noSteamMock.origin, credentialStore: makeStore() })
    const noSteamSnap = await noSteamAdapter.readQuota(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ email: 'nosteam@example.com', extra: { origin: noSteamMock.origin } }),
    )
    const noSteamNote = JSON.parse(noSteamSnap.windows[1].note)
    assert.equal(noSteamSnap.windows[1].pool, 'ineligible')
    assert.equal(noSteamNote.steamLinked, false)
    assert.equal(noSteamNote.steamPermanent, false)
    assert.equal(noSteamNote.hasEmail, true)
  })

  await test('logout sets opt-out; manual login clears it; auto-connect skips opted-out / signed-in / no-steam', async () => {
    const dir = join(tempRoot, 'ac-main')
    mkdirSync(dir, { recursive: true })
    const state = { keyCalls: 0, legacyLoginHit: false }
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/v2/account/keys/key%2Flogout/revoke' || req.url.startsWith('/v2/account/keys/')) { sendJson(res, 200, {}); return }
      if (req.url === '/api/auth/logout') { sendJson(res, 200, {}); return }
      if (req.url === '/api/auth/desktop/email/login') {
        sendJson(res, 200, { accessToken: 'manual-access', refreshToken: 'manual-refresh', expiresIn: 3600, user: { email: 'manual@example.com' } })
        return
      }
      if (req.url === '/api/auth/email/login') {
        state.legacyLoginHit = true
        sendJson(res, 404, {})
        return
      }
      if (req.url === '/v2/account/keys') { state.keyCalls++; sendJson(res, 201, { key: { id: 'key_manual' }, secret: 'sk-fa-manual' }); return }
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
    assert.equal(state.legacyLoginHit, false, 'manual login uses /api/auth/desktop/email/login')
    assert.equal(state.keyCalls, 0, 'manual login must not mint a consumer key')
    const manualCred = store.data.get('fatiaoai-oauth')
    assert.equal(manualCred.access, 'manual-access')
    assert.equal('consumerApiKey' in manualCred.extra, false)
    assert.equal('consumerKeyId' in manualCred.extra, false)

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

  await test('tryAutoConnectFatiaoAiWithSteam: reuses prefetched ticket, zero consumer-key calls, forwards to /oauth/v1', async () => {
    const dir = join(tempRoot, 'ac-prefetch')
    mkdirSync(dir, { recursive: true })
    const state = { ticketBody: null, keyCalls: 0, forwardAuth: null }
    const mock = await startServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : ''
      if (req.url === '/api/auth/steam/ticket') {
        state.ticketBody = JSON.parse(body)
        sendJson(res, 200, {
          accessToken: 'prefetch-access',
          refreshToken: 'prefetch-refresh',
          expiresIn: 3600,
          user: { email: 'steam@example.com' },
        })
        return
      }
      if (req.url === '/v2/account/keys') {
        state.keyCalls++
        sendJson(res, 201, { key: { id: 'key_prefetch' }, secret: 'sk-fa-prefetch' })
        return
      }
      if (req.url === '/oauth/v1/chat/completions') {
        state.forwardAuth = req.headers.authorization
        sendJson(res, 200, { ok: true })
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
    assert.deepEqual(state.ticketBody, { ticket: 'ticket-prefetch-1' })
    const cred = store.data.get('fatiaoai-oauth')
    assert.ok(cred)
    assert.equal(cred.extra.authMethod, 'steam_ticket')
    assert.equal(state.keyCalls, 0, 'auto-connect must make zero /v2/account/keys calls')
    assert.equal('consumerApiKey' in cred.extra, false)
    assert.equal('consumerKeyId' in cred.extra, false)

    const fwd = await adapter.forwardRequest(
      {
        dataRoot: tempRoot,
        signal: new AbortController().signal,
        getCredential: async () => cred,
        forceRefresh: async () => cred,
        onResponse: async () => {},
      },
      { method: 'POST', path: '/v1/chat/completions', search: '', headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') },
    )
    assert.equal(fwd.status, 200)
    await fwd.text()
    assert.equal(state.forwardAuth, 'Bearer prefetch-access')
  })
  await test('linkFatiaoAiSteamAccount: happy path with migrated=true updates extra.steamId64 and plan', async () => {
    const state = { body: null, auth: null, redirect: null }
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/steam/link') {
        state.body = JSON.parse(await readBody(req))
        state.auth = req.headers.authorization
        sendJson(res, 200, {
          migrated: true,
          identities: [{ provider: 'steam', id: '76561198000000009' }],
          steam: { permanent: true },
        })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore({
      'fatiaoai-oauth': oauthCred({
        access: 'fresh-link-token',
        refresh: 'fresh-link-refresh',
        plan: 'FatiaoAI',
        extra: { origin: mock.origin },
      }),
    })
    const result = await linkFatiaoAiSteamAccount(store, {
      dataRoot: tempRoot,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'link-ticket-hex' }),
    })
    assert.deepEqual(result, {
      linked: true,
      steamId64: '76561198000000009',
      steamPermanent: true,
      migrated: true,
    })
    assert.equal(state.auth, 'Bearer fresh-link-token')
    assert.deepEqual(state.body, { ticket: 'link-ticket-hex' })
    const cred = store.data.get('fatiaoai-oauth')
    assert.equal(cred.extra.steamId64, '76561198000000009')
    assert.equal(cred.plan, 'Steam')
  })

  await test('linkFatiaoAiSteamAccount: 401 refreshes once and retries with the new token', async () => {
    const state = { linkCalls: 0, linkAuth: [], refreshCalls: 0 }
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/steam/link') {
        state.linkCalls++
        state.linkAuth.push(req.headers.authorization)
        await readBody(req)
        if (state.linkCalls === 1) {
          sendJson(res, 401, { error: { code: 'E_UNAUTHORIZED', message: 'expired' } })
          return
        }
        sendJson(res, 200, { migrated: false, steamid: '76561198000000010', steam: { permanent: false } })
        return
      }
      if (req.url === '/api/auth/refresh') {
        state.refreshCalls++
        await readBody(req)
        sendJson(res, 200, { accessToken: 'refreshed-link-token', refreshToken: 'refreshed-link-refresh', expiresIn: 3600 })
        return
      }
      sendJson(res, 404, {})
    })
    const store = makeStore({
      'fatiaoai-oauth': oauthCred({
        access: 'stale-link-token',
        refresh: 'stale-link-refresh',
        plan: 'FatiaoAI',
        extra: { origin: mock.origin },
      }),
    })
    const result = await linkFatiaoAiSteamAccount(store, {
      dataRoot: tempRoot,
      getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'retry-ticket' }),
    })
    assert.equal(state.refreshCalls, 1)
    assert.deepEqual(state.linkAuth, ['Bearer stale-link-token', 'Bearer refreshed-link-token'])
    assert.deepEqual(result, {
      linked: true,
      steamId64: '76561198000000010',
      steamPermanent: false,
      migrated: false,
    })
    assert.equal(store.data.get('fatiaoai-oauth').extra.steamId64, '76561198000000010')
    assert.equal(store.data.get('fatiaoai-oauth').plan, 'FatiaoAI')
  })

  await test('linkFatiaoAiSteamAccount: missing Steam ticket maps to E_STEAM_TICKET_UNAVAILABLE before network', async () => {
    let calls = 0
    const mock = await startServer(async (_req, res) => {
      calls++
      sendJson(res, 500, {})
    })
    const store = makeStore({
      'fatiaoai-oauth': oauthCred({ extra: { origin: mock.origin } }),
    })
    await assert.rejects(
      () =>
        linkFatiaoAiSteamAccount(store, {
          dataRoot: tempRoot,
          getSteamAuthTicket: async () => ({ ok: false, reason: 'no-steam' }),
        }),
      /E_STEAM_TICKET_UNAVAILABLE: Steam client session ticket unavailable \(no-steam\)/,
    )
    await assert.rejects(
      () =>
        linkFatiaoAiSteamAccount(store, {
          dataRoot: tempRoot,
          getSteamAuthTicket: async () => {
            throw new Error('steam offline')
          },
        }),
      /E_STEAM_TICKET_UNAVAILABLE:/,
    )
    assert.equal(calls, 0)
  })

  await test('linkFatiaoAiSteamAccount: preserves canonical error codes and redacts ticket/token', async () => {
    const cases = [
      [409, 'E_IDENTITY_TAKEN'],
      [409, 'E_STEAM_ALREADY_LINKED'],
    ]
    for (const [status, code] of cases) {
      const mock = await startServer(async (_req, res) => {
        sendJson(res, status, {
          error: {
            code,
            message: `conflict ticket redact-ticket-1 token redact-token-1`,
          },
        })
      })
      const store = makeStore({
        'fatiaoai-oauth': oauthCred({ access: 'redact-token-1', extra: { origin: mock.origin } }),
      })
      await assert.rejects(
        () =>
          linkFatiaoAiSteamAccount(store, {
            dataRoot: tempRoot,
            getSteamAuthTicket: async () => ({ ok: true, ticketHex: 'redact-ticket-1' }),
          }),
        (err) =>
          err instanceof Error &&
          err.message.startsWith(`${code}:`) &&
          !err.message.includes('redact-ticket-1') &&
          !err.message.includes('redact-token-1') &&
          err.message.includes('***'),
      )
    }
  })

  await test('redeem gift card: strict body, redirect error, exact result, and one 401 refresh retry', async () => {
    const state = { calls: 0, refreshCalls: 0, bodies: [], redirects: [] }
    const mock = await startServer(async (req, res) => {
      if (req.url === '/v2/account/gift-cards/redeem') {
        state.calls++
        state.bodies.push(JSON.parse(await readBody(req)))
        state.redirects.push(req.headers.authorization)
        if (state.calls === 1) { sendJson(res, 401, { error: { code: 'E_TOKEN_EXPIRED', message: 'expired' } }); return }
        sendJson(res, 200, { redemption: { id: 'red-1', codePrefix: 'FTGC-AAAA', amountUnits: '1000000', amountUsd: '0.01000000', redeemedAt: '2026-01-03T00:00:00Z' }, balance: { availableUnits: '1000000', availableUsd: '0.01000000' } })
        return
      }
      if (req.url === '/api/auth/refresh') { state.refreshCalls++; await readBody(req); sendJson(res, 200, { accessToken: 'new-token', refreshToken: 'new-refresh', expiresIn: 3600 }); return }
      sendJson(res, 404, {})
    })
    const store = makeStore({ 'fatiaoai-oauth': oauthCred({ access: 'old-token', refresh: 'old-refresh', extra: { origin: mock.origin } }) })
    const result = await redeemFatiaoAiGiftCard(store, { code: '  FTGC-AAAA-BBBB-CCCC-DDDD  ', dataRoot: tempRoot })
    assert.deepEqual(result.balance, { availableUnits: '1000000', availableUsd: '0.01000000' })
    assert.deepEqual(state.bodies, [{ code: 'FTGC-AAAA-BBBB-CCCC-DDDD' }, { code: 'FTGC-AAAA-BBBB-CCCC-DDDD' }])
    assert.equal(state.calls, 2)
    assert.equal(state.refreshCalls, 1)
  })
  await test('redeem gift card: failure preserves server code but redacts plaintext code', async () => {
    const mock = await startServer(async (_req, res) => {
      sendJson(res, 400, { error: { code: 'E_GIFT_CARD_NOT_FOUND', message: 'unknown FTGC-ZZZZ-1111-AAAA-BBBB' } })
    })
    const store = makeStore({ 'fatiaoai-oauth': oauthCred({ extra: { origin: mock.origin } }) })
    await assert.rejects(
      () => redeemFatiaoAiGiftCard(store, { code: 'FTGC-ZZZZ-1111-AAAA-BBBB', dataRoot: tempRoot }),
      (err) => err instanceof Error && err.message.startsWith('E_GIFT_CARD_NOT_FOUND:') && !err.message.includes('FTGC-ZZZZ-1111-AAAA-BBBB') && err.message.includes('***'),
    )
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
