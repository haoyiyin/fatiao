/**
 * Selfcheck for the ChatGPT Codex OAuth adapter (chatgptSiwc.ts + chatgptCodex.ts).
 *
 * Why this gate exists: the adapter was migrated from the api.openai.com
 * SIWC/dynamic-registration flow to the Codex backend reverse proxy
 * (auth.openai.com PKCE -> chatgpt.com/backend-api/codex/responses) with WHAM
 * quota. Every behaviour that migration changed needs a pin here so a future
 * edit cannot silently regress to the old flow: fixed Codex client_id,
 * PKCE local callback on 127.0.0.1, EADDRINUSE manual-paste fallback
 * (full callback URL / `code#state` / raw code), JWT identity extraction,
 * refresh + 401 expiry classification, forwardRequest URL/header/body
 * transform with SSE passthrough, listModels live + curated fallback,
 * WHAM readQuota, passive x-codex-* headers (including on 200) and the
 * 429 Retry-After fallback, and parseRetryAfterSeconds edge cases.
 *
 * All servers are loopback mocks on ephemeral ports; every mock server is
 * closed in a `finally` (closeAllConnections + close).
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/chatgptSiwc.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createChatgptSiwcAdapter, parseRetryAfterSeconds, setCodexProtocolVersion, getCodexProtocolVersion, setChatgptDowngradeObserver } from './chatgptSiwc.ts'
import { extractCodexJwtClaims, extractCodexIdentity, transformToCodexResponsesBody, parseWhamUsageSnapshot, formatCodexWindowName } from './chatgptCodex.ts'
import { OAuthCredentialExpiredError } from '../types.ts'
import { isFallbackModelList } from './shared.ts'

let passCount = 0
let failCount = 0

async function check(name, fn) {
  try {
    await fn()
    passCount++
    console.log(`✓ ${name}`)
  } catch (err) {
    failCount++
    console.error(`✗ ${name}: ${err && err.stack ? err.stack : err}`)
  }
}

const TEST_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fatiao-chatgpt-codex-'))
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url').replace(/=+$/, '')
}

function makeJwt(claims) {
  return `${b64urlJson({ alg: 'none', typ: 'JWT' })}.${b64urlJson(claims)}.sig`
}

const CODEX_CLAIMS = {
  sub: 'sub-123',
  email: 'user@example.com',
  'https://api.openai.com/auth': { chatgpt_account_id: 'acct-123', chatgpt_plan_type: 'plus' },
  'https://api.openai.com/profile': { email: 'user@example.com' },
}
const ACCESS_JWT = makeJwt(CODEX_CLAIMS)
const ID_JWT = makeJwt({ iss: 'https://auth.openai.com', aud: CODEX_CLIENT_ID, sub: 'sub-123', email: 'user@example.com', chatgpt_plan_type: 'plus' })

function makeStore() {
  const map = new Map()
  return {
    map,
    read: async (id) => map.get(id),
    list: async () => [...map.entries()].map(([providerId, c]) => ({ providerId, type: c.type })),
    modify: async (id, fn) => {
      const v = await fn(map.get(id))
      if (v === undefined) map.delete(id)
      else map.set(id, v)
      return v
    },
    delete: async (id) => { map.delete(id) },
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (c) => { data += c })
    req.on('end', () => resolve(data))
  })
}

function readBodyBuffer(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (c) => { chunks.push(Buffer.from(c)) })
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

function decodeRequestBody(buf, encoding) {
  if (encoding === 'zstd') return zlib.zstdDecompressSync(buf).toString('utf8')
  return buf.toString('utf8')
}

async function startServer(handler) {
  const srv = http.createServer(handler)
  await new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', resolve)
  })
  const port = srv.address().port
  return { srv, port, base: `http://127.0.0.1:${port}` }
}

async function closeServer(srv) {
  if (!srv) return
  try { srv.closeAllConnections?.() } catch { /* already closed */ }
  await new Promise((resolve) => {
    let done = false
    const finish = () => { if (!done) { done = true; resolve() } }
    srv.close(finish)
    setTimeout(finish, 1000).unref?.()
  })
}

async function runAllTests() {
  // ── Adapter shape / hybrid quota ──────────────────────────────────────────
  await check('adapter shape: pkce, quotaSupport hybrid, openai-responses', async () => {
    const adapter = createChatgptSiwcAdapter({ credentialStore: makeStore(), callbackPort: 0 })
    assert.equal(adapter.id, 'chatgpt-api')
    assert.equal(adapter.displayName, 'ChatGPT')
    assert.deepEqual([...adapter.authKinds], ['pkce'])
    assert.equal(adapter.quotaSupport, 'hybrid', 'WHAM active quota + passive x-codex-* headers require hybrid')
    assert.equal(adapter.defaultApi, 'openai-responses')
    assert.equal(adapter.usageUrl, 'https://chatgpt.com/settings/usage')
    for (const m of ['login', 'logout', 'needsRefresh', 'refresh', 'listModels', 'forwardRequest', 'readQuota', 'onPassiveResponse', 'dispose']) {
      assert.equal(typeof adapter[m], 'function', `${m} must be a function`)
    }
  })

  // ── JWT claims / identity extraction ──────────────────────────────────────
  await check('JWT claims + Codex identity extraction (access, id_token fallback, defaults, failures)', async () => {
    const claims = extractCodexJwtClaims(ACCESS_JWT)
    assert.equal(claims.sub, 'sub-123')
    assert.throws(() => extractCodexJwtClaims('not-a-jwt'), /Invalid JWT/)
    assert.throws(() => extractCodexJwtClaims('a.b'), /Invalid JWT/)

    const fromAccess = extractCodexIdentity({ type: 'oauth', access: ACCESS_JWT, idToken: '', extra: {} })
    assert.equal(fromAccess.accountId, 'acct-123')
    assert.equal(fromAccess.email, 'user@example.com')
    assert.equal(fromAccess.plan, 'plus')
    assert.equal(fromAccess.subject, 'sub-123')

    const fromIdToken = extractCodexIdentity({ type: 'oauth', access: '', idToken: ACCESS_JWT })
    assert.equal(fromIdToken.accountId, 'acct-123', 'id_token fallback must supply identity when access is empty')

    const noPlan = makeJwt({ sub: 's1', email: 'a@b.c', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-9' } })
    assert.equal(extractCodexIdentity({ type: 'oauth', access: noPlan }).plan, 'free', 'plan defaults to free')

    const noAccount = makeJwt({ sub: 's1', email: 'a@b.c' })
    assert.throws(() => extractCodexIdentity({ type: 'oauth', access: noAccount }), /chatgpt_account_id/)
    const noEmail = makeJwt({ sub: 's1', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-9' } })
    assert.throws(() => extractCodexIdentity({ type: 'oauth', access: noEmail }), /email/)
  })

  // ── Body transform ────────────────────────────────────────────────────────
  await check('transformToCodexResponsesBody: store/stream, system->instructions, strips, tool strict', async () => {
    const out = transformToCodexResponsesBody({
      model: 'gpt-5',
      store: true,
      stream: false,
      max_output_tokens: 100,
      max_tokens: 50,
      prompt_cache_retention: '24h',
      previous_response_id: 'resp_1',
      truncation: 'auto',
      user: 'u1',
      metadata: { a: 1 },
      safety_identifier: 'x',
      stream_options: { include_usage: true },
      reasoning: { effort: 'high' },
      tools: [
        { type: 'function', name: 't1', strict: true },
        { type: 'function', name: 't2', strict: false },
        { type: 'function', name: 't3' },
      ],
      input: [
        { role: 'system', content: 'Be terse.' },
        { role: 'developer', content: [{ type: 'input_text', text: 'Use tools.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
      ],
    })
    assert.equal(out.store, false)
    assert.equal(out.stream, true)
    assert.equal(out.instructions, 'Be terse.\n\nUse tools.')
    assert.equal(out.input.length, 1, 'system/developer items move to instructions')
    assert.equal(out.input[0].role, 'user')
    for (const f of ['max_output_tokens', 'max_tokens', 'prompt_cache_retention', 'previous_response_id', 'truncation', 'user', 'metadata', 'safety_identifier', 'stream_options']) {
      assert.equal(out[f], undefined, `${f} must be stripped`)
    }
    assert.ok(!('strict' in out.tools[0]) && !('strict' in out.tools[1]), 'tool strict must be stripped')
    assert.deepEqual(out.include, ['reasoning.encrypted_content'])

    const strOut = transformToCodexResponsesBody({ model: 'gpt-5', input: 'plain hi' })
    assert.equal(strOut.instructions, 'You are a helpful assistant.', 'default instructions when no system items')
    assert.deepEqual(strOut.input, [{ role: 'user', content: [{ type: 'input_text', text: 'plain hi' }] }])

    const bare = transformToCodexResponsesBody({ model: 'gpt-5', input: [{ role: 'user', content: 'hi' }] })
    assert.equal(bare.instructions, 'You are a helpful assistant.')
  })

  // ── needsRefresh boundaries ───────────────────────────────────────────────
  await check('needsRefresh: 180s boundary, expired, missing expiry', async () => {
    const adapter = createChatgptSiwcAdapter({ credentialStore: makeStore(), callbackPort: 0 })
    const now = Date.now()
    const base = { type: 'oauth', access: 'a', refresh: 'r' }
    assert.equal(adapter.needsRefresh({ ...base }, now), false, 'no expiry -> false')
    assert.equal(adapter.needsRefresh({ ...base, expires: now + 600_000 }, now), false)
    assert.equal(adapter.needsRefresh({ ...base, expires: now + 180_001 }, now), false)
    assert.equal(adapter.needsRefresh({ ...base, expires: now + 180_000 }, now), true, 'exactly 180s left -> refresh')
    assert.equal(adapter.needsRefresh({ ...base, expires: now + 60_000 }, now), true)
    assert.equal(adapter.needsRefresh({ ...base, expires: now - 1000 }, now), true, 'expired -> refresh')
  })

  // ── parseRetryAfterSeconds edges ──────────────────────────────────────────
  await check('parseRetryAfterSeconds: delta, ceil, HTTP-date, garbage/negative/huge', async () => {
    assert.equal(parseRetryAfterSeconds(null), undefined)
    assert.equal(parseRetryAfterSeconds(undefined), undefined)
    assert.equal(parseRetryAfterSeconds(''), undefined)
    assert.equal(parseRetryAfterSeconds('   '), undefined)
    assert.equal(parseRetryAfterSeconds('0'), undefined)
    assert.equal(parseRetryAfterSeconds('-5'), undefined)
    assert.equal(parseRetryAfterSeconds('NaN'), undefined)
    assert.equal(parseRetryAfterSeconds('not-a-date'), undefined)
    assert.equal(parseRetryAfterSeconds('12-3'), undefined, 'bare year-like numerics must not parse as dates')
    assert.equal(parseRetryAfterSeconds('99999999999999999999'), undefined, 'absurd spans rejected')
    assert.equal(parseRetryAfterSeconds('120'), 120)
    assert.equal(parseRetryAfterSeconds(' 45 '), 45)
    assert.equal(parseRetryAfterSeconds('120.2'), 121, 'fractional seconds ceil')
    const future = parseRetryAfterSeconds(new Date(Date.now() + 60_000).toUTCString())
    assert.ok(future >= 55 && future <= 61, `HTTP-date ~60s, got ${future}`)
    assert.equal(parseRetryAfterSeconds(new Date(Date.now() - 60_000).toUTCString()), 1, 'past HTTP-date clamps to 1s')
  })

  // ── PKCE local callback login (mock auth server) ──────────────────────────
  await check('login: PKCE local callback persists Codex identity', async () => {
    let tokenParams = null
    let authSrv
    try {
      const started = await startServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1')
        if (req.method === 'POST' && url.pathname === '/oauth/token') {
          tokenParams = new URLSearchParams(await readBody(req))
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: ACCESS_JWT, refresh_token: 'refresh-1', expires_in: 3600, id_token: ID_JWT }))
          return
        }
        res.writeHead(404); res.end('Not found')
      })
      authSrv = started.srv
      const store = makeStore()
      const adapter = createChatgptSiwcAdapter({ authBaseUrl: started.base, callbackPort: 0, credentialStore: store })
      let capturedAuthUrl = null
      const ctx = {
        dataRoot: TEST_DATA_ROOT,
        signal: AbortSignal.timeout(10_000),
        prompt: async () => { throw new Error('prompt must not be used when the callback server binds') },
        notify: (ev) => { if (ev.type === 'auth_url') capturedAuthUrl = new URL(ev.url) },
        openExternal: async (u) => {
          const authUrl = new URL(u)
          capturedAuthUrl = authUrl
          assert.equal(authUrl.pathname, '/oauth/authorize')
          assert.equal(authUrl.searchParams.get('client_id'), CODEX_CLIENT_ID)
          assert.equal(authUrl.searchParams.get('response_type'), 'code')
          assert.equal(authUrl.searchParams.get('scope'), 'openid profile email offline_access')
          assert.ok(authUrl.searchParams.get('code_challenge'), 'PKCE challenge present')
          assert.ok((authUrl.searchParams.get('code_challenge') || '').length >= 43, 'S256 challenge is 43+ chars')
          assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
          assert.equal(authUrl.searchParams.get('codex_cli_simplified_flow'), 'true')
          assert.equal(authUrl.searchParams.get('id_token_add_organizations'), 'true')
          assert.equal(authUrl.searchParams.get('originator'), 'codex-tui')
          assert.ok(authUrl.searchParams.get('state'), 'state present')
          const redirectUri = authUrl.searchParams.get('redirect_uri')
          assert.ok(redirectUri.startsWith('http://127.0.0.1:'), 'loopback redirect_uri')
          assert.ok(redirectUri.endsWith('/auth/callback'))
          const state = authUrl.searchParams.get('state')
          await fetch(`${redirectUri}?code=code-pkce&state=${state}`).then((r) => r.text()).catch(() => {})
          return true
        },
      }
      await adapter.login(ctx)

      assert.ok(tokenParams, 'token endpoint must be called')
      assert.equal(tokenParams.get('grant_type'), 'authorization_code')
      assert.equal(tokenParams.get('code'), 'code-pkce')
      assert.equal(tokenParams.get('client_id'), CODEX_CLIENT_ID)
      assert.ok((tokenParams.get('code_verifier') || '').length >= 43, 'PKCE verifier sent')
      assert.ok(tokenParams.get('redirect_uri')?.endsWith('/auth/callback'))

      const saved = store.map.get('chatgpt-api')
      assert.ok(saved, 'credential persisted')
      assert.equal(saved.access, ACCESS_JWT)
      assert.equal(saved.refresh, 'refresh-1')
      assert.equal(saved.clientId, CODEX_CLIENT_ID)
      assert.equal(saved.email, 'user@example.com')
      assert.equal(saved.accountLabel, 'user@example.com')
      assert.equal(saved.plan, 'plus')
      assert.equal(saved.subject, 'sub-123')
      assert.equal(saved.extra?.accountId, 'acct-123', 'chatgpt_account_id stored in extra')
      assert.match(saved.hostId || '', /^urn:uuid:/)
      assert.ok(saved.expires > Date.now() + 3_500_000, 'expiry ~1h out')

      const status = await adapter.status({ dataRoot: TEST_DATA_ROOT }, saved)
      assert.deepEqual(
        { signedIn: status.signedIn, status: status.status, accountLabel: status.accountLabel, plan: status.plan },
        { signedIn: true, status: 'connected', accountLabel: 'user@example.com', plan: 'plus' },
      )
    } finally {
      await closeServer(authSrv)
    }
  })

  // ── EADDRINUSE manual-paste fallback: full URL / code#state / raw code ────
  for (const variant of ['full-url', 'code-hash-state', 'raw-code']) {
    await check(`login fallback: EADDRINUSE manual paste (${variant})`, async () => {
      let tokenCode = null
      let authSrv
      let blockerSrv
      try {
        const auth = await startServer(async (req, res) => {
          const url = new URL(req.url, 'http://127.0.0.1')
          if (req.method === 'POST' && url.pathname === '/oauth/token') {
            const params = new URLSearchParams(await readBody(req))
            tokenCode = params.get('code')
            assert.equal(params.get('client_id'), CODEX_CLIENT_ID)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ access_token: ACCESS_JWT, refresh_token: 'refresh-fb', expires_in: 3600, id_token: ID_JWT }))
            return
          }
          res.writeHead(404); res.end('Not found')
        })
        authSrv = auth.srv
        const blocker = await startServer((req, res) => { res.writeHead(200); res.end('occupied') })
        blockerSrv = blocker.srv

        const store = makeStore()
        const adapter = createChatgptSiwcAdapter({ authBaseUrl: auth.base, callbackPort: blocker.port, credentialStore: store })
        let captured = null
        let promptSeen = null
        const ctx = {
          dataRoot: TEST_DATA_ROOT,
          signal: AbortSignal.timeout(10_000),
          notify: (ev) => { if (ev.type === 'auth_url') captured = new URL(ev.url) },
          openExternal: async (u) => { captured = new URL(u); return true },
          prompt: async (p) => {
            promptSeen = p
            const state = captured?.searchParams.get('state') || 'state-x'
            if (variant === 'full-url') return `http://127.0.0.1:${blocker.port}/auth/callback?code=pasted-code&state=${state}`
            if (variant === 'code-hash-state') return `pasted-code#${state}`
            return 'pasted-code'
          },
        }
        await adapter.login(ctx)
        assert.ok(promptSeen, 'manual prompt must be shown when the callback port is taken')
        assert.ok(captured, 'authorize URL must be surfaced before prompting')
        assert.equal(tokenCode, 'pasted-code', `token exchange must use the pasted code (${variant})`)
        const saved = store.map.get('chatgpt-api')
        assert.ok(saved, 'credential persisted from fallback login')
        assert.equal(saved.extra?.accountId, 'acct-123')
      } finally {
        await closeServer(blockerSrv)
        await closeServer(authSrv)
      }
    })
  }

  // ── refresh: success rotation + 401 expiry + missing token ────────────────
  await check('refresh: rotates tokens, 401 -> OAuthCredentialExpiredError, no-token guard', async () => {
    let refreshSrv
    try {
      const refreshedAccess = makeJwt({ ...CODEX_CLAIMS, jti: 'rotated' })
      const started = await startServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1')
        if (req.method === 'POST' && url.pathname === '/oauth/token') {
          const params = new URLSearchParams(await readBody(req))
          assert.equal(params.get('grant_type'), 'refresh_token')
          assert.equal(params.get('client_id'), CODEX_CLIENT_ID)
          if (params.get('refresh_token') === 'bad-refresh') {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid_grant' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: refreshedAccess, refresh_token: 'refresh-2', expires_in: 3600 }))
          return
        }
        res.writeHead(404); res.end('Not found')
      })
      refreshSrv = started.srv
      const store = makeStore()
      store.map.set('chatgpt-api', { type: 'oauth', access: ACCESS_JWT, refresh: 'refresh-1', expires: Date.now() - 1000, clientId: CODEX_CLIENT_ID, email: 'user@example.com', extra: { accountId: 'acct-123' } })
      const adapter = createChatgptSiwcAdapter({ authBaseUrl: started.base, callbackPort: 0, credentialStore: store })

      const saved = await adapter.refresh({ dataRoot: TEST_DATA_ROOT }, store.map.get('chatgpt-api'))
      assert.equal(saved.access, refreshedAccess)
      assert.equal(saved.refresh, 'refresh-2', 'rotated refresh token persisted')
      assert.ok(saved.expires > Date.now(), 'expiry renewed')
      assert.equal(store.map.get('chatgpt-api').access, refreshedAccess, 'store updated in place')

      await assert.rejects(
        () => adapter.refresh({ dataRoot: TEST_DATA_ROOT }, { type: 'oauth', access: 'a', refresh: 'bad-refresh', clientId: CODEX_CLIENT_ID, expires: 1 }),
        (err) => err instanceof OAuthCredentialExpiredError,
        'HTTP 401 refresh must throw OAuthCredentialExpiredError',
      )
      await assert.rejects(
        () => adapter.refresh({ dataRoot: TEST_DATA_ROOT }, { type: 'oauth', access: 'a', expires: 1 }),
        /No refresh token/,
      )
    } finally {
      await closeServer(refreshSrv)
    }
  })

  // ── logout revoke ─────────────────────────────────────────────────────────
  await check('logout: best-effort revoke with stored refresh token + clientId', async () => {
    let revokeParams = null
    let srv
    try {
      const started = await startServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1')
        if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
          revokeParams = new URLSearchParams(await readBody(req))
          res.writeHead(200); res.end()
          return
        }
        res.writeHead(404); res.end('Not found')
      })
      srv = started.srv
      const store = makeStore()
      store.map.set('chatgpt-api', { type: 'oauth', access: 'a', refresh: 'refresh-9', clientId: CODEX_CLIENT_ID, expires: Date.now() + 1000 })
      const adapter = createChatgptSiwcAdapter({ authBaseUrl: started.base, callbackPort: 0, credentialStore: store })
      await adapter.logout({ dataRoot: TEST_DATA_ROOT })
      assert.ok(revokeParams, 'revoke endpoint called')
      assert.equal(revokeParams.get('token'), 'refresh-9')
      assert.equal(revokeParams.get('client_id'), CODEX_CLIENT_ID)
      assert.equal(revokeParams.get('token_type_hint'), 'refresh_token')
    } finally {
      await closeServer(srv)
    }
  })

  // ── forwardRequest: /codex/responses URL, headers, body transform, SSE ────
  await check('forwardRequest: Codex URL + headers + body transform + SSE passthrough', async () => {
    const seen = []
    let srv
    try {
      const started = await startServer(async (req, res) => {
        const rawBody = await readBodyBuffer(req)
        const body = decodeRequestBody(rawBody, req.headers['content-encoding'])
        seen.push({ method: req.method, url: req.url, headers: req.headers, body })
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.end('data: {"type":"response.output_text.delta","delta":"Hel"}\n\ndata: [DONE]\n\n')
      })
      srv = started.srv
      const cred = { type: 'oauth', access: ACCESS_JWT, refresh: 'r', expires: Date.now() + 3600_000, clientId: CODEX_CLIENT_ID, email: 'user@example.com', extra: { accountId: 'acct-123' } }
      let passiveRes = null
      const adapter = createChatgptSiwcAdapter({ codexBaseUrl: started.base, callbackPort: 0, credentialStore: makeStore() })
      const fwdCtx = {
        dataRoot: TEST_DATA_ROOT,
        signal: AbortSignal.timeout(10_000),
        getCredential: async () => cred,
        forceRefresh: async () => cred,
        onResponse: async (res) => { passiveRes = res },
      }
      const reqBody = Buffer.from(JSON.stringify({
        model: 'gpt-5',
        store: true,
        stream: false,
        max_output_tokens: 100,
        user: 'must-strip',
        prompt_cache_key: 'cache-key-1',
        tools: [{ type: 'function', name: 't', strict: true }],
        input: [
          { role: 'system', content: 'Be terse.' },
          { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
        ],
      }))
      const res = await adapter.forwardRequest(fwdCtx, {
        method: 'POST',
        path: '/responses',
        search: '?stream=true',
        headers: {
          authorization: 'Bearer gateway-bearer-must-not-leak',
          cookie: 'secret-cookie',
          'x-api-key': 'secret-key',
          'x-session-id': 'sess-1',
          'content-type': 'application/json',
        },
        body: new Uint8Array(reqBody),
      })
      assert.ok(passiveRes === res, 'onResponse must be invoked with the upstream response')

      assert.equal(seen.length, 1)
      const hit = seen[0]
      assert.equal(hit.method, 'POST')
      assert.ok(hit.url.startsWith('/codex/responses'), `upstream path must be /codex/responses, got ${hit.url}`)
      assert.ok(hit.url.includes('stream=true'), 'search string preserved')
      assert.equal(hit.headers.authorization, `Bearer ${ACCESS_JWT}`)
      assert.equal(hit.headers['chatgpt-account-id'], 'acct-123')
      assert.equal(hit.headers.originator, 'codex-tui')
      assert.match(hit.headers['user-agent'], /^codex-tui\/0\.170\.0 \(/)
      assert.equal(hit.headers['openai-beta'], 'responses=experimental')
      assert.equal(hit.headers.accept, 'text/event-stream')
      assert.equal(hit.headers['content-type'], 'application/json')
      assert.equal(hit.headers['content-encoding'], 'zstd', 'request body compressed with zstd by default')
      assert.ok(String(hit.headers['accept-encoding'] || '').includes('zstd'))
      assert.equal(hit.headers['session-id'], 'sess-1')
      assert.equal(hit.headers['x-client-request-id'], 'sess-1')
      assert.equal(hit.headers.cookie, undefined, 'incoming cookie must be stripped')
      assert.equal(hit.headers['x-api-key'], undefined, 'incoming x-api-key must be stripped')

      const sent = JSON.parse(hit.body)
      assert.equal(sent.store, false)
      assert.equal(sent.stream, true)
      assert.equal(sent.instructions, 'Be terse.')
      assert.equal(sent.input.length, 1)
      assert.equal(sent.max_output_tokens, undefined)
      assert.equal(sent.user, undefined)
      assert.ok(!('strict' in sent.tools[0]), 'tool strict stripped')

      const sse = await res.text()
      assert.ok(sse.includes('response.output_text.delta'), 'SSE delta passthrough')
      assert.ok(sse.includes('Hel'))
      assert.ok(sse.includes('[DONE]'))

      // Path variants collapse to the same Codex endpoint (no double prefix).
      for (const p of ['/v1/responses', '/responses', '/v1/responses/extra']) {
        const r = await adapter.forwardRequest(fwdCtx, { method: 'POST', path: p, search: '', headers: {}, body: new Uint8Array() })
        await r.text()
      }
      const paths = seen.slice(1).map((s) => s.url)
      assert.deepEqual(paths, ['/codex/responses', '/codex/responses', '/codex/responses/extra'])
    } finally {
      await closeServer(srv)
    }
  })

  // ── listModels: live mapping + fallback catalog ───────────────────────────
  await check('listModels: live /codex/models mapping + curated fallback on failure', async () => {
    let modelsHeaders = null
    let srv
    try {
      const started = await startServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1')
        if (url.pathname === '/codex/models') {
          modelsHeaders = req.headers
          assert.equal(url.searchParams.get('client_version'), '0.170.0')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            models: [
              { slug: 'gpt-live', display_name: 'GPT Live', context_window: 999000, max_output_tokens: 111000, input_modalities: ['text'], reasoning: true },
              { id: 'gpt-idonly', name: 'By Id' },
            ],
          }))
          return
        }
        res.writeHead(404); res.end()
      })
      srv = started.srv
      const cred = { type: 'oauth', access: ACCESS_JWT, extra: { accountId: 'acct-123' } }
      const adapter = createChatgptSiwcAdapter({ codexBaseUrl: started.base, callbackPort: 0, credentialStore: makeStore() })
      const models = await adapter.listModels({ dataRoot: TEST_DATA_ROOT }, cred)
      assert.equal(models.length, 2)
      assert.equal(models[0].id, 'gpt-live')
      assert.equal(models[0].name, 'GPT Live')
      assert.equal(models[0].contextWindow, 999000)
      assert.equal(models[0].maxTokens, 111000)
      assert.equal(models[0].api, 'openai-responses')
      assert.equal(models[1].id, 'gpt-idonly', 'id fallback when slug missing')
      assert.equal(models[1].contextWindow, 272000, 'default context window')
      assert.equal(modelsHeaders.authorization, `Bearer ${ACCESS_JWT}`)
      assert.equal(modelsHeaders['chatgpt-account-id'], 'acct-123')
      assert.equal(modelsHeaders.originator, 'codex-tui')

      const failing = createChatgptSiwcAdapter({
        codexBaseUrl: started.base,
        callbackPort: 0,
        credentialStore: makeStore(),
        fetchFn: async () => new Response('boom', { status: 500 }),
      })
      const fallback = await failing.listModels({ dataRoot: TEST_DATA_ROOT }, cred)
      assert.ok(fallback.length >= 6, 'curated fallback catalog returned on HTTP failure')
      assert.ok(fallback.some((m) => m.id === 'gpt-5.4'))
      assert.ok(fallback.some((m) => m.id === 'gpt-5.3-codex-spark'))
      assert.ok(fallback.every((m) => m.api === 'openai-responses'))
      assert.equal(isFallbackModelList(fallback), true, 'curated fallback catalog must be marked as fallback')
    } finally {
      await closeServer(srv)
    }
  })

  // ── readQuota: WHAM windows + 401 expiry ──────────────────────────────────
  await check('readQuota: WHAM primary/secondary/additional windows + 401 expiry', async () => {
    let mode = 'ok'
    let whamHeaders = null
    let srv
    try {
      const resetAt = Math.floor(Date.now() / 1000) + 7200
      const started = await startServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1')
        if (url.pathname === '/wham/usage') {
          whamHeaders = req.headers
          if (mode === '401') {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'unauthorized' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            plan_type: 'plus',
            rate_limit: {
              primary_window: { limit_window_seconds: 18000, used_percent: 42, reset_at: resetAt },
              secondary_window: { limit_window_seconds: 604800, used_percent: 85, reset_after_seconds: 86400 },
            },
            additional_rate_limits: [
              { id: 'add-1', name: 'Extra', limit_window_seconds: 3600, used_percent: 100, reset_after_seconds: 60 },
            ],
          }))
          return
        }
        res.writeHead(404); res.end()
      })
      srv = started.srv
      const cred = { type: 'oauth', access: ACCESS_JWT, email: 'user@example.com', plan: 'plus', extra: { accountId: 'acct-123' } }
      const adapter = createChatgptSiwcAdapter({ codexBaseUrl: started.base, callbackPort: 0, credentialStore: makeStore() })

      const snap = await adapter.readQuota({ dataRoot: TEST_DATA_ROOT }, cred)
      assert.equal(snap.providerId, 'chatgpt-api')
      assert.equal(snap.status, 'ok')
      assert.equal(snap.source, 'active')
      assert.equal(snap.plan, 'plus')
      assert.equal(snap.accountLabel, 'user@example.com')
      assert.equal(snap.usageUrl, 'https://chatgpt.com/settings/usage')
      assert.equal(whamHeaders.authorization, `Bearer ${ACCESS_JWT}`)
      assert.equal(whamHeaders['chatgpt-account-id'], 'acct-123')

      assert.equal(snap.windows.length, 3)
      const [primary, secondary, extraWin] = snap.windows
      assert.equal(primary.id, 'primary')
      assert.equal(primary.name, '5h')
      assert.equal(primary.used, 42)
      assert.equal(primary.spanSeconds, 18000)
      assert.equal(primary.status, 'ok')
      assert.equal(primary.resetsAt, new Date(resetAt * 1000).toISOString())
      assert.equal(secondary.id, 'secondary')
      assert.equal(secondary.name, '7d')
      assert.equal(secondary.used, 85)
      assert.equal(secondary.status, 'warn', '>=80% is warn')
      assert.ok(Math.abs(Date.parse(secondary.resetsAt) - (Date.now() + 86400_000)) < 5000, 'reset_after_seconds honored')
      assert.equal(extraWin.id, 'add-1')
      assert.equal(extraWin.status, 'rejected', '>=100% is rejected')

      // Direct parser pin (empty payload -> unavailable snapshot).
      const empty = parseWhamUsageSnapshot({}, cred)
      assert.equal(empty.status, 'unavailable')
      assert.equal(empty.windows.length, 0)

      mode = '401'
      await assert.rejects(
        () => adapter.readQuota({ dataRoot: TEST_DATA_ROOT }, cred),
        (err) => err instanceof OAuthCredentialExpiredError,
        'WHAM 401 must throw OAuthCredentialExpiredError',
      )
    } finally {
      await closeServer(srv)
    }
  })


  // ── formatCodexWindowName + nested additional_rate_limits + filtering/signal/refresh ──
  await check('formatCodexWindowName: 5h/7d/no-168h/no-0d conversions', async () => {
    assert.equal(formatCodexWindowName(18000, '5h'), '5h')
    assert.equal(formatCodexWindowName(604800, '7d'), '7d')
    assert.equal(formatCodexWindowName(86400, 'x'), '1d')
    assert.equal(formatCodexWindowName(3600, 'x'), '1h')
    assert.equal(formatCodexWindowName(300, 'x'), '5m')
    assert.equal(formatCodexWindowName(30, 'x'), '30s')
    assert.equal(formatCodexWindowName(undefined, '5h'), '5h')
    assert.equal(formatCodexWindowName(0, '7d'), '7d')
    assert.equal(formatCodexWindowName(172800, 'x'), '2d')
  })

  await check('parseWhamUsageSnapshot: all three additional_rate_limits shapes + limit/readAt', async () => {
    const cred = { type: 'oauth', access: 'a', email: 'u@e.c', plan: 'plus' }
    const snap = parseWhamUsageSnapshot({
      plan_type: 'plus',
      rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 10, reset_after_seconds: 3600 }, secondary_window: { limit_window_seconds: 604800, used_percent: 20, reset_after_seconds: 7200 } },
      additional_rate_limits: [
        { limit_name: 'Code Review', metered_feature: 'code_review', rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 33, reset_after_seconds: 60 }, secondary_window: { limit_window_seconds: 604800, used_percent: 44, reset_after_seconds: 70 } } },
        { id: 'spark', title: 'Spark', primary_window: { limit_window_seconds: 3600, used_percent: 55 }, secondary_window: { limit_window_seconds: 86400, used_percent: 66 } },
        { id: 'legacy-1', name: 'Legacy', limit_window_seconds: 3600, used_percent: 100, reset_after_seconds: 60 },
      ],
    }, cred)
    assert.equal(snap.windows.length, 7, `expected 7 windows got ${snap.windows.map(w=>w.id).join(',')}`)
    assert.equal(snap.windows[0].name, '5h'); assert.equal(snap.windows[0].limit, 100)
    assert.equal(snap.windows[1].name, '7d')
    assert.ok(snap.readAt)
    assert.equal(snap.windows[2].used, 33); assert.equal(snap.windows[3].used, 44)
    assert.equal(snap.windows[4].used, 55); assert.equal(snap.windows[5].used, 66)
    assert.equal(snap.windows[6].id, 'legacy-1'); assert.equal(snap.windows[6].status, 'rejected')
    assert.ok(snap.windows.every(w => w.limit === 100))
  })

  await check('listModels: filters supported_in_api/visibility, dedupes, priority sort, reasoning mapping, ctx.signal', async () => {
    let seenSignal = null
    let seenAuth = []
    const cred = { type: 'oauth', access: ACCESS_JWT, extra: { accountId: 'acct-123' } }
    const ctrl = new AbortController()
    const fetchFn = async (_url, init) => {
      seenSignal = init?.signal; seenAuth.push(init?.headers?.Authorization)
      return new Response(JSON.stringify({ models: [
        { slug: 'priority-1', display_name: 'Priority 1', priority: 1, supported_reasoning_levels: [] },
        { slug: 'priority-10', display_name: 'Priority 10', priority: 10, reasoning: false },
        { slug: 'hidden-api', supported_in_api: false },
        { slug: 'hidden-vis', visibility: 'hide' },
        { slug: 'none-vis', visibility: 'none' },
        { slug: 'priority-10', display_name: 'dup' },
        { display_name: 'no-id' },
        { slug: 'priority-5', priority: 5, supported_reasoning_levels: [{ effort: 'low' }] },
        { slug: 'tie-first', priority: 1 },
        { slug: 'missing-priority', display_name: 'Missing' },
        { slug: 'tie-last', priority: 1 },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const adapter = createChatgptSiwcAdapter({ callbackPort: 0, credentialStore: makeStore(), fetchFn })
    const models = await adapter.listModels({ dataRoot: TEST_DATA_ROOT, signal: ctrl.signal }, cred)
    assert.deepEqual(
      models.map(m => m.id),
      ['priority-1', 'tie-first', 'tie-last', 'priority-5', 'priority-10', 'missing-priority'],
      'ascending priority, ties keep input order, missing priority sorts last',
    )
    assert.equal(models[0].reasoning, false, 'empty supported_reasoning_levels => false')
    assert.equal(models[3].reasoning, true, 'supported_reasoning_levels non-empty')
    assert.equal(models[4].reasoning, false, 'boolean reasoning passthrough')
    assert.ok(seenSignal, 'fetchFn must receive a signal combining ctx.signal + timeout')
    assert.ok(seenSignal !== ctrl.signal || seenSignal.aborted === false)
    // lazy fetchFn: adapter created without fetchFn must see later globalThis.fetch swaps
    const lazy = createChatgptSiwcAdapter({ callbackPort: 0, credentialStore: makeStore(), codexBaseUrl: 'http://127.0.0.1:1' })
    const orig = globalThis.fetch
    let lazyHit = false
    globalThis.fetch = async () => { lazyHit = true; return new Response(JSON.stringify({ models: [{ slug: 'lazy-model', display_name: 'Lazy' }] }), { status: 200 }) }
    try {
      const lm = await lazy.listModels({ dataRoot: TEST_DATA_ROOT }, cred)
      assert.ok(lazyHit, 'lazy fetchFn must resolve globalThis.fetch per call')
      assert.equal(lm[0].id, 'lazy-model')
    } finally { globalThis.fetch = orig }
  })

  await check('listModels: 401 refresh-once retry before fallback', async () => {
    let calls = 0
    const store = makeStore()
    store.map.set('chatgpt-api', { type: 'oauth', access: 'old-access', refresh: 'refresh-1', expires: Date.now() + 3600000, extra: { accountId: 'acct-123' } })
    const fetchFn = async (url, init) => {
      const u = String(url)
      if (u.includes('/oauth/token')) {
        return new Response(JSON.stringify({ access_token: 'new-access', refresh_token: 'refresh-2', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      calls++
      if (calls === 1) return new Response('unauth', { status: 401 })
      return new Response(JSON.stringify({ models: [{ slug: 'after-refresh', display_name: 'After' }] }), { status: 200 })
    }
    const adapter = createChatgptSiwcAdapter({ callbackPort: 0, credentialStore: store, fetchFn, authBaseUrl: 'http://auth.test' })
    const cred = { type: 'oauth', access: 'old-access', refresh: 'refresh-1', extra: { accountId: 'acct-123' } }
    const models = await adapter.listModels({ dataRoot: TEST_DATA_ROOT }, cred)
    assert.equal(models[0]?.id, 'after-refresh')
    assert.equal(calls, 2)
  })

  await check('readQuota: passes combined signal (ctx.signal) to WHAM fetch', async () => {
    let seenSignal = null
    const ctrl = new AbortController()
    const fetchFn = async (_u, init) => { seenSignal = init?.signal; return new Response(JSON.stringify({ plan_type: 'plus', rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 1 } } }), { status: 200 }) }
    const adapter = createChatgptSiwcAdapter({ callbackPort: 0, credentialStore: makeStore(), fetchFn })
    const snap = await adapter.readQuota({ dataRoot: TEST_DATA_ROOT, signal: ctrl.signal }, { type: 'oauth', access: 'a' })
    assert.equal(snap.windows[0].name, '5h')
    assert.ok(seenSignal, 'signal passed')
    const ctrl2 = new AbortController(); ctrl2.abort()
    // aborted ctx should abort the combined signal path (fetchFn receives aborted-combined signal)
    let seen2 = null
    const adapter2 = createChatgptSiwcAdapter({ callbackPort: 0, credentialStore: makeStore(), fetchFn: async (_u, init) => { seen2 = init?.signal; if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError'); return new Response('{}', { status: 200 }) } })
    await assert.rejects(() => adapter2.readQuota({ dataRoot: TEST_DATA_ROOT, signal: ctrl2.signal }, { type: 'oauth', access: 'a' }))
    assert.ok(seen2?.aborted, 'combined signal must be aborted when ctx.signal aborted')
  })

  // ── onPassiveResponse: x-codex-* on 200/429, Retry-After fallback, nulls ──
  await check('onPassiveResponse: x-codex-* headers (200 + 429), Retry-After fallback, null cases', async () => {
    const adapter = createChatgptSiwcAdapter({ callbackPort: 0, credentialStore: makeStore() })
    const ctx = { dataRoot: TEST_DATA_ROOT }

    const okRes = new Response('{}', {
      status: 200,
      headers: {
        'x-codex-primary-used-percent': '10',
        'x-codex-primary-window-minutes': '300',
        'x-codex-primary-reset-after-seconds': '120',
        'x-codex-secondary-used-percent': '90',
        'x-codex-secondary-window-minutes': '10080',
        'x-codex-secondary-reset-after-seconds': '5000',
      },
    })
    const snap200 = await adapter.onPassiveResponse(ctx, okRes)
    assert.ok(snap200, '200 with x-codex-* headers must produce a passive snapshot')
    assert.equal(snap200.source, 'passive')
    assert.equal(snap200.providerId, 'chatgpt-api')
    assert.equal(snap200.windows.length, 2)
    assert.equal(snap200.windows[0].id, 'primary')
    assert.equal(snap200.windows[0].used, 10)
    assert.equal(snap200.windows[0].name, '5h')
    assert.equal(snap200.windows[0].spanSeconds, 18000)
    assert.equal(snap200.windows[0].status, 'ok')
    assert.ok(Math.abs(Date.parse(snap200.windows[0].resetsAt) - (Date.now() + 120_000)) < 5000)
    assert.equal(snap200.windows[1].id, 'secondary')
    assert.equal(snap200.windows[1].status, 'warn')
    assert.equal(snap200.windows[1].name, '7d')

    const limitRes = new Response('{}', {
      status: 429,
      headers: {
        'x-codex-primary-used-percent': '100',
        'x-codex-primary-window-minutes': '300',
        'x-codex-primary-reset-after-seconds': '600',
      },
    })
    const snap429 = await adapter.onPassiveResponse(ctx, limitRes)
    assert.ok(snap429)
    assert.equal(snap429.windows[0].status, 'rejected')

    const retryRes = new Response('{}', { status: 429, headers: { 'Retry-After': '120' } })
    const snapRetry = await adapter.onPassiveResponse(ctx, retryRes)
    assert.ok(snapRetry)
    assert.equal(snapRetry.windows.length, 1)
    assert.equal(snapRetry.windows[0].id, 'rate_limit')
    assert.equal(snapRetry.windows[0].used, 100)
    assert.equal(snapRetry.windows[0].spanSeconds, 120)
    assert.equal(snapRetry.windows[0].status, 'rejected')
    assert.ok(Math.abs(Date.parse(snapRetry.windows[0].resetsAt) - (Date.now() + 120_000)) < 5000)

    for (const header of ['not-a-date', '-1', 'NaN', '99999999999999999999999999']) {
      const res = new Response('{}', { status: 429, headers: { 'Retry-After': header } })
      const snap = await adapter.onPassiveResponse(ctx, res)
      assert.ok(snap, `snapshot for garbage Retry-After ${header}`)
      const win = snap.windows[0]
      assert.ok(!Number.isNaN(Date.parse(win.resetsAt)), `valid resetsAt for ${header}`)
      assert.equal(win.spanSeconds, 60, 'garbage Retry-After falls back to 60s')
    }

    assert.equal(await adapter.onPassiveResponse(ctx, new Response('{}', { status: 200 })), null, '200 without headers -> null')
    assert.equal(await adapter.onPassiveResponse(ctx, new Response('{}', { status: 500 })), null, '500 without headers -> null')
  })

  // ── protocol version + user-agent ──────────────────────────────────────────
  await check('protocol version default/setter and codex-tui user-agent', async () => {
    const orig = getCodexProtocolVersion()
    try {
      assert.equal(orig, '0.170.0')
      setCodexProtocolVersion('0.199.0')
      assert.equal(getCodexProtocolVersion(), '0.199.0')
      let seenHeaders = null
      const fetchFn = async (_url, init) => { seenHeaders = init.headers; return new Response('{}', { status: 200 }) }
      const adapter = createChatgptSiwcAdapter({ callbackPort: 0, credentialStore: makeStore(), fetchFn })
      const cred = { type: 'oauth', access: 'a', extra: { accountId: 'acct' } }
      await adapter.forwardRequest(
        { dataRoot: TEST_DATA_ROOT, signal: AbortSignal.timeout(5000), getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} },
        { method: 'POST', path: '/responses', search: '', headers: { 'content-type': 'application/json' }, body: new Uint8Array() },
      )
      assert.match(seenHeaders['user-agent'], /^codex-tui\/0\.199\.0 \(/)
    } finally { setCodexProtocolVersion(orig) }
  })

  // ── zstd compression + 415 plain fallback memory ───────────────────────────
  await check('zstd compression + 415 plain fallback remembered for adapter', async () => {
    const requests = []
    const srv = await startServer(async (req, res) => {
      const buf = await readBodyBuffer(req)
      requests.push({ headers: req.headers, buf })
      if (req.headers['content-encoding'] === 'zstd') {
        res.writeHead(415, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unsupported content-encoding zstd' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end('data: {"type":"response.completed","response":{"id":"r","usage":{"input_tokens":1,"output_tokens":1}}}\n\n')
    })
    try {
      const adapter = createChatgptSiwcAdapter({ codexBaseUrl: srv.base, callbackPort: 0, credentialStore: makeStore() })
      const cred = { type: 'oauth', access: ACCESS_JWT, extra: { accountId: 'acct-123' } }
      const ctx = { dataRoot: TEST_DATA_ROOT, signal: AbortSignal.timeout(5000), getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} }
      const reqBody = new Uint8Array(Buffer.from(JSON.stringify({ model: 'gpt-5', input: 'hi' })))
      const r1 = await adapter.forwardRequest(ctx, { method: 'POST', path: '/responses', search: '', headers: {}, body: reqBody })
      await r1.text()
      assert.equal(requests.length, 2, 'compressed attempt then plain retry')
      assert.equal(requests[0].headers['content-encoding'], 'zstd')
      assert.equal(requests[1].headers['content-encoding'], undefined)
      assert.equal(JSON.parse(requests[1].buf.toString()).input[0].role, 'user')
      const r2 = await adapter.forwardRequest(ctx, { method: 'POST', path: '/responses', search: '', headers: {}, body: reqBody })
      await r2.text()
      assert.equal(requests.length, 3, 'remembered fallback avoids a second double round-trip')
      assert.equal(requests[2].headers['content-encoding'], undefined)
    } finally { await closeServer(srv.srv) }
  })

  // ── turn-state isolation ───────────────────────────────────────────────────
  await check('x-codex-turn-state isolated per account+session and internal headers stripped', async () => {
    const seen = []
    const srv = await startServer(async (req, res) => {
      await readBodyBuffer(req)
      seen.push(req.headers)
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-codex-turn-state': 'ts-from-upstream' })
      res.end('data: {"type":"response.completed","response":{"id":"r","usage":{"input_tokens":1,"output_tokens":1}}}\n\n')
    })
    try {
      const adapter = createChatgptSiwcAdapter({ codexBaseUrl: srv.base, callbackPort: 0, credentialStore: makeStore(), compressBody: false })
      let account = 'acct-A'
      const ctx = { dataRoot: TEST_DATA_ROOT, signal: AbortSignal.timeout(5000), getCredential: async () => ({ type: 'oauth', access: ACCESS_JWT, extra: { accountId: account } }), forceRefresh: async () => ({}), onResponse: async () => {} }
      const body = new Uint8Array(Buffer.from(JSON.stringify({ model: 'gpt-5', input: 'hi' })))
      const call = async (headers) => { const r = await adapter.forwardRequest(ctx, { method: 'POST', path: '/responses', search: '', headers, body }); await r.text() }
      // caller-supplied turn state must be stripped on first request
      await call({ 'x-codex-turn-state': 'caller-evil', 'x-fatiao-session-id': 'sess-1', 'x-fatiao-turn-reset': '0', 'x-fatiao-extra': 'drop' })
      assert.equal(seen[0]['x-codex-turn-state'], undefined, 'caller turn state stripped')
      assert.equal(seen[0]['x-fatiao-session-id'], undefined, 'x-fatiao-* stripped')
      assert.equal(seen[0]['x-fatiao-extra'], undefined)
      assert.equal(seen[0]['session-id'], 'sess-1')
      // same account + session gets cached state
      await call({ 'x-fatiao-session-id': 'sess-1' })
      assert.equal(seen[1]['x-codex-turn-state'], 'ts-from-upstream')
      // different session does not
      await call({ 'x-fatiao-session-id': 'sess-2' })
      assert.equal(seen[2]['x-codex-turn-state'], undefined)
      // different account with same session does not
      account = 'acct-B'
      await call({ 'x-fatiao-session-id': 'sess-1' })
      assert.equal(seen[3]['x-codex-turn-state'], undefined, 'no cross-account turn-state leak')
      // reset suppresses cached state
      account = 'acct-A'
      await call({ 'x-fatiao-session-id': 'sess-1', 'x-fatiao-turn-reset': '1' })
      assert.equal(seen[4]['x-codex-turn-state'], undefined)
    } finally { await closeServer(srv.srv) }
  })

  // ── passive downgrade detection through forwardRequest ─────────────────────
  await check('passive downgrade observer: faster-model header ignored, timing_metrics.engine_ids, response.model mismatch, healthy', async () => {
    const observations = []
    setChatgptDowngradeObserver((obs) => observations.push(obs))
    let mode = 'header'
    const srv = await startServer(async (req, res) => {
      await readBodyBuffer(req)
      if (mode === 'header') {
        // Healthy gpt-6.3-astra response with safety-buffering headers: the
        // faster-model header alone must NOT classify as downgraded.
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'x-codex-safety-buffering-enabled': 'true',
          'x-codex-safety-buffering-faster-model': 'gpt-5.6-luna',
        })
        res.end('data: {"type":"response.completed","response":{"model":"gpt-6.3-astra","usage":{"input_tokens":1,"output_tokens":1}}}\n\n')
      } else if (mode === 'engine') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end('data: {"type":"response.completed","timing_metrics":{"engine_ids":"gpt56lun"},"response":{"model":"gpt-5.6-luna","usage":{"input_tokens":1,"output_tokens":1}}}\n\n')
      } else if (mode === 'model') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end('data: {"type":"response.completed","response":{"model":"gpt-5.4-mini","usage":{"input_tokens":1,"output_tokens":1}}}\n\n')
      } else {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end('data: {"type":"response.completed","timing_metrics":{"engine_ids":["gpt63ast"]},"response":{"model":"gpt-6.3-astra","usage":{"input_tokens":1,"output_tokens":1}}}\n\n')
      }
    })
    try {
      const adapter = createChatgptSiwcAdapter({ codexBaseUrl: srv.base, callbackPort: 0, credentialStore: makeStore(), compressBody: false })
      const cred = { type: 'oauth', access: ACCESS_JWT, extra: { accountId: 'acct-123' } }
      const ctx = { dataRoot: TEST_DATA_ROOT, signal: AbortSignal.timeout(5000), getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} }
      const body = new Uint8Array(Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: 'hi' })))
      const call = async () => { const r = await adapter.forwardRequest(ctx, { method: 'POST', path: '/responses', search: '', headers: {}, body }); await r.text() }
      await call()
      assert.equal(observations.length, 1)
      assert.equal(observations[0].kind, 'healthy')
      assert.equal(observations[0].actualModel, 'gpt-6.3-astra')
      mode = 'engine'; await call()
      assert.equal(observations[1].kind, 'downgraded')
      assert.equal(observations[1].actualModel, 'gpt-5.6-luna')
      assert.equal(observations[1].reason, 'engine_ids_downgrade')
      mode = 'model'; await call()
      assert.equal(observations[2].kind, 'downgraded')
      assert.equal(observations[2].actualModel, 'gpt-5.4-mini')
      assert.equal(observations[2].reason, 'response_model_mismatch')
      mode = 'healthy'; await call()
      assert.equal(observations[3].kind, 'healthy')
      assert.equal(observations[3].actualModel, 'gpt-6.3-astra')
      // internal probe requests must not trigger passive observation
      mode = 'header'
      const r = await adapter.forwardRequest(ctx, { method: 'POST', path: '/responses', search: '', headers: { 'x-fatiao-internal-probe': '1' }, body })
      await r.text()
      assert.equal(observations.length, 4, 'internal probe excluded from passive observer')
    } finally {
      setChatgptDowngradeObserver(null)
      await closeServer(srv.srv)
    }
  })

  // ── Codex body transform: reasoning/include/prompt_cache_key/GPT-6 developer ──
  await check('transformToCodexResponsesBody preserves reasoning, prompt_cache_key, GPT-6 developer item', async () => {
    const out = transformToCodexResponsesBody({
      model: 'gpt-6.3-astra',
      prompt_cache_key: 'cache-9',
      reasoning: { effort: 'high', summary: 'auto' },
      input: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
      ],
    })
    assert.deepEqual(out.reasoning, { effort: 'high', summary: 'auto' })
    assert.deepEqual(out.include, ['reasoning.encrypted_content'])
    assert.equal(out.prompt_cache_key, 'cache-9')
    assert.equal(out.instructions, 'Be terse.')
    assert.equal(out.input.length, 2)
    assert.equal(out.input[0].role, 'developer')
    assert.equal(out.input[0].content, 'Be terse.')
    assert.equal(out.input[1].role, 'user')
    // GPT-5 keeps existing instructions-only behavior
    const out5 = transformToCodexResponsesBody({ model: 'gpt-5', input: [{ role: 'system', content: 'S' }, { role: 'user', content: 'u' }] })
    assert.equal(out5.input.length, 1)
    assert.equal(out5.input[0].role, 'user')
  })
}

try {
  await runAllTests()
  await check('refresh: logout during write-back never resurrects chatgpt credential', async () => {
    let wrote = false
    const store = {
      read: async () => undefined,
      modify: async (_id, fn) => { const next = await fn(undefined); if (next !== undefined) wrote = true; return next },
      delete: async () => {},
    }
    const adapter = createChatgptSiwcAdapter({
      credentialStore: store,
      fetchFn: async () => new Response(JSON.stringify({ access_token: 'late', refresh_token: 'late-r', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    })
    await assert.rejects(
      () => adapter.refresh({ dataRoot: TEST_DATA_ROOT }, { type: 'oauth', access: 'old', refresh: 'old-r', expires: 1 }),
      (err) => err instanceof OAuthCredentialExpiredError,
    )
    assert.equal(wrote, false, 'logged-out account must not be written back')
  })
} catch (err) {
  failCount++
  console.error(`Fatal: ${err && err.stack ? err.stack : err}`)
} finally {
  fs.rmSync(TEST_DATA_ROOT, { recursive: true, force: true })
}

console.log(`${passCount} passed, ${failCount} failed`)
process.exit(failCount > 0 ? 1 : 0)
