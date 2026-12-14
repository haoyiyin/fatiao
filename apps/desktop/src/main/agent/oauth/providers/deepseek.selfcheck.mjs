/**
 * Selfcheck for the DeepSeek Account OAuth adapter (`deepseek-oauth`).
 *
 * Why this gate exists: the DeepSeek browser PKCE flow touches the credential
 * store, a temporary loopback HTTP server, device identity and the gateway
 * forward path. A regression in any of them can leak a token to disk/inflight
 * errors or brick sign-in. Every assertion below runs fully offline against a
 * loopback mock Platform server or an injected fetch.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/deepseek.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OAuthCredentialExpiredError } from '../types.ts'
import {
  createDeepSeekOAuthAdapter,
  deepseekOAuthAdapter,
  DEEPSEEK_FALLBACK_MODELS,
  parseDeepSeekBalanceQuota,
} from './deepseek.ts'

let passed = 0
let failed = 0

const openServers = new Set()
const tempDirs = new Set()

async function test(name, fn) {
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fatiao-deepseek-oauth-'))
  tempDirs.add(dir)
  return dir
}

function makeStore(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    async read(id) {
      return map.get(id)
    },
    async list() {
      return [...map.keys()].map((providerId) => ({ providerId, type: map.get(providerId).type }))
    },
    async modify(id, fn) {
      const next = await fn(map.get(id))
      if (next === undefined) map.delete(id)
      else map.set(id, next)
      return next
    },
    async delete(id) {
      map.delete(id)
    },
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function listen(server) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })
}

async function closeServer(server) {
  if (!server) return
  openServers.delete(server)
  try {
    server.closeAllConnections?.()
  } catch {
    // Ignore.
  }
  await new Promise((resolve) => {
    let done = false
    let timer
    const finish = () => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve()
    }
    try {
      server.close(() => finish())
    } catch {
      finish()
      return
    }
    timer = setTimeout(finish, 1000)
  })
}

/**
 * Offline DeepSeek Platform mock. Every endpoint records what it received so
 * the tests can assert payloads and identity headers.
 */
async function startMockPlatform(options = {}) {
  const state = {
    authInit: null,
    authInitHeaders: null,
    exchange: null,
    exchangeHeaders: null,
    cancel: null,
    logoutHeader: null,
    currentHeader: null,
    summaryHeader: null,
    modelsHeader: null,
    duplicateStatus: null,
    callbackUrl: null,
    authorizeId: options.authorizeId ?? 'authorize-abc-123',
    token: options.token ?? 'tok_deepseek_0123456789',
    expiresIn: options.expiresIn ?? 600,
    authorizeUrlPath: options.authorizeUrlPath ?? '/dsh/authorize',
    authorizeUrlOrigin: options.authorizeUrlOrigin ?? null,
    authorizedUrlPath: options.authorizedUrlPath ?? '/dsh/authorized',
    user: options.user === undefined ? { id_profile: { name: 'DeepSeek Tester' } } : options.user,
    summary:
      options.summary === undefined ? { normal_wallets: [{ currency: 'CNY', balance: 12.34 }] } : options.summary,
    authInitStatus: options.authInitStatus ?? 200,
    authInitEnvelope: options.authInitEnvelope ?? null,
    exchangeEnvelope: options.exchangeEnvelope ?? null,
    modelsStatus: options.modelsStatus ?? 200,
    modelsBody:
      options.modelsBody === undefined
        ? {
            data: [
              {
                id: 'deepseek-flash',
                name: 'DeepSeek-V4.1-Flash',
                api_capabilities: ['anthropic_messages'],
                input_modalities: ['text', 'image', 'audio'],
                context_window: 1_048_576,
                max_output_tokens: 65_536,
              },
              { id: 'deepseek-flash', name: 'Duplicate row' },
              {
                id: 'deepseek-v4-pro',
                name: '  DeepSeek-V4-Pro  ',
                api_capabilities: ['anthropic_messages'],
                input_modalities: ['text'],
                context_window: 123,
                max_output_tokens: 45,
              },
              { id: 'deepseek-embed', name: 'Embedding', api_capabilities: ['embeddings'] },
              { id: '', name: 'No id' },
              { id: 'deepseek-no-caps', input_modalities: ['image'] },
            ],
          }
        : options.modelsBody,
    summaryStatus: options.summaryStatus ?? 200,
    logoutStatus: options.logoutStatus ?? 200,
    onExchange: options.onExchange ?? null,
  }

  const server = http.createServer(async (req, res) => {
    const base = `http://${req.headers.host}`
    const url = new URL(req.url, base)
    try {
      if (url.pathname === '/auth-api/v0/dsh/auth_init') {
        state.authInitHeaders = req.headers
        state.authInit = JSON.parse(await readBody(req))
        if (state.authInitStatus !== 200) {
          sendJson(res, state.authInitStatus, { code: 401, data: { biz_code: 401 } })
          return
        }
        if (state.authInitEnvelope) {
          sendJson(res, 200, state.authInitEnvelope)
          return
        }
        const authorizeUrl = state.authorizeUrlOrigin
          ? new URL(`${state.authorizeUrlPath}?flow=desktop`, state.authorizeUrlOrigin).toString()
          : `${base}${state.authorizeUrlPath}?flow=desktop&state=${encodeURIComponent(state.authInit.state)}`
        sendJson(res, 200, {
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              authorize_url: authorizeUrl,
              authorize_id: state.authorizeId,
              expires_in: state.expiresIn,
            },
          },
        })
        return
      }

      if (url.pathname === '/auth-api/v0/dsh/auth_exchange') {
        state.exchangeHeaders = req.headers
        state.exchange = JSON.parse(await readBody(req))
        if (state.onExchange) await state.onExchange(state)
        if (state.exchangeEnvelope) {
          sendJson(res, 200, state.exchangeEnvelope)
          return
        }
        sendJson(res, 200, {
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              token: state.token,
              authorized_url: `${base}${state.authorizedUrlPath}?flow=desktop`,
              user: state.user,
            },
          },
        })
        return
      }

      if (url.pathname === '/auth-api/v0/dsh/auth_cancel') {
        state.cancel = JSON.parse(await readBody(req))
        sendJson(res, 200, { code: 0, data: { biz_code: 0 } })
        return
      }

      if (url.pathname === '/auth-api/v0/users/current') {
        state.currentHeader = req.headers
        sendJson(res, 200, {
          code: 0,
          data: {
            biz_code: 0,
            biz_data: { user: { id_profile: { name: 'Fallback User' } } },
          },
        })
        return
      }

      if (url.pathname === '/api/v0/users/get_user_summary') {
        state.summaryHeader = req.headers
        if (state.summaryStatus !== 200) {
          sendJson(res, state.summaryStatus, { code: 500 })
          return
        }
        sendJson(res, 200, { code: 0, data: { biz_code: 0, biz_data: state.summary } })
        return
      }

      if (url.pathname === '/auth-api/v0/users/logout') {
        state.logoutHeader = req.headers
        sendJson(res, state.logoutStatus, state.logoutStatus === 200 ? { code: 0 } : { code: 500 })
        return
      }

      if (url.pathname === '/models') {
        state.modelsHeader = req.headers
        sendJson(res, state.modelsStatus, state.modelsBody)
        return
      }

      res.writeHead(404)
      res.end('not found')
    } catch (err) {
      sendJson(res, 500, { code: 500, error: String(err) })
    }
  })

  await listen(server)
  openServers.add(server)
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin,
    state,
    server,
    close: () => closeServer(server),
  }
}

function platformAdapter(platform, store, extra = {}) {
  return createDeepSeekOAuthAdapter({
    platformOrigin: platform.origin,
    allowLoopbackHttp: true,
    credentialStore: store,
    ...extra,
  })
}

/**
 * Drive one browser login. `openExternal` starts the loopback callback request
 * before returning, mimicking a browser that already has the tab open.
 */
async function browserLogin(adapter, platform, dataRoot, options = {}) {
  let authUrl = null
  let callbackPromise = null
  let callbackResolvedAt = 0
  const notifications = []

  const ctx = {
    dataRoot,
    signal: options.signal ?? AbortSignal.timeout(20_000),
    prompt: async () => '',
    notify: (event) => {
      if (event.type === 'auth_url') notifications.push(event.url)
    },
    openExternal: async (rawUrl) => {
      authUrl = new URL(rawUrl)
      if (options.onAuthUrl) await options.onAuthUrl(authUrl, platform)
      if (options.beforeCallback) await options.beforeCallback(authUrl, platform)
      if (options.triggerCallback !== false) {
        const callback = `${platform.state.authInit.redirect_uri}?code=${encodeURIComponent(
          options.code ?? 'mock-code',
        )}&state=${encodeURIComponent(platform.state.authInit.state)}`
        platform.state.callbackUrl = callback
        callbackPromise = fetch(callback, { redirect: 'manual' }).then(async (response) => {
          const resolved = {
            status: response.status,
            location: response.headers.get('location'),
            cacheControl: response.headers.get('cache-control'),
            contentType: response.headers.get('content-type'),
          }
          callbackResolvedAt = Date.now()
          return resolved
        })
      }
      if (options.onOpened) await options.onOpened(authUrl, platform, callbackPromise)
      return true
    },
  }

  let error = null
  try {
    await adapter.login(ctx)
  } catch (err) {
    error = err
  }
  let callback = null
  if (callbackPromise) callback = await callbackPromise
  return { authUrl, callback, callbackResolvedAt, error, notifications, ctx }
}

async function testMetadata() {
  const adapter = createDeepSeekOAuthAdapter()
  assert.equal(adapter.id, 'deepseek-oauth')
  assert.equal(adapter.displayName, 'DeepSeek')
  assert.deepEqual([...adapter.authKinds], ['pkce'])
  assert.equal(adapter.quotaSupport, 'active')
  assert.equal(adapter.usageUrl, 'https://platform.deepseek.com/usage')
  assert.equal(adapter.defaultApi, 'anthropic-messages')
  assert.equal(adapter.refresh, undefined, 'DeepSeek account grants have no refresh path')
  for (const name of ['login', 'logout', 'status', 'listModels', 'forwardRequest', 'readQuota']) {
    assert.equal(typeof adapter[name], 'function', `${name} must be implemented`)
  }
  assert.equal(deepseekOAuthAdapter.id, 'deepseek-oauth')
  assert.deepEqual(
    DEEPSEEK_FALLBACK_MODELS.map((m) => m.id),
    ['deepseek-flash', 'deepseek-v4-pro'],
  )
  assert.deepEqual([...DEEPSEEK_FALLBACK_MODELS[0].input], ['text', 'image'])
  assert.equal(DEEPSEEK_FALLBACK_MODELS[0].contextWindow, 1_048_576)
  assert.equal(DEEPSEEK_FALLBACK_MODELS[0].maxTokens, 65_536)
}

async function testFullPkceLogin() {
  const dataRoot = tempDir()
  const platform = await startMockPlatform({
    onExchange: async (state) => {
      // A second callback while the first one is held must be a late/duplicate
      // request: 410, never a second code delivery.
      const duplicate = await fetch(state.callbackUrl)
      state.duplicateStatus = duplicate.status
    },
  })
  const baseStore = makeStore({ deepseek: { type: 'api_key', key: 'sk-existing-deepseek' } })
  let modifyStartedAt = 0
  let modifyFinishedAt = 0
  const slowStore = {
    ...baseStore,
    async modify(id, fn) {
      modifyStartedAt = Date.now()
      await delay(120)
      const saved = await baseStore.modify(id, fn)
      modifyFinishedAt = Date.now()
      return saved
    },
  }
  const adapter = platformAdapter(platform, slowStore)

  const result = await browserLogin(adapter, platform, dataRoot, {
    beforeCallback: async () => {
      const bad = await fetch(
        `${platform.state.authInit.redirect_uri}?code=mock-code&state=definitely-wrong`,
      )
      assert.equal(bad.status, 400, 'bad state must be rejected with 400')
      assert.equal(bad.headers.get('cache-control'), 'no-store')
    },
  })

  assert.equal(result.error, null, `login must succeed: ${result.error && result.error.message}`)
  assert.equal(result.notifications.length, 1, 'login must notify one auth_url')
  assert.equal(result.notifications[0], result.authUrl.toString())
  assert.ok(result.callback, 'callback response must be observed')
  assert.equal(result.callback.status, 302)
  assert.equal(result.callback.cacheControl, 'no-store')
  assert.ok(modifyStartedAt > 0, 'credential commit must have run')
  assert.ok(modifyFinishedAt > 0, 'credential commit must have finished')

  const init = platform.state.authInit
  const initHeaders = platform.state.authInitHeaders
  const exchange = platform.state.exchange
  const exchangeHeaders = platform.state.exchangeHeaders

  // ── auth_init payload ──
  assert.equal(init.code_challenge_method, 'S256')
  assert.equal(init.code_challenge, crypto.createHash('sha256').update(exchange.code_verifier).digest('base64url'))
  assert.equal(init.state, result.authUrl.searchParams.get('state'))
  assert.equal(init.login_source, 'desktop')
  assert.ok(init.locale === 'zh_CN' || init.locale === 'en_US')
  const redirect = new URL(init.redirect_uri)
  assert.equal(redirect.protocol, 'http:')
  assert.equal(redirect.hostname, '127.0.0.1')
  assert.equal(redirect.pathname, '/oauth/callback')
  assert.ok(Number(redirect.port) > 0)

  // ── platform identity headers ──
  assert.equal(initHeaders['x-client-bundle-id'], '')
  assert.equal(initHeaders['x-client-version'], '0.2.3')
  assert.ok(['desktop-win', 'desktop-mac', 'web'].includes(initHeaders['x-client-platform']))
  assert.equal(initHeaders['x-client-locale'], init.locale)
  assert.match(initHeaders['x-client-timezone-offset'], /^-?\d+$/)
  assert.equal(exchangeHeaders['x-client-version'], '0.2.3')

  // ── auth_exchange payload ──
  assert.equal(exchange.code, 'mock-code')
  assert.match(exchange.code_verifier, /^[A-Za-z0-9_-]{43,}$/)
  assert.equal(exchange.redirect_uri, init.redirect_uri)
  assert.match(exchange.device_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  assert.match(exchange.device_model, /^(linux|win32|darwin)-/)
  assert.ok(exchange.os_version.startsWith(os.platform()))

  // ── credential isolation ──
  const saved = baseStore.map.get('deepseek-oauth')
  assert.ok(saved, 'deepseek-oauth credential must be persisted')
  assert.equal(saved.type, 'oauth')
  assert.equal(saved.access, platform.state.token)
  assert.equal(saved.refresh, '', 'no refresh token for DeepSeek account grants')
  assert.equal(saved.accountLabel, 'DeepSeek Tester')
  assert.equal(saved.plan, 'DeepSeek Account · ¥12.34')
  assert.equal(saved.extra.issuer, platform.origin)
  assert.equal(saved.extra.deviceId, exchange.device_id)
  assert.deepEqual(
    baseStore.map.get('deepseek'),
    { type: 'api_key', key: 'sk-existing-deepseek' },
    'existing API-key credential must be untouched',
  )

  // ── device identity file ──
  const devicePath = path.join(dataRoot, '.oauth-deepseek-device-id')
  assert.ok(fs.existsSync(devicePath), 'device id file must live in the data root')
  assert.equal(fs.readFileSync(devicePath, 'utf8').trim(), exchange.device_id)
  assert.equal(fs.statSync(devicePath).mode & 0o777, 0o600)

  // ── callback is held until the credential commit finishes ──
  assert.ok(result.callback.location, 'successful callback must redirect')
  const completion = new URL(result.callback.location)
  assert.equal(completion.origin, platform.origin)
  assert.equal(completion.pathname, '/dsh/authorized')
  assert.equal(completion.searchParams.get('flow'), 'desktop', 'existing query must be preserved')
  assert.equal(completion.searchParams.get('login_source'), 'desktop')
  assert.equal(platform.state.duplicateStatus, 410, 'late/duplicate callbacks must get 410')
  assert.ok(
    result.callbackResolvedAt >= modifyFinishedAt,
    `the 302 must be sent only after credential persistence (callback ${result.callbackResolvedAt} vs commit ${modifyFinishedAt})`,
  )

  // ── balance lookup carried the bearer token ──
  assert.equal(platform.state.summaryHeader['x-dsh-auth-token'], platform.state.token)

  // ── status projection ──
  const status = await adapter.status({ dataRoot }, saved)
  assert.equal(status.signedIn, true)
  assert.equal(status.status, 'connected')
  assert.equal(status.accountLabel, 'DeepSeek Tester')
  assert.equal(status.plan, 'DeepSeek Account · ¥12.34')

  await platform.close()
}

async function testDeviceIdReuseAndEmptyRoot() {
  const dataRoot = tempDir()
  const platform = await startMockPlatform()
  const store = makeStore()
  const adapter = platformAdapter(platform, store)

  const first = await browserLogin(adapter, platform, dataRoot)
  assert.equal(first.error, null, `first login must succeed: ${first.error && first.error.message}`)
  const firstDeviceId = platform.state.exchange.device_id
  const devicePath = path.join(dataRoot, '.oauth-deepseek-device-id')
  assert.equal(fs.readFileSync(devicePath, 'utf8').trim(), firstDeviceId)

  const second = await browserLogin(adapter, platform, dataRoot)
  assert.equal(second.error, null, `second login must succeed: ${second.error && second.error.message}`)
  assert.equal(platform.state.exchange.device_id, firstDeviceId, 'device id must be reused across logins')
  assert.equal(fs.readFileSync(devicePath, 'utf8').trim(), firstDeviceId)

  // Empty dataRoot ⇒ in-memory UUID, never a file in the current directory.
  const repoLocalDeviceFile = path.join(process.cwd(), '.oauth-deepseek-device-id')
  const existedBefore = fs.existsSync(repoLocalDeviceFile)
  const emptyRoot = await browserLogin(adapter, platform, '')
  assert.equal(emptyRoot.error, null, `login with empty dataRoot must succeed: ${emptyRoot.error && emptyRoot.error.message}`)
  assert.match(
    platform.state.exchange.device_id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    'empty dataRoot must use an in-memory UUID',
  )
  assert.equal(
    fs.existsSync(repoLocalDeviceFile),
    existedBefore,
    'an empty dataRoot must never write the device id into "."',
  )

  await platform.close()
}

async function testEaddrInUseFallback() {
  const blocker = http.createServer((_req, res) => {
    res.writeHead(204)
    res.end()
  })
  await listen(blocker)
  openServers.add(blocker)
  const occupiedPort = blocker.address().port

  const platform = await startMockPlatform()
  const store = makeStore()
  const adapter = platformAdapter(platform, store, { callbackPort: occupiedPort })
  try {
    const result = await browserLogin(adapter, platform, tempDir(), {
      onAuthUrl: async () => {
        const redirect = new URL(platform.state.authInit.redirect_uri)
        assert.notEqual(Number(redirect.port), occupiedPort, 'occupied port must not be reused')
        assert.ok(Number(redirect.port) > 0, 'fallback must bind an ephemeral port')
      },
    })
    assert.equal(result.error, null, `login must fall back to an ephemeral port: ${result.error && result.error.message}`)
    assert.ok(store.map.get('deepseek-oauth'), 'credential must be stored after fallback')
    assert.equal(result.callback.status, 302)
  } finally {
    await closeServer(blocker)
    await platform.close()
  }
}

async function testCancellationFiresAuthCancel() {
  const platform = await startMockPlatform()
  const store = makeStore()
  const adapter = platformAdapter(platform, store)
  const controller = new AbortController()

  const result = await browserLogin(adapter, platform, tempDir(), {
    signal: controller.signal,
    triggerCallback: false,
    onOpened: async () => {
      controller.abort()
    },
  })

  assert.ok(result.error, 'cancelled login must reject')
  assert.match(result.error.message, /cancel/i)
  assert.ok(platform.state.cancel, 'cancellation must notify the Platform')
  assert.equal(platform.state.cancel.authorize_id, 'authorize-abc-123')
  assert.match(platform.state.cancel.code_verifier, /^[A-Za-z0-9_-]{43,}$/)
  assert.equal(store.map.has('deepseek-oauth'), false, 'cancelled login must not persist a credential')
  await platform.close()
}

async function testAuthorizeUrlValidation() {
  {
    const platform = await startMockPlatform({ authorizeUrlOrigin: 'http://127.0.0.2:9' })
    const store = makeStore()
    const result = await browserLogin(platformAdapter(platform, store), platform, tempDir())
    assert.ok(result.error, 'mismatched authorize_url origin must reject')
    assert.match(result.error.message, /authorize_url/i)
    assert.match(result.error.message, /origin/i)
    assert.equal(store.map.has('deepseek-oauth'), false)
    await platform.close()
  }

  {
    const platform = await startMockPlatform({ authorizeUrlPath: '/dsh/not-authorize' })
    const store = makeStore()
    const result = await browserLogin(platformAdapter(platform, store), platform, tempDir())
    assert.ok(result.error, 'wrong authorize_url path must reject')
    assert.match(result.error.message, /authorize_url/i)
    assert.match(result.error.message, /path/i)
    await platform.close()
  }

  {
    const platform = await startMockPlatform({ authorizedUrlPath: '/dsh/not-authorized' })
    const store = makeStore()
    const result = await browserLogin(platformAdapter(platform, store), platform, tempDir())
    assert.ok(result.error, 'wrong authorized_url path must reject')
    assert.match(result.error.message, /authorized_url/i)
    assert.equal(store.map.has('deepseek-oauth'), false)
    assert.ok(result.callback, 'browser must receive an error page')
    assert.equal(result.callback.status, 200)
    assert.match(result.callback.contentType, /text\/html/)
    await platform.close()
  }
}

async function testEnvelopeErrors() {
  {
    const platform = await startMockPlatform({ authInitEnvelope: { code: 40003, data: { biz_code: 40003 } } })
    const result = await browserLogin(platformAdapter(platform, makeStore()), platform, tempDir())
    assert.ok(result.error instanceof OAuthCredentialExpiredError, 'code 40003 must be an expired error')
    await platform.close()
  }

  {
    const platform = await startMockPlatform({ authInitStatus: 401 })
    const result = await browserLogin(platformAdapter(platform, makeStore()), platform, tempDir())
    assert.ok(result.error instanceof OAuthCredentialExpiredError, 'HTTP 401 must be an expired error')
    await platform.close()
  }

  {
    const platform = await startMockPlatform({
      authInitEnvelope: { code: 0, data: { biz_code: 40001, biz_msg: 'nope' } },
    })
    const result = await browserLogin(platformAdapter(platform, makeStore()), platform, tempDir())
    assert.ok(result.error, 'non-zero biz_code must reject')
    assert.match(result.error.message, /biz_code=40001/)
    await platform.close()
  }
}

async function testInvalidTokenIsSanitized() {
  const platform = await startMockPlatform({ token: 'not printable token' })
  const store = makeStore()
  const adapter = platformAdapter(platform, store)
  const result = await browserLogin(adapter, platform, tempDir())
  assert.ok(result.error, 'invalid token must reject')
  assert.match(result.error.message, /valid access token/i)
  assert.equal(store.map.has('deepseek-oauth'), false)
  assert.ok(result.callback, 'browser must receive the exchange failure page')
  assert.equal(result.callback.status, 200)
  assert.match(result.callback.contentType, /text\/html/)
  await platform.close()
}

async function testAccountLabelAndBalanceFallbacks() {
  const platform = await startMockPlatform({
    user: null,
    summary: { normal_wallets: [], bonus_wallets: [{ currency: 'USD', balance: 5 }] },
  })
  const store = makeStore()
  const result = await browserLogin(platformAdapter(platform, store), platform, tempDir())
  assert.equal(result.error, null, `login must succeed: ${result.error && result.error.message}`)
  assert.equal(platform.state.currentHeader['x-dsh-auth-token'], platform.state.token)
  assert.equal(platform.state.summaryHeader['x-dsh-auth-token'], platform.state.token)
  const saved = store.map.get('deepseek-oauth')
  assert.equal(saved.accountLabel, 'Fallback User', 'users/current must populate a missing label')
  assert.equal(saved.plan, 'DeepSeek Account · $5.00')
  await platform.close()

  const failingSummary = await startMockPlatform({ user: null, summaryStatus: 500 })
  const failingStore = makeStore()
  const failing = await browserLogin(platformAdapter(failingSummary, failingStore), failingSummary, tempDir())
  assert.equal(failing.error, null, `login must survive a summary failure: ${failing.error && failing.error.message}`)
  assert.equal(failingStore.map.get('deepseek-oauth').plan, 'DeepSeek Account', 'summary failure falls back')
  await failingSummary.close()
}

async function testListModels() {
  // ── valid payload ──
  {
    const platform = await startMockPlatform()
    const adapter = platformAdapter(platform, makeStore(), { modelsUrl: `${platform.origin}/models` })
    const models = await adapter.listModels({ dataRoot: tempDir() }, { type: 'oauth', access: 'tok-list-secret' })
    assert.equal(platform.state.modelsHeader['x-dsh-auth-token'], 'tok-list-secret')
    assert.match(platform.state.modelsHeader['user-agent'], /^deepseek-harness\/0\.2\.3 /)
    assert.equal(platform.state.modelsHeader.accept, 'application/json')
    assert.deepEqual(
      models.map((m) => m.id),
      ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-no-caps'],
      'dedupe + unsupported capability filtering',
    )
    const flash = models[0]
    assert.equal(flash.name, 'DeepSeek-V4.1-Flash')
    assert.equal(flash.api, 'anthropic-messages')
    assert.equal(flash.reasoning, true)
    assert.deepEqual([...flash.input], ['text', 'image'])
    assert.equal(flash.contextWindow, 1_048_576)
    assert.equal(flash.maxTokens, 65_536)
    const pro = models[1]
    assert.equal(pro.name, 'DeepSeek-V4-Pro', 'names are trimmed')
    assert.equal(pro.contextWindow, 123)
    assert.equal(pro.maxTokens, 45)
    assert.deepEqual([...models[2].input], ['image'], 'input modalities are intersected with text/image')
    await platform.close()
  }

  // ── HTTP 500 ──
  {
    const platform = await startMockPlatform({ modelsStatus: 500, modelsBody: { error: 'boom' } })
    const adapter = platformAdapter(platform, makeStore(), { modelsUrl: `${platform.origin}/models` })
    const models = await adapter.listModels({ dataRoot: tempDir() }, { type: 'oauth', access: 'tok' })
    assert.deepEqual(
      models.map((m) => m.id),
      DEEPSEEK_FALLBACK_MODELS.map((m) => m.id),
    )
    await platform.close()
  }

  // ── network failure ──
  {
    const adapter = createDeepSeekOAuthAdapter({
      fetchFn: async () => {
        throw new Error('network down')
      },
      modelsUrl: 'http://127.0.0.1:1/models',
      credentialStore: makeStore(),
    })
    const models = await adapter.listModels({ dataRoot: tempDir() }, { type: 'oauth', access: 'tok' })
    assert.deepEqual(
      models.map((m) => m.id),
      DEEPSEEK_FALLBACK_MODELS.map((m) => m.id),
    )
  }

  // ── empty and malformed payloads ──
  for (const body of [{ data: [] }, { data: [{ name: 'no-id' }, null, 'row', { id: '   ' }] }, {}]) {
    const adapter = createDeepSeekOAuthAdapter({
      fetchFn: async () => new Response(JSON.stringify(body), { status: 200 }),
      modelsUrl: 'http://127.0.0.1:1/models',
      credentialStore: makeStore(),
    })
    const models = await adapter.listModels({ dataRoot: tempDir() }, { type: 'oauth', access: 'tok' })
    assert.deepEqual(
      models.map((m) => m.id),
      DEEPSEEK_FALLBACK_MODELS.map((m) => m.id),
      `malformed payload ${JSON.stringify(body)} must fall back`,
    )
  }
}

async function testListModelsCapabilityWireShapes() {
  // DeepSeek's real `GET /models` returns `api_capabilities` as an OBJECT map,
  // not an array. Array-only parsing silently dropped every real model.
  const body = {
    data: [
      {
        id: 'ds-object-caps',
        name: 'Object Caps',
        api_capabilities: { anthropic_messages: { system_prompt_update: 'in-history' } },
      },
      { id: 'ds-legacy-array-caps', name: 'Legacy Array', api_capabilities: ['anthropic_messages'] },
      { id: 'ds-openai-only', name: 'OpenAI only', api_capabilities: { openai_completions: {} } },
      { id: 'ds-null-caps', name: 'Null caps', api_capabilities: { anthropic_messages: null } },
      { id: 'ds-false-caps', name: 'False caps', api_capabilities: { anthropic_messages: false } },
      { id: 'ds-primitive-caps', name: 'Primitive caps', api_capabilities: 'anthropic_messages' },
    ],
  }
  const adapter = createDeepSeekOAuthAdapter({
    fetchFn: async () => new Response(JSON.stringify(body), { status: 200 }),
    modelsUrl: 'http://127.0.0.1:1/models',
    credentialStore: makeStore(),
  })
  const models = await adapter.listModels({ dataRoot: tempDir() }, { type: 'oauth', access: 'tok' })
  assert.deepEqual(
    models.map((m) => m.id),
    ['ds-object-caps', 'ds-legacy-array-caps'],
    'object-form and array-form anthropic_messages are accepted; unsupported/absent/null/false/primitive are skipped',
  )
}

async function testListModelsPreAbortedSignal() {
  // A pre-aborted ctx.signal must fall back cleanly and arm no timer that could
  // keep the process alive.
  const realSetTimeout = globalThis.setTimeout
  let armedTimers = 0
  let observedAborted = null
  globalThis.setTimeout = (...args) => {
    armedTimers += 1
    return realSetTimeout(...args)
  }
  const controller = new AbortController()
  controller.abort()
  const startedAt = Date.now()
  try {
    const adapter = createDeepSeekOAuthAdapter({
      fetchFn: async (_url, init) => {
        observedAborted = init && init.signal ? init.signal.aborted : null
        throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      },
      modelsUrl: 'http://127.0.0.1:1/models',
      credentialStore: makeStore(),
    })
    const models = await adapter.listModels(
      { dataRoot: tempDir(), signal: controller.signal },
      { type: 'oauth', access: 'tok' },
    )
    assert.equal(observedAborted, true, 'the forwarded signal must already be aborted')
    assert.equal(armedTimers, 0, 'a pre-aborted signal must not arm a deadline timer')
    assert.deepEqual(
      models.map((m) => m.id),
      DEEPSEEK_FALLBACK_MODELS.map((m) => m.id),
      'a pre-aborted listModels must fall back to the static models',
    )
    assert.ok(Date.now() - startedAt < 2_000, 'a pre-aborted listModels must not hang')
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

async function testWalletLabelPositiveBalancePreference() {
  // Multiple wallets: prefer a funded one over a zero-balance one.
  {
    const platform = await startMockPlatform({
      summary: {
        normal_wallets: [
          { currency: 'CNY', balance: 0 },
          { currency: 'USD', balance: 12.5 },
        ],
      },
    })
    const store = makeStore()
    const result = await browserLogin(platformAdapter(platform, store), platform, tempDir())
    assert.equal(result.error, null, `login must succeed: ${result.error && result.error.message}`)
    assert.equal(
      store.map.get('deepseek-oauth').plan,
      'DeepSeek Account · $12.50',
      'the funded wallet wins over the zero-balance wallet',
    )
    await platform.close()
  }

  // Funded wallet in the bonus group arrives after a zero-balance normal one.
  {
    const platform = await startMockPlatform({
      summary: {
        normal_wallets: [{ currency: 'CNY', balance: '0.00' }],
        bonus_wallets: [{ currency: 'USD', balance: '12.50' }],
      },
    })
    const store = makeStore()
    const result = await browserLogin(platformAdapter(platform, store), platform, tempDir())
    assert.equal(result.error, null, `login must succeed: ${result.error && result.error.message}`)
    assert.equal(store.map.get('deepseek-oauth').plan, 'DeepSeek Account · $12.50')
    await platform.close()
  }

  // All balances zero ⇒ fall back to the first valid wallet.
  {
    const platform = await startMockPlatform({
      summary: {
        normal_wallets: [
          { currency: 'CNY', balance: 0 },
          { currency: 'USD', balance: 0 },
        ],
      },
    })
    const store = makeStore()
    const result = await browserLogin(platformAdapter(platform, store), platform, tempDir())
    assert.equal(result.error, null, `login must succeed: ${result.error && result.error.message}`)
    assert.equal(store.map.get('deepseek-oauth').plan, 'DeepSeek Account · ¥0.00')
    await platform.close()
  }
}

async function testForwardRequest() {
  const makeAdapter = (apiBaseUrl) => {
    const calls = []
    const fetchFn = async (url, init) => {
      calls.push({ url, init })
      return new Response('{}', { status: 200 })
    }
    return { adapter: createDeepSeekOAuthAdapter({ apiBaseUrl, fetchFn }), calls }
  }
  let responseSeen = 0
  const signal = new AbortController().signal
  const ctx = {
    dataRoot: tempDir(),
    signal,
    getCredential: async () => ({ type: 'oauth', access: 'tok-forward-secret' }),
    forceRefresh: async () => ({ type: 'oauth', access: 'tok-forward-secret' }),
    onResponse: async () => {
      responseSeen += 1
    },
  }

  // Base without /v1: a bare /messages gains exactly one /v1.
  {
    const { adapter, calls } = makeAdapter('https://api.deepseek.com/anthropic')
    await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/messages',
      search: '?beta=true',
      headers: {
        authorization: 'Bearer inbound',
        'x-api-key': 'inbound-key',
        'x-dsh-auth-token': 'inbound-token',
        cookie: 'inbound=cookie',
        'content-type': 'application/json',
      },
      body: new Uint8Array([1, 2, 3]),
    })
    assert.equal(calls[0].url, 'https://api.deepseek.com/anthropic/v1/messages?beta=true')
    const headers = calls[0].init.headers
    assert.equal(headers['x-dsh-auth-token'], 'tok-forward-secret', 'our token wins')
    assert.equal(headers.authorization, undefined)
    assert.equal(headers['x-api-key'], undefined)
    assert.equal(headers.cookie, undefined)
    assert.equal(headers['anthropic-version'], '2023-06-01')
    assert.match(headers['user-agent'], /^deepseek-harness\/0\.2\.3 /)
    assert.equal(headers['content-type'], 'application/json')
    assert.equal(calls[0].init.redirect, 'error')
    assert.equal(calls[0].init.signal, signal)
    assert.ok(Buffer.isBuffer(calls[0].init.body), 'non-empty body is forwarded as a Buffer')

    // Already versioned path: no /v1/v1 duplication.
    await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/v1/messages',
      search: '',
      headers: { 'anthropic-version': '2024-01-01' },
      body: new Uint8Array(),
    })
    assert.equal(calls[1].url, 'https://api.deepseek.com/anthropic/v1/messages')
    assert.equal(calls[1].init.headers['anthropic-version'], '2024-01-01', 'inbound version is preserved')
    assert.equal(calls[1].init.body, undefined, 'empty body is omitted')
    assert.ok(responseSeen >= 2, 'onResponse must be invoked')
  }

  // Base already ends with /v1.
  {
    const { adapter, calls } = makeAdapter('https://api.deepseek.com/anthropic/v1/')
    await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/v1/messages',
      search: '',
      headers: {},
      body: new Uint8Array(),
    })
    assert.equal(calls[0].url, 'https://api.deepseek.com/anthropic/v1/messages', 'no /v1/v1 and no trailing slash')
    await adapter.forwardRequest(ctx, {
      method: 'GET',
      path: 'models',
      search: '',
      headers: {},
      body: new Uint8Array(),
    })
    assert.equal(calls[1].url, 'https://api.deepseek.com/anthropic/v1/models', 'relative paths are normalized')
    await adapter.forwardRequest(ctx, {
      method: 'GET',
      path: '/v1',
      search: '',
      headers: {},
      body: new Uint8Array(),
    })
    assert.equal(calls[2].url, 'https://api.deepseek.com/anthropic/v1/')
  }

  // Refuses an api_key credential.
  {
    const adapter = createDeepSeekOAuthAdapter({ fetchFn: async () => new Response('{}') })
    let rejected = null
    try {
      await adapter.forwardRequest(
        { ...ctx, getCredential: async () => ({ type: 'api_key', key: 'sk-x' }) },
        { method: 'POST', path: '/v1/messages', search: '', headers: {}, body: new Uint8Array() },
      )
    } catch (err) {
      rejected = err
    }
    assert.ok(rejected, 'api_key credentials must not be forwarded')
    assert.match(rejected.message, /sign-in required/i)
  }

  // Refuses 302 redirects at the transport level and never echoes the token.
  {
    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'https://elsewhere.example/' })
      res.end()
    })
    await listen(redirectServer)
    openServers.add(redirectServer)
    try {
      const adapter = createDeepSeekOAuthAdapter({
        apiBaseUrl: `http://127.0.0.1:${redirectServer.address().port}`,
        credentialStore: makeStore(),
      })
      let rejected = null
      try {
        await adapter.forwardRequest(
          { ...ctx, getCredential: async () => ({ type: 'oauth', access: 'super-secret-oauth-token' }) },
          { method: 'POST', path: '/v1/messages', search: '', headers: {}, body: new Uint8Array() },
        )
      } catch (err) {
        rejected = err
      }
      assert.ok(rejected, 'redirect: error must refuse the 302')
      assert.ok(!rejected.message.includes('super-secret-oauth-token'), 'tokens must never appear in errors')
    } finally {
      await closeServer(redirectServer)
    }
  }
}

async function testReadQuota() {
  // Pure parser: aggregates normal+bonus per currency, prefers positive currencies.
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  const snap = parseDeepSeekBalanceQuota({ normal_wallets: [{ currency: 'CNY', balance: 0 }, { currency: 'USD', balance: 10 }], bonus_wallets: [{ currency: 'USD', balance: '2.5' }] }, { nowMs: now })
  assert.equal(snap.providerId, 'deepseek-oauth')
  assert.equal(snap.status, 'ok')
  assert.equal(snap.windows.length, 1)
  assert.equal(snap.windows[0].id, 'deepseek-balance-usd')
  assert.equal(snap.windows[0].amount, 12.5)
  assert.equal(snap.windows[0].display, '$12.50')
  assert.equal(snap.windows[0].note, 'Bonus $2.50')
  assert.equal(snap.readAt, new Date(now).toISOString())
  const zero = parseDeepSeekBalanceQuota({ normal_wallets: [{ currency: 'CNY', balance: 0 }, { currency: 'USD', balance: 0 }] }, { nowMs: now })
  assert.equal(zero.windows.length, 1)
  assert.equal(zero.windows[0].unit, 'CNY')
  assert.equal(zero.windows[0].status, 'warn')
  assert.equal(parseDeepSeekBalanceQuota(undefined, { nowMs: now }).status, 'unavailable')

  // Live readQuota via injected fetch.
  const cred = { type: 'oauth', access: 'tok-quota' }
  {
    const calls = []
    const adapter = createDeepSeekOAuthAdapter({ fetchFn: async (url, init) => { calls.push({ url: String(url), init }); return new Response(JSON.stringify({ code: 0, data: { biz_data: { normal_wallets: [{ currency: 'CNY', balance: 12.34 }] } } }), { status: 200 }) } })
    const q = await adapter.readQuota({ dataRoot: tempDir() }, cred)
    assert.equal(calls[0].url, 'https://platform.deepseek.com/api/v0/users/get_user_summary')
    assert.equal(calls[0].init.redirect, 'error')
    assert.equal(q.windows[0].amount, 12.34)
    assert.equal(q.windows[0].display, '¥12.34')
  }
  {
    const adapter = createDeepSeekOAuthAdapter({ fetchFn: async () => new Response('no', { status: 401 }) })
    await assert.rejects(() => adapter.readQuota({ dataRoot: tempDir() }, cred), (e) => e instanceof OAuthCredentialExpiredError)
  }
  {
    const adapter = createDeepSeekOAuthAdapter({ fetchFn: async () => new Response(JSON.stringify({ code: 40003, data: {} }), { status: 200 }) })
    await assert.rejects(() => adapter.readQuota({ dataRoot: tempDir() }, cred), (e) => e instanceof OAuthCredentialExpiredError)
  }
}

async function testLogout() {
  const platform = await startMockPlatform()
  const store = makeStore({
    'deepseek-oauth': { type: 'oauth', access: 'tok-logout-secret', extra: { issuer: platform.origin } },
    deepseek: { type: 'api_key', key: 'sk-existing-deepseek' },
  })
  const adapter = platformAdapter(platform, store)

  await adapter.logout({ dataRoot: tempDir() })
  assert.ok(platform.state.logoutHeader, 'logout must call the Platform')
  assert.equal(platform.state.logoutHeader['x-dsh-auth-token'], 'tok-logout-secret')
  assert.equal(platform.state.logoutHeader['x-client-version'], '0.2.3')
  assert.deepEqual(store.map.get('deepseek'), { type: 'api_key', key: 'sk-existing-deepseek' })

  platform.state.logoutStatus = 500
  await adapter.logout({ dataRoot: tempDir() })
  assert.equal(platform.state.logoutStatus, 500, 'remote failure must not reject local logout')

  const emptyStore = makeStore({ deepseek: { type: 'api_key', key: 'sk-only' } })
  await platformAdapter(platform, emptyStore).logout({ dataRoot: tempDir() })
  assert.deepEqual(emptyStore.map.get('deepseek'), { type: 'api_key', key: 'sk-only' })

  await platform.close()
}

async function main() {
  try {
    await test('adapter metadata', testMetadata)
    await test('full loopback PKCE login, isolation and held callback', testFullPkceLogin)
    await test('device id persistence, reuse and empty dataRoot', testDeviceIdReuseAndEmptyRoot)
    await test('EADDRINUSE falls back to an ephemeral port', testEaddrInUseFallback)
    await test('cancellation fires auth_cancel and stores nothing', testCancellationFiresAuthCancel)
    await test('authorize/authorized URL validation', testAuthorizeUrlValidation)
    await test('platform envelope errors', testEnvelopeErrors)
    await test('invalid token fails with a sanitized error page', testInvalidTokenIsSanitized)
    await test('account label and balance fallbacks', testAccountLabelAndBalanceFallbacks)
    await test('listModels parsing and fallbacks', testListModels)
    await test('listModels api_capabilities wire shapes', testListModelsCapabilityWireShapes)
    await test('listModels pre-aborted ctx.signal', testListModelsPreAbortedSignal)
    await test('wallet label prefers a funded wallet', testWalletLabelPositiveBalancePreference)
    await test('forwardRequest token injection, header stripping and paths', testForwardRequest)
    await test('logout is best-effort', testLogout)
    await test('readQuota live balance, bonus note, 401/code 40003 expired', testReadQuota)
  } finally {
    for (const server of [...openServers]) await closeServer(server)
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // Disposable fixture.
      }
    }
  }
  console.log(`${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('Fatal:', err && err.stack ? err.stack : err)
  console.log(`${passed} passed, ${failed + 1} failed`)
  process.exit(1)
})
