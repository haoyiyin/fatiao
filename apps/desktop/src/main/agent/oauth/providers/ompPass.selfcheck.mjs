/**
 * Selfcheck for the OMP Pass (Stencil Cloud) OAuth adapter.
 *
 * Why: OMP Pass combines PKCE loopback login, rotating refresh tokens,
 * protocol-aware forwarding, live model discovery and hybrid quota parsing.
 * A regression in any of these either logs users out (refresh rotation),
 * leaks tokens, or breaks model routing/quotas.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/oauth/providers/ompPass.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import * as http from 'node:http'
import * as crypto from 'node:crypto'
import {
  createOmpPassOAuthAdapter,
  getOmpPassClientVersion,
  setOmpPassClientVersion,
  OMP_PASS_DEFAULT_CLIENT_VERSION,
  OMP_PASS_FALLBACK_MODELS,
  OMP_PASS_PROVIDER_ID,
} from './ompPass.ts'
import { isFallbackModelList } from './shared.ts'
import { OAuthCredentialExpiredError } from '../types.ts'

let checks = 0
function check(cond, msg) {
  assert.ok(cond, msg)
  checks++
}
function eq(a, b, msg) {
  assert.deepEqual(a, b, msg)
  checks++
}

function makeStore(initial) {
  let value = initial
  return {
    get current() { return value },
    set current(v) { value = v },
    async read(id) {
      if (id !== OMP_PASS_PROVIDER_ID) return undefined
      return value
    },
    async list() {
      return value ? [{ providerId: OMP_PASS_PROVIDER_ID, type: value.type }] : []
    },
    async modify(id, fn) {
      if (id !== OMP_PASS_PROVIDER_ID) return undefined
      const next = await fn(value)
      value = next
      return value
    },
    async delete(id) {
      if (id === OMP_PASS_PROVIDER_ID) value = undefined
    },
  }
}

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
  })
}

function b64urlSha256(input) {
  return crypto.createHash('sha256').update(input).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

const FIXED_NOW = 1_760_000_000_000

// ---------------------------------------------------------------------------
// 1. Identity and client version
// ---------------------------------------------------------------------------
{
  eq(OMP_PASS_PROVIDER_ID, 'omp-pass')
  eq(OMP_PASS_DEFAULT_CLIENT_VERSION, '19.8.2')
  eq(getOmpPassClientVersion(), '19.8.2')
  const adapter = createOmpPassOAuthAdapter()
  eq(adapter.id, 'omp-pass')
  eq(adapter.displayName, 'OMP Pass')
  eq(adapter.authKinds, ['pkce'])
  eq(adapter.quotaSupport, 'hybrid')
  eq(adapter.defaultApi, 'openai-completions')
  eq(adapter.usageUrl, 'https://pass.omp.sh')
  setOmpPassClientVersion('  20.1.0  ')
  eq(getOmpPassClientVersion(), '20.1.0')
  assert.throws(() => setOmpPassClientVersion('   '))
  assert.throws(() => setOmpPassClientVersion(''))
  checks += 2
  setOmpPassClientVersion(OMP_PASS_DEFAULT_CLIENT_VERSION)

  const ids = OMP_PASS_FALLBACK_MODELS.map((m) => `${m.id}=${m.api}`)
  for (const expected of [
    'openai/gpt-6.3-astra=openai-responses',
    'openai/gpt-6.2-sol=openai-responses',
    'anthropic/claude-opus-5-5=anthropic-messages',
    'anthropic/claude-sonnet-5-5=anthropic-messages',
    'anthropic/claude-haiku-5-5=anthropic-messages',
    'google/gemini-4-neon=openai-completions',
    'google/gemini-4-carbon=openai-completions',
    'google/gemini-4-hydrogen=openai-completions',
    'deepseek/deepseek-v4.1-flash=openai-completions',
  ]) {
    check(ids.includes(expected), `fallback model missing: ${expected}`)
  }
}

// ---------------------------------------------------------------------------
// 2. PKCE login + loopback callback + userinfo
// ---------------------------------------------------------------------------
{
  const store = makeStore(undefined)
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    if (String(url) === 'https://auth.example/oauth/token') {
      return new Response(JSON.stringify({
        access_token: 'access-login',
        refresh_token: 'refresh-login',
        expires_in: 3600,
        token_type: 'Bearer',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (String(url) === 'https://auth.example/oauth/userinfo') {
      return new Response(JSON.stringify({ email: 'user@example.com', sub: 'sub-123' }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const adapter = createOmpPassOAuthAdapter({
    authBaseUrl: 'https://auth.example',
    cloudBaseUrl: 'https://cloud.example',
    callbackPort: 0,
    fetchImpl,
    nowMs: () => FIXED_NOW,
    credentialStore: store,
  })
  let authUrl
  const notified = []
  const loginPromise = adapter.login({
    dataRoot: '/tmp/omp',
    signal: new AbortController().signal,
    prompt: () => new Promise(() => {}),
    notify: (ev) => { notified.push(ev) },
    openExternal: async (url) => {
      authUrl = url
      const parsed = new URL(url)
      const redirectUri = parsed.searchParams.get('redirect_uri')
      const state = parsed.searchParams.get('state')
      setTimeout(() => {
        httpGet(`${redirectUri}?code=loopback-code&state=${encodeURIComponent(state)}`).catch(() => {})
      }, 10)
      return true
    },
  })
  await loginPromise
  check(authUrl.startsWith('https://auth.example/oauth/authorize?'), 'authorize url')
  const authParsed = new URL(authUrl)
  eq(authParsed.searchParams.get('response_type'), 'code')
  eq(authParsed.searchParams.get('client_id'), 'omp')
  eq(authParsed.searchParams.get('scope'), 'openid profile email offline_access')
  eq(authParsed.searchParams.get('code_challenge_method'), 'S256')
  check(authParsed.searchParams.get('redirect_uri').startsWith('http://127.0.0.1:'), 'loopback redirect')
  check(authParsed.searchParams.get('redirect_uri').endsWith('/callback'), 'callback path')
  check((authParsed.searchParams.get('state') ?? '').length > 10, 'state present')
  check((authParsed.searchParams.get('code_challenge') ?? '').length > 10, 'challenge present')
  eq(notified[0].type, 'auth_url')
  eq(notified[0].url, authUrl)

  const tokenCall = calls.find((c) => c.url === 'https://auth.example/oauth/token')
  check(tokenCall, 'token exchange called')
  eq(tokenCall.init.redirect, 'error')
  check(tokenCall.init.headers['Content-Type'].includes('application/x-www-form-urlencoded'), 'form content type')
  const tokenBody = new URLSearchParams(tokenCall.init.body)
  eq(tokenBody.get('grant_type'), 'authorization_code')
  eq(tokenBody.get('code'), 'loopback-code')
  eq(tokenBody.get('client_id'), 'omp')
  const verifier = tokenBody.get('code_verifier')
  check(verifier && verifier.length > 20, 'verifier present')
  eq(b64urlSha256(verifier), authParsed.searchParams.get('code_challenge'), 'PKCE S256')
  eq(tokenBody.get('redirect_uri'), authParsed.searchParams.get('redirect_uri'))

  const userinfoCall = calls.find((c) => c.url === 'https://auth.example/oauth/userinfo')
  check(userinfoCall, 'userinfo called')
  eq(userinfoCall.init.headers.Authorization, 'Bearer access-login')
  eq(userinfoCall.init.redirect, 'error')

  const saved = store.current
  check(saved, 'credential persisted')
  eq(saved.type, 'oauth')
  eq(saved.access, 'access-login')
  eq(saved.refresh, 'refresh-login')
  eq(saved.expires, FIXED_NOW + 3600_000)
  eq(saved.accountLabel, 'user@example.com')
  eq(saved.extra.accountId, 'sub-123')
  eq(saved.extra.email, 'user@example.com')
  adapter.dispose()
}

// ---------------------------------------------------------------------------
// 2b. Manual paste fallback: code#state, full redirect URL, invalid state
// ---------------------------------------------------------------------------
{
  async function manualLogin(pasteFn) {
    const store = makeStore(undefined)
    let seenCode = null
    const fetchImpl = async (url, init = {}) => {
      if (String(url) === 'https://auth.example/oauth/token') {
        const body = new URLSearchParams(init.body)
        seenCode = body.get('code')
        return new Response(JSON.stringify({ access_token: 'manual-access', refresh_token: 'manual-refresh', expires_in: 60 }), { status: 200 })
      }
      if (String(url) === 'https://auth.example/oauth/userinfo') {
        return new Response(JSON.stringify({ sub: 'manual-sub' }), { status: 200 })
      }
      throw new Error(`unexpected ${url}`)
    }
    const adapter = createOmpPassOAuthAdapter({
      authBaseUrl: 'https://auth.example',
      cloudBaseUrl: 'https://cloud.example',
      callbackPort: 0,
      fetchImpl,
      nowMs: () => FIXED_NOW,
      credentialStore: store,
    })
    let authUrl
    const promise = adapter.login({
      dataRoot: '/tmp/omp',
      signal: new AbortController().signal,
      prompt: async () => pasteFn(authUrl),
      notify: () => {},
      openExternal: async (url) => { authUrl = url; return true },
    })
    return { promise, adapter, store, getSeenCode: () => seenCode }
  }

  {
    const r = await manualLogin((authUrl) => {
      const state = new URL(authUrl).searchParams.get('state')
      return `manual-code#${state}`
    })
    await r.promise
    eq(r.getSeenCode(), 'manual-code')
    eq(r.store.current.extra.accountId, 'manual-sub')
    r.adapter.dispose()
  }
  {
    const r = await manualLogin((authUrl) => {
      const u = new URL(authUrl)
      const state = u.searchParams.get('state')
      const redirect = u.searchParams.get('redirect_uri')
      return `${redirect}?code=url-code&state=${encodeURIComponent(state)}`
    })
    await r.promise
    eq(r.getSeenCode(), 'url-code')
    r.adapter.dispose()
  }
  {
    const r = await manualLogin(() => 'raw-only-code')
    await r.promise
    eq(r.getSeenCode(), 'raw-only-code')
    r.adapter.dispose()
  }
  {
    const r = await manualLogin(() => 'some-code#wrong-state')
    await assert.rejects(r.promise, /state/i)
    checks++
    r.adapter.dispose()
  }
}

// ---------------------------------------------------------------------------
// 3. Refresh rotation, logout race, invalid_grant, transient error
// ---------------------------------------------------------------------------
{
  const baseCred = {
    type: 'oauth',
    access: 'old-access',
    refresh: 'old-refresh',
    expires: FIXED_NOW + 1000,
    accountLabel: 'user@example.com',
    extra: { accountId: 'sub-123' },
  }

  // rotation + keep old refresh if omitted
  {
    const store = makeStore({ ...baseCred, extra: { ...baseCred.extra } })
    let tokenBody
    const fetchImpl = async (url, init = {}) => {
      if (String(url) === 'https://auth.example/oauth/token') {
        tokenBody = new URLSearchParams(init.body)
        eq(init.redirect, 'error')
        return new Response(JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 7200 }), { status: 200 })
      }
      throw new Error(`unexpected ${url}`)
    }
    const adapter = createOmpPassOAuthAdapter({
      authBaseUrl: 'https://auth.example',
      cloudBaseUrl: 'https://cloud.example',
      fetchImpl,
      nowMs: () => FIXED_NOW,
      credentialStore: store,
    })
    eq(tokenBody, undefined)
    check(adapter.needsRefresh(baseCred, FIXED_NOW), 'expires within 5m needs refresh')
    check(adapter.needsRefresh({ ...baseCred, expires: FIXED_NOW + 300_000 }, FIXED_NOW), 'boundary <= 300000 needs refresh')
    check(!adapter.needsRefresh({ ...baseCred, expires: FIXED_NOW + 300_001 }, FIXED_NOW), 'beyond skew no refresh')
    check(!adapter.needsRefresh({ type: 'oauth', access: 'x' }, FIXED_NOW), 'missing expires no refresh')
    const out = await adapter.refresh({ dataRoot: '/tmp', signal: new AbortController().signal }, baseCred)
    eq(tokenBody.get('grant_type'), 'refresh_token')
    eq(tokenBody.get('refresh_token'), 'old-refresh')
    eq(tokenBody.get('client_id'), 'omp')
    eq(out.access, 'new-access')
    eq(out.refresh, 'new-refresh')
    eq(out.expires, FIXED_NOW + 7200_000)
    eq(store.current.access, 'new-access')
    eq(store.current.accountLabel, 'user@example.com')
    eq(store.current.extra.accountId, 'sub-123')

    // rotated token omitted refresh_token -> keep old refresh
    store.current = { ...store.current, access: 'old-access-2', refresh: 'keep-refresh' }
    const fetchImpl2 = async () =>
      new Response(JSON.stringify({ access_token: 'new-access-2', expires_in: 1000 }), { status: 200 })
    const adapter2 = createOmpPassOAuthAdapter({
      authBaseUrl: 'https://auth.example',
      cloudBaseUrl: 'https://cloud.example',
      fetchImpl: fetchImpl2,
      nowMs: () => FIXED_NOW,
      credentialStore: store,
    })
    const out2 = await adapter2.refresh({ dataRoot: '/tmp', signal: new AbortController().signal }, store.current)
    eq(out2.refresh, 'keep-refresh')
    eq(out2.access, 'new-access-2')
    adapter.dispose()
    adapter2.dispose()
  }

  // logout race: entry removed while refreshing must not resurrect
  {
    const store = makeStore({ ...baseCred, extra: { ...baseCred.extra } })
    const fetchImpl = async () => {
      await store.delete(OMP_PASS_PROVIDER_ID)
      return new Response(JSON.stringify({ access_token: 'ghost', refresh_token: 'ghost-r', expires_in: 3600 }), { status: 200 })
    }
    const adapter = createOmpPassOAuthAdapter({
      authBaseUrl: 'https://auth.example',
      cloudBaseUrl: 'https://cloud.example',
      fetchImpl,
      nowMs: () => FIXED_NOW,
      credentialStore: store,
    })
    await assert.rejects(
      adapter.refresh({ dataRoot: '/tmp', signal: new AbortController().signal }, baseCred),
      (e) => e instanceof OAuthCredentialExpiredError,
    )
    checks++
    eq(store.current, undefined, 'logout race must not resurrect credential')
    adapter.dispose()
  }

  // invalid_grant -> OAuthCredentialExpiredError
  {
    const store = makeStore({ ...baseCred, extra: { ...baseCred.extra } })
    const adapter = createOmpPassOAuthAdapter({
      authBaseUrl: 'https://auth.example',
      cloudBaseUrl: 'https://cloud.example',
      fetchImpl: async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'expired' }), { status: 400 }),
      nowMs: () => FIXED_NOW,
      credentialStore: store,
    })
    await assert.rejects(
      adapter.refresh({ dataRoot: '/tmp', signal: new AbortController().signal }, baseCred),
      (e) => e instanceof OAuthCredentialExpiredError,
    )
    checks++
    adapter.dispose()
  }

  // transient 503 -> regular sanitized Error (not expired), response body token not leaked
  {
    const store = makeStore({ ...baseCred, extra: { ...baseCred.extra } })
    const adapter = createOmpPassOAuthAdapter({
      authBaseUrl: 'https://auth.example',
      cloudBaseUrl: 'https://cloud.example',
      fetchImpl: async () => new Response('upstream down refresh_token=secret-token-value', { status: 503 }),
      nowMs: () => FIXED_NOW,
      credentialStore: store,
    })
    await assert.rejects(
      adapter.refresh({ dataRoot: '/tmp', signal: new AbortController().signal }, baseCred),
      (e) => !(e instanceof OAuthCredentialExpiredError) && e instanceof Error,
    )
    checks++
    adapter.dispose()
  }
}

// ---------------------------------------------------------------------------
// 4. Live /v1/models discovery, filtering, routing, 401 retry, fallback
// ---------------------------------------------------------------------------
{
  const store = makeStore({
    type: 'oauth',
    access: 'stale-access',
    refresh: 'refresh-1',
    expires: FIXED_NOW + 1_000_000,
  })
  const calls = []
  let modelAttempts = 0
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    const s = String(url)
    if (s === 'https://cloud.example/v1/models') {
      modelAttempts++
      if (modelAttempts === 1) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })
      }
      eq(init.headers.Authorization, 'Bearer fresh-access')
      check(init.headers['X-Stencil-Client'].startsWith('omp/19.8.2 ('), 'client header on models')
      eq(init.redirect, 'error')
      return new Response(JSON.stringify({
        data: [
          {
            id: 'openai/gpt-6.3-astra',
            display_name: 'GPT-6.3 Astra',
            capabilities: ['streaming', 'reasoning', 'vision'],
            context_window: 400000,
            max_tokens: 128000,
          },
          { id: 'anthropic/claude-opus-5-5', capabilities: ['streaming'] },
          { id: 'google/gemini-4-neon' },
          { id: 'deepseek/deepseek-v4.1-flash', capabilities: ['streaming', 'reasoning'] },
          { id: 'disabled/model', available: false },
          { id: 'nostream/model', capabilities: ['reasoning'] },
        ],
      }), { status: 200 })
    }
    if (s === 'https://auth.example/oauth/token') {
      return new Response(JSON.stringify({ access_token: 'fresh-access', refresh_token: 'refresh-2', expires_in: 3600 }), { status: 200 })
    }
    throw new Error(`unexpected ${s}`)
  }
  setOmpPassClientVersion('19.8.2')
  const adapter = createOmpPassOAuthAdapter({
    authBaseUrl: 'https://auth.example',
    cloudBaseUrl: 'https://cloud.example',
    fetchImpl,
    nowMs: () => FIXED_NOW,
    credentialStore: store,
  })
  const models = await adapter.listModels({ dataRoot: '/tmp', signal: new AbortController().signal }, store.current)
  eq(modelAttempts, 2)
  eq(models.map((m) => m.id), [
    'openai/gpt-6.3-astra',
    'anthropic/claude-opus-5-5',
    'google/gemini-4-neon',
    'deepseek/deepseek-v4.1-flash',
  ])
  eq(models[0].api, 'openai-responses')
  eq(models[0].name, 'GPT-6.3 Astra')
  eq(models[0].reasoning, true)
  eq(models[0].input, ['text', 'image'])
  eq(models[0].contextWindow, 400000)
  eq(models[0].maxTokens, 128000)
  eq(models[1].api, 'anthropic-messages')
  eq(models[2].api, 'openai-completions')
  eq(models[3].api, 'openai-completions')
  eq(models[3].reasoning, true)
  check(!isFallbackModelList(models), 'live list not fallback')
  eq(store.current.access, 'fresh-access')

  // network error -> marked fallback
  const adapterErr = createOmpPassOAuthAdapter({
    authBaseUrl: 'https://auth.example',
    cloudBaseUrl: 'https://cloud.example',
    fetchImpl: async () => { throw new Error('network down') },
    nowMs: () => FIXED_NOW,
    credentialStore: store,
  })
  const fb = await adapterErr.listModels({ dataRoot: '/tmp', signal: new AbortController().signal }, store.current)
  check(isFallbackModelList(fb), 'fallback marked')
  eq(fb.length, OMP_PASS_FALLBACK_MODELS.length)
  eq(fb.find((m) => m.id === 'anthropic/claude-sonnet-5-5').api, 'anthropic-messages')

  // HTTP 500 -> fallback
  const adapter500 = createOmpPassOAuthAdapter({
    authBaseUrl: 'https://auth.example',
    cloudBaseUrl: 'https://cloud.example',
    fetchImpl: async () => new Response('oops', { status: 500 }),
    nowMs: () => FIXED_NOW,
    credentialStore: store,
  })
  const fb500 = await adapter500.listModels({ dataRoot: '/tmp', signal: new AbortController().signal }, store.current)
  check(isFallbackModelList(fb500), '500 fallback marked')
  adapter.dispose()
  adapterErr.dispose()
  adapter500.dispose()
}

// ---------------------------------------------------------------------------
// 5. Request forwarding: paths, header stripping, session propagation, 403
// ---------------------------------------------------------------------------
{
  setOmpPassClientVersion('19.8.2')
  const store = makeStore({
    type: 'oauth',
    access: 'forward-access',
    refresh: 'forward-refresh',
    expires: FIXED_NOW + 3_600_000,
  })
  const seen = []
  let nextResponse = () => new Response(JSON.stringify({ ok: true }), { status: 200 })
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url: String(url), init })
    return nextResponse()
  }
  const adapter = createOmpPassOAuthAdapter({
    authBaseUrl: 'https://auth.example',
    cloudBaseUrl: 'https://cloud.example',
    fetchImpl,
    nowMs: () => FIXED_NOW,
    credentialStore: store,
  })
  const cred = store.current
  const signal = new AbortController().signal
  let onResponseCount = 0
  const fctx = {
    dataRoot: '/tmp',
    signal,
    getCredential: async () => cred,
    forceRefresh: async () => cred,
    onResponse: () => { onResponseCount++ },
  }
  const baseReq = (path, extraHeaders = {}) => ({
    method: 'POST',
    path,
    search: '?stream=true',
    headers: {
      authorization: 'Bearer caller-token',
      'x-api-key': 'caller-key',
      cookie: 'a=b',
      host: 'evil.example',
      'content-length': '99',
      'x-fatiao-session-id': 'sess-1',
      'x-session-id': 'ignored-second',
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: new TextEncoder().encode('{"hello":"world"}'),
  })

  // chat completions
  let res = await adapter.forwardRequest(fctx, baseReq('/chat/completions'))
  eq(res.status, 200)
  eq(seen.at(-1).url, 'https://cloud.example/v1/chat/completions?stream=true')
  eq(seen.at(-1).init.headers.Authorization, 'Bearer forward-access')
  eq(seen.at(-1).init.headers['X-Stencil-Client'], `omp/19.8.2 (${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch})`)
  eq(seen.at(-1).init.headers['X-Session-ID'], 'sess-1')
  for (const forbidden of ['authorization', 'x-api-key', 'cookie', 'host', 'content-length', 'x-fatiao-session-id', 'x-session-id']) {
    check(!(forbidden in seen.at(-1).init.headers), `stripped ${forbidden}`)
  }
  eq(seen.at(-1).init.redirect, 'error')
  check(seen.at(-1).init.signal === signal, 'forwardRequest passes exact caller signal')
  check(seen.at(-1).init.body instanceof Uint8Array, 'body forwarded')
  eq(onResponseCount, 1)

  // /v1/messages sets Claude session header + accepts Anthropic path
  nextResponse = () => new Response(JSON.stringify({ type: 'message' }), { status: 200 })
  res = await adapter.forwardRequest(fctx, baseReq('/v1/messages', {
    'x-session-id': 'anthropic-sess',
    'x-claude-code-session-id': 'claude-code-sess',
    'x-fatiao-session-id': '',
  }))
  eq(seen.at(-1).url, 'https://cloud.example/v1/messages?stream=true')
  eq(seen.at(-1).init.headers['X-Session-ID'], 'anthropic-sess')
  eq(seen.at(-1).init.headers['X-Claude-Code-Session-Id'], 'anthropic-sess')

  // /responses and /responses/compact and /v1/models
  nextResponse = () => new Response('{}', { status: 200 })
  await adapter.forwardRequest(fctx, baseReq('/responses'))
  eq(seen.at(-1).url, 'https://cloud.example/v1/responses?stream=true')
  await adapter.forwardRequest(fctx, baseReq('/v1/responses/compact'))
  eq(seen.at(-1).url, 'https://cloud.example/v1/responses/compact?stream=true')
  await adapter.forwardRequest(fctx, baseReq('/models'))
  eq(seen.at(-1).url, 'https://cloud.example/v1/models?stream=true')

  // invalid / traversal paths rejected with 400, no fetch
  const before = seen.length
  for (const bad of ['/chat/completions/../../admin', '/unknown', '/v1/../../etc', '//evil']) {
    const r = await adapter.forwardRequest(fctx, baseReq(bad))
    eq(r.status, 400, `reject ${bad}`)
  }
  eq(seen.length, before)

  // grant_client_restricted -> clean 403 without token leak
  nextResponse = () => new Response(JSON.stringify({
    error: { code: 'grant_client_restricted', message: 'model denied for forward-access' },
  }), { status: 403, headers: { 'Content-Type': 'application/json' } })
  const restricted = await adapter.forwardRequest(fctx, baseReq('/v1/messages'))
  eq(restricted.status, 403)
  const restrictedBody = await restricted.text()
  check(restrictedBody.includes('not available for this sign-in'), 'clean grant restriction message')
  check(!restrictedBody.includes('forward-access'), 'no token leak')
  check(!restrictedBody.includes('refresh'), 'no refresh leak')

  // version bump is reflected in forwarded client header
  setOmpPassClientVersion('20.5.9')
  nextResponse = () => new Response('{}', { status: 200 })
  await adapter.forwardRequest(fctx, baseReq('/chat/completions'))
  check(seen.at(-1).init.headers['X-Stencil-Client'].startsWith('omp/20.5.9 ('), 'updated client version forwarded')
  setOmpPassClientVersion(OMP_PASS_DEFAULT_CLIENT_VERSION)
  adapter.dispose()
}

// ---------------------------------------------------------------------------
// 6. /v1/usage ETag 304 caching, window parsing, 401 retry / second 401
// ---------------------------------------------------------------------------
{
  const store = makeStore({
    type: 'oauth',
    access: 'usage-access',
    refresh: 'usage-refresh',
    expires: FIXED_NOW + 1_000_000,
    accountLabel: 'quota@example.com',
  })
  const usageCalls = []
  let mode = 'ok'
  const fetchImpl = async (url, init = {}) => {
    const s = String(url)
    if (s === 'https://cloud.example/v1/usage') {
      usageCalls.push(init)
      if (mode === 'second401') return new Response('{}', { status: 401 })
      if (mode === 'first401') {
        mode = 'ok'
        return new Response('{}', { status: 401 })
      }
      if (init.headers['If-None-Match'] === '"etag-1"') {
        return new Response(null, { status: 304 })
      }
      return new Response(JSON.stringify({
        windows: {
          rolling5h: { usedFraction: 0.42, resetsAt: 1_700_000_000, status: 'warning' },
          weekly7d: { usedFraction: 0.9, resetsAt: '2025-01-01T00:00:00Z', status: 'exhausted' },
        },
        plan: { name: 'Pro', status: 'active' },
        email: 'quota@example.com',
      }), { status: 200, headers: { ETag: '"etag-1"', 'Content-Type': 'application/json' } })
    }
    if (s === 'https://auth.example/oauth/token') {
      return new Response(JSON.stringify({ access_token: 'usage-fresh', refresh_token: 'usage-refresh-2', expires_in: 3600 }), { status: 200 })
    }
    throw new Error(`unexpected ${s}`)
  }
  const adapter = createOmpPassOAuthAdapter({
    authBaseUrl: 'https://auth.example',
    cloudBaseUrl: 'https://cloud.example',
    fetchImpl,
    nowMs: () => FIXED_NOW,
    credentialStore: store,
  })
  const ctx = { dataRoot: '/tmp', signal: new AbortController().signal }

  const snap = await adapter.readQuota(ctx, store.current)
  eq(snap.providerId, 'omp-pass')
  eq(snap.status, 'ok')
  eq(snap.plan, 'Pro')
  eq(snap.accountLabel, 'quota@example.com')
  eq(snap.source, 'active')
  eq(snap.usageUrl, 'https://pass.omp.sh')
  eq(snap.windows.length, 2)
  eq(snap.windows[0].id, '5h')
  eq(snap.windows[0].name, '5 Hour')
  eq(snap.windows[0].spanSeconds, 18000)
  eq(snap.windows[0].used, 42)
  eq(snap.windows[0].resetsAt, new Date(1_700_000_000 * 1000).toISOString())
  eq(snap.windows[0].status, 'warn')
  eq(snap.windows[1].id, '7d')
  eq(snap.windows[1].name, 'Weekly')
  eq(snap.windows[1].spanSeconds, 604800)
  eq(snap.windows[1].used, 90)
  eq(snap.windows[1].resetsAt, '2025-01-01T00:00:00.000Z')
  eq(snap.windows[1].status, 'rejected')
  eq(usageCalls[0].headers.Authorization, 'Bearer usage-access')
  eq(usageCalls[0].headers['X-Stencil-Client'].startsWith('omp/'), true)
  eq(usageCalls[0].redirect, 'error')
  check(!('If-None-Match' in usageCalls[0].headers), 'first call no etag')

  const snap304 = await adapter.readQuota(ctx, store.current)
  eq(usageCalls[1].headers['If-None-Match'], '"etag-1"')
  eq(snap304.windows.map((w) => [w.id, w.used]), [['5h', 42], ['7d', 90]])
  eq(snap304.plan, 'Pro')

  // 401 retry after refresh succeeds
  usageCalls.length = 0
  mode = 'first401'
  const fresh = { ...store.current, access: 'usage-access' }
  const snapRetry = await adapter.readQuota(ctx, fresh)
  eq(snapRetry.status, 'ok')
  check(store.current.access === 'usage-fresh', 'token refreshed on 401')
  eq(usageCalls.length, 2)

  // second 401 -> expired
  mode = 'second401'
  await assert.rejects(
    adapter.readQuota(ctx, store.current),
    (e) => e instanceof OAuthCredentialExpiredError,
  )
  checks++

  // logout clears credential and etag cache
  await adapter.logout(ctx)
  eq(store.current, undefined, 'logout clears credential')
  const savedAfterLogout = usageCalls.length
  mode = 'ok'
  await adapter.readQuota(ctx, { type: 'oauth', access: 'usage-fresh', refresh: 'r' })
  check(!('If-None-Match' in usageCalls[savedAfterLogout].headers), 'etag cache cleared on logout')
  void savedAfterLogout
  adapter.dispose()
}

// ---------------------------------------------------------------------------
// 7. Passive quota headers + 429 retry-after fallback
// ---------------------------------------------------------------------------
{
  const adapter = createOmpPassOAuthAdapter({
    authBaseUrl: 'https://auth.example',
    cloudBaseUrl: 'https://cloud.example',
    fetchImpl: async () => new Response('{}', { status: 200 }),
    nowMs: () => FIXED_NOW,
    credentialStore: makeStore(undefined),
  })
  const ctx = { dataRoot: '/tmp', signal: new AbortController().signal }

  const res = new Response('{}', {
    status: 200,
    headers: {
      'Stencil-Limit-5h-Used': '0.5',
      'Stencil-Limit-5h-Reset': '1700000000',
      'Stencil-Limit-7d-Used': '1',
      'Stencil-Limit-7d-Reset': '2025-01-01T00:00:00Z',
    },
  })
  const passive = await adapter.onPassiveResponse(ctx, res)
  check(passive, 'passive snapshot present')
  eq(passive.providerId, 'omp-pass')
  eq(passive.source, 'passive')
  eq(passive.status, 'ok')
  eq(passive.usageUrl, 'https://pass.omp.sh')
  eq(passive.windows.map((w) => [w.id, w.name, w.used, w.status, w.spanSeconds]), [
    ['5h', '5 Hour', 50, 'ok', 18000],
    ['7d', 'Weekly', 100, 'rejected', 604800],
  ])
  eq(passive.windows[0].resetsAt, new Date(1_700_000_000 * 1000).toISOString())
  eq(passive.windows[1].resetsAt, '2025-01-01T00:00:00.000Z')

  // absent headers on non-429 -> null
  eq(await adapter.onPassiveResponse(ctx, new Response('{}', { status: 200 })), null)

  // 429 with retry-after fallback
  const limited = await adapter.onPassiveResponse(ctx, new Response('{}', {
    status: 429,
    headers: { 'Retry-After': '120' },
  }))
  check(limited, '429 snapshot present')
  eq(limited.status, 'error')
  eq(limited.source, 'passive')
  check(limited.error, '429 error message')
  eq(limited.windows[0].resetsAt, new Date(FIXED_NOW + 120_000).toISOString())
  adapter.dispose()
}

// ---------------------------------------------------------------------------
// 8. Adaptive-thinking Claude metadata + /v1/messages normalization
// ---------------------------------------------------------------------------
{
  const claude5Ids = [
    'anthropic/claude-opus-5-5',
    'anthropic/claude-sonnet-5-5',
    'anthropic/claude-haiku-5-5',
    'anthropic/claude-fable-5-2',
  ]

  // Fallback list carries adaptive-thinking metadata on its Claude 5.x entries
  for (const id of ['anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5', 'anthropic/claude-haiku-5-5']) {
    const m = OMP_PASS_FALLBACK_MODELS.find((x) => x.id === id)
    check(m, `fallback has ${id}`)
    eq(m.compat?.forceAdaptiveThinking, true, `${id} forceAdaptiveThinking`)
    eq(m.compat?.supportsTemperature, false, `${id} supportsTemperature`)
    check(m.thinkingLevelMap && typeof m.thinkingLevelMap === 'object', `${id} thinkingLevelMap`)
  }
  const fallbackAstra = OMP_PASS_FALLBACK_MODELS.find((m) => m.id === 'openai/gpt-6.3-astra')
  check(fallbackAstra, 'fallback has astra')
  check(!fallbackAstra.compat?.forceAdaptiveThinking, 'fallback astra not marked adaptive')

  // Live discovery via listModels carries the same metadata
  {
    const store = makeStore({ type: 'oauth', access: 'live-access', refresh: 'live-refresh', expires: FIXED_NOW + 3_600_000 })
    const liveIds = [...claude5Ids, 'anthropic/claude-haiku-4-5', 'openai/gpt-6.3-astra']
    const adapter = createOmpPassOAuthAdapter({
      authBaseUrl: 'https://auth.example',
      cloudBaseUrl: 'https://cloud.example',
      fetchImpl: async (url) => {
        if (String(url) === 'https://cloud.example/v1/models') {
          return new Response(JSON.stringify({
            data: liveIds.map((id) => ({ id, capabilities: ['streaming'] })),
          }), { status: 200 })
        }
        throw new Error(`unexpected ${url}`)
      },
      nowMs: () => FIXED_NOW,
      credentialStore: store,
    })
    const models = await adapter.listModels({ dataRoot: '/tmp', signal: new AbortController().signal }, store.current)
    eq(models.map((m) => m.id), liveIds)
    for (const id of claude5Ids) {
      const m = models.find((x) => x.id === id)
      check(m, `live has ${id}`)
      eq(m.compat?.forceAdaptiveThinking, true, `live ${id} forceAdaptiveThinking`)
      eq(m.compat?.supportsTemperature, false, `live ${id} supportsTemperature`)
      check(m.thinkingLevelMap && typeof m.thinkingLevelMap === 'object', `live ${id} thinkingLevelMap`)
    }
    const haiku45 = models.find((m) => m.id === 'anthropic/claude-haiku-4-5')
    check(!haiku45.compat?.forceAdaptiveThinking, 'live haiku-4-5 not marked adaptive')
    const liveAstra = models.find((m) => m.id === 'openai/gpt-6.3-astra')
    check(!liveAstra.compat?.forceAdaptiveThinking, 'live astra not marked adaptive')
    adapter.dispose()
  }

  // forwardRequest passes ctx.signal verbatim and normalizes /v1/messages bodies
  {
    const store = makeStore({ type: 'oauth', access: 'fw-access', refresh: 'fw-refresh', expires: FIXED_NOW + 3_600_000 })
    const seen = []
    const adapter = createOmpPassOAuthAdapter({
      authBaseUrl: 'https://auth.example',
      cloudBaseUrl: 'https://cloud.example',
      fetchImpl: async (url, init = {}) => {
        seen.push({ url: String(url), init })
        return new Response('{}', { status: 200 })
      },
      nowMs: () => FIXED_NOW,
      credentialStore: store,
    })
    const cred = store.current
    const signal = new AbortController().signal
    const fctx = {
      dataRoot: '/tmp',
      signal,
      getCredential: async () => cred,
      forceRefresh: async () => cred,
      onResponse: () => {},
    }
    const post = (path, payload) => ({
      method: 'POST',
      path,
      search: '',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify(payload)),
    })
    const lastBody = () => JSON.parse(Buffer.from(seen.at(-1).init.body).toString('utf8'))

    // exact caller signal (not an AbortSignal.timeout wrapper)
    await adapter.forwardRequest(fctx, post('/v1/chat/completions', { model: 'anthropic/claude-haiku-5-5', temperature: 0.7 }))
    check(seen.at(-1).init.signal === signal, 'forwardRequest passes exact ctx.signal')
    eq(lastBody().temperature, 0.7, 'non-messages temperature untouched')

    // haiku-5-5: thinking budget + temperature -> adaptive + effort medium
    await adapter.forwardRequest(fctx, post('/v1/messages', {
      model: 'anthropic/claude-haiku-5-5',
      temperature: 0.7,
      thinking: { type: 'enabled', budget_tokens: 4096 },
    }))
    check(seen.at(-1).init.signal === signal, 'messages forward passes exact ctx.signal')
    const rewritten = lastBody()
    eq(rewritten.thinking, { type: 'adaptive' })
    eq(rewritten.output_config, { effort: 'medium' })
    check(!('temperature' in rewritten), 'temperature stripped on adaptive-only model')

    // existing output_config.effort preserved
    await adapter.forwardRequest(fctx, post('/v1/messages', {
      model: 'anthropic/claude-haiku-5-5',
      thinking: { type: 'enabled', budget_tokens: 4096 },
      output_config: { effort: 'high' },
    }))
    eq(lastBody().output_config, { effort: 'high' }, 'existing output_config.effort preserved')

    // thinking.display preserved
    await adapter.forwardRequest(fctx, post('/v1/messages', {
      model: 'anthropic/claude-haiku-5-5',
      thinking: { type: 'enabled', budget_tokens: 1024, display: 'summarized' },
    }))
    const withDisplay = lastBody()
    eq(withDisplay.thinking, { type: 'adaptive', display: 'summarized' })
    eq(withDisplay.output_config, { effort: 'low' })

    // haiku-4-5 untouched (legacy budget + temperature preserved)
    const legacyPayload = {
      model: 'anthropic/claude-haiku-4-5',
      temperature: 0.7,
      thinking: { type: 'enabled', budget_tokens: 4096 },
    }
    await adapter.forwardRequest(fctx, post('/v1/messages', legacyPayload))
    eq(lastBody(), legacyPayload, 'haiku-4-5 messages body untouched')

    // non-messages path untouched even for adaptive-only model
    const nonMessagesPayload = {
      model: 'anthropic/claude-haiku-5-5',
      temperature: 0.7,
      thinking: { type: 'enabled', budget_tokens: 4096 },
    }
    await adapter.forwardRequest(fctx, post('/v1/chat/completions', nonMessagesPayload))
    eq(lastBody(), nonMessagesPayload, 'non-messages body untouched')

    adapter.dispose()
  }
}

console.log(`ompPass.selfcheck: ${checks} checks passed`)
