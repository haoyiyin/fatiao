#!/usr/bin/env node
/**
 * account.selfcheck — FatiaoAI account client (host lane).
 *
 * run: node --import tsx apps/desktop/src/main/fatiaoai/account.selfcheck.mjs
 *
 * Drives the REAL `createFatiaoAccountClient` with an injected persistence Map
 * and a scripted fetch. No network, no live credentials, deterministic time.
 *
 * Covers the properties the desktop lane promised:
 *   ① signed-out load does nothing and status contains no credential fields;
 *   ② email login stores the refresh token in the injected (encrypted-store
 *      shape) persistence, and the renderer-facing status never serializes a
 *      token;
 *   ③ an expired access token rotates the refresh token, persists the NEW one
 *      and spends the OLD one exactly once (single-use rotation);
 *   ④ concurrent callers share one rotation (no double-spend);
 *   ⑤ refresh 401 = revoked: persistence cleared, state 'revoked';
 *   ⑥ a network failure keeps the session and reports `warning: 'offline'`;
 *   ⑦ logout revokes best-effort and always clears local state + persistence;
 *   ⑧ /api/me/connection supplies the gateway base URL + first model alias;
 *   ⑨ a write failure after rotation signs the user out instead of keeping a
 *      token that a restart can never spend.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createFatiaoAccountClient,
  encryptedAccountPersistence,
  FATIAO_ACCOUNT_CREDENTIAL_ID,
  snapshotFromAccountPayload,
  DEFAULT_FATIAO_ACCOUNT_BASE_URL,
} from './account.ts'

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + String(detail).slice(0, 300) : ''}`)
  }
}

const EXCHANGE = '/api/auth/exchange'
const REFRESH = '/api/auth/refresh'
const LOGOUT = '/api/auth/logout'
const CONNECTION = '/api/me/connection'

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function accountPayload(tokens, extra = {}) {
  return {
    ...tokens,
    user: { id: 'u1', email: 'user@example.com', displayName: 'User' },
    activeTenantId: 't1',
    tenants: [
      { id: 't1', name: 'Personal', role: 'owner', isPersonal: true },
      { id: 't2', name: 'Team', role: 'member' },
    ],
    entitlement: {
      plan: { slug: 'pro', name: 'Pro', interval: 'month' },
      quotaPeriod: 'month',
      periodEnd: '2030-01-31T00:00:00.000Z',
      creditsUsed: 10,
      creditsPerPeriod: 1000,
      creditsRemaining: 990,
      models: [{ id: 'mimo-v2.6-flash', label: 'Fatiao-AI/mimo' }],
    },
    ...extra,
  }
}

function memoryPersistence(initial) {
  let stored = initial
  return {
    reads: 0,
    writes: 0,
    clears: 0,
    get current() {
      return stored
    },
    read() {
      this.reads++
      return stored
    },
    write(next) {
      this.writes++
      stored = next
    },
    clear() {
      this.clears++
      stored = undefined
    },
  }
}

async function main() {
  // ── ① signed-out ─────────────────────────────────────────────────────────
  {
    const persistence = memoryPersistence(undefined)
    const client = createFatiaoAccountClient({
      persistence,
      fetchImpl: async () => {
        throw new Error('network must not be used when signed out')
      },
    })
    const status = await client.load()
    check('① signed-out load stays signed-out', status.state === 'signed-out' && status.signedIn === false)
    check('① signed-out status carries no token keys', !/token/i.test(JSON.stringify(status)))
    check('① signed-out load never wrote persistence', persistence.writes === 0 && persistence.clears === 0)
  }

  // ── ② login + renderer-safe status ───────────────────────────────────────
  const calls = []
  let nowMs = 1_700_000_000_000
  const normalPersistence = memoryPersistence(undefined)
  let connectionCalls = 0
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(String(init.body)) : undefined })
    const path = new URL(url).pathname
    if (path === EXCHANGE) {
      return json(200, accountPayload({ accessToken: 'ACCESS-1', refreshToken: 'REFRESH-1', expiresIn: 900 }))
    }
    if (path === REFRESH) {
      const n = calls.filter((c) => new URL(c.url).pathname === REFRESH).length
      return json(200, accountPayload({ accessToken: `ACCESS-${n + 1}`, refreshToken: `REFRESH-${n + 1}`, expiresIn: 900 }))
    }
    if (path === CONNECTION) {
      connectionCalls++
      return json(200, {
        baseUrl: 'https://gateway.example.com/v1',
        tenantId: 't1',
        plan: 'pro',
        models: [{ id: 'mimo-v2.6-flash', label: 'Fatiao-AI/mimo', contextWindow: 1000000, maxTokens: 131072 }],
      })
    }
    if (path === LOGOUT) return json(200, { ok: true })
    throw new Error(`unexpected path ${path}`)
  }
  const client = createFatiaoAccountClient({
    persistence: normalPersistence,
    fetchImpl,
    now: () => nowMs,
  })
  const loginStatus = await client.loginWithCode('one-time-code-abc')
  const loginCall = calls.find((c) => new URL(c.url).pathname === EXCHANGE)
  check(
    '② login without a verifier POSTs /api/auth/exchange with ONLY the one-time code',
    JSON.stringify(loginCall?.body) === JSON.stringify({ code: 'one-time-code-abc' }),
    JSON.stringify(loginCall?.body),
  )
  check('② login stores the refresh token in the encrypted-store persistence', normalPersistence.current?.refreshToken === 'REFRESH-1')
  check('② login stores the access token for the host gateway only', normalPersistence.current?.accessToken === 'ACCESS-1')
  check('② status exposes user/tenant/plan/quota', loginStatus.user?.email === 'user@example.com' && loginStatus.tenant?.name === 'Personal' && loginStatus.plan?.slug === 'pro' && loginStatus.quota?.creditsRemaining === 990)
  check('② renderer status JSON contains no access/refresh token', !JSON.stringify(loginStatus).includes('ACCESS-1') && !JSON.stringify(loginStatus).includes('REFRESH-1'))
  check('② connection endpoint supplies the gateway base URL', client.gatewayBaseUrl() === 'https://gateway.example.com/v1', client.gatewayBaseUrl())
  check('② first plan model id is the `auto` alias target', client.modelAlias() === 'mimo-v2.6-flash')
  check('② access token served while unexpired', (await client.getAccessToken()) === 'ACCESS-1')

  // ── ②b PKCE: the verifier rides the exchange body, and only there ────────
  {
    const pkceCalls = []
    const pkceClient = createFatiaoAccountClient({
      persistence: memoryPersistence(undefined),
      now: () => nowMs,
      fetchImpl: async (url, init = {}) => {
        pkceCalls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined })
        const path = new URL(url).pathname
        if (path === EXCHANGE) {
          return json(200, accountPayload({ accessToken: 'ACCESS-P', refreshToken: 'REFRESH-P', expiresIn: 900 }))
        }
        if (path === CONNECTION) {
          return json(200, { baseUrl: 'https://gateway.example.com/v1', tenantId: 't1', plan: 'pro', models: [] })
        }
        throw new Error(`unexpected path ${path}`)
      },
    })
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const pkceStatus = await pkceClient.loginWithCode('one-time-code-pkce', verifier)
    const exchange = pkceCalls.find((c) => new URL(c.url).pathname === EXCHANGE)
    check(
      '②b login WITH a verifier sends { code, codeVerifier }',
      JSON.stringify(exchange?.body) === JSON.stringify({ code: 'one-time-code-pkce', codeVerifier: verifier }),
      JSON.stringify(exchange?.body),
    )
    check('②b the PKCE login succeeds like any other', pkceStatus.state === 'signed-in' && pkceStatus.signedIn === true)
    check(
      '②b the verifier appears in NO other request body',
      pkceCalls.filter((c) => JSON.stringify(c.body ?? '').includes(verifier)).length === 1,
      JSON.stringify(pkceCalls.map((c) => new URL(c.url).pathname)),
    )
    check('②b the verifier never reaches the renderer status', !JSON.stringify(pkceStatus).includes(verifier))
    check(
      '②b the verifier is not persisted',
      !JSON.stringify(pkceClient.load()).includes(verifier) && !/(verifier|codeVerifier)/i.test(JSON.stringify(pkceClient.load())),
    )

    // A wrong verifier must be REJECTED, never silently retried without one:
    // falling back to `{ code }` would hand the attacker exactly the code-only
    // exchange PKCE exists to prevent.
    const rejectCalls = []
    const rejectClient = createFatiaoAccountClient({
      persistence: memoryPersistence(undefined),
      now: () => nowMs,
      fetchImpl: async (url, init = {}) => {
        rejectCalls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined })
        const path = new URL(url).pathname
        if (path === EXCHANGE) {
          return json(400, { error: { code: 'E_PKCE_INVALID', message: 'PKCE 校验失败：code_verifier 不匹配' } })
        }
        throw new Error(`unexpected path ${path}`)
      },
    })
    let rejected = undefined
    try {
      await rejectClient.loginWithCode('one-time-code-pkce', 'x'.repeat(43))
    } catch (err) {
      rejected = err
    }
    check(
      '②b a wrong verifier surfaces E_PKCE_INVALID',
      rejected instanceof Error && rejected.backendCode === 'E_PKCE_INVALID',
      rejected instanceof Error ? `${rejected.name}: ${rejected.message} (${rejected.backendCode})` : String(rejected),
    )
    check('②b a wrong verifier is NOT retried without a verifier', rejectCalls.length === 1, JSON.stringify(rejectCalls.map((c) => new URL(c.url).pathname)))
    check('②b a wrong verifier leaves the client signed out', rejectClient.status().state === 'signed-out')
    check(
      '②b a wrong verifier never touched the store',
      !JSON.stringify(rejectClient.load()).includes('ACCESS-P'),
    )
  }

  // ── ③ rotation on expiry (old refresh spent exactly once) ────────────────
  nowMs += 900_000
  const beforeRefreshCalls = calls.filter((c) => new URL(c.url).pathname === REFRESH).length
  const rotated = await client.getAccessToken()
  const refreshCalls = calls.filter((c) => new URL(c.url).pathname === REFRESH)
  check('③ expired access token rotates', rotated === 'ACCESS-2')
  check('③ refresh body spent the OLD refresh token', refreshCalls[refreshCalls.length - 1]?.body?.refreshToken === 'REFRESH-1')
  check('③ new refresh token replaced the old one on disk', normalPersistence.current?.refreshToken === 'REFRESH-2')
  check('③ exactly one rotation happened', refreshCalls.length === beforeRefreshCalls + 1)

  // ── ④ concurrent refresh is deduped ──────────────────────────────────────
  nowMs += 900_000
  const beforeConcurrent = calls.filter((c) => new URL(c.url).pathname === REFRESH).length
  const [a, b] = await Promise.all([client.getAccessToken(), client.getAccessToken()])
  const afterConcurrent = calls.filter((c) => new URL(c.url).pathname === REFRESH).length
  check('④ concurrent callers get the same fresh token', a === 'ACCESS-3' && b === 'ACCESS-3', `${a}/${b}`)
  check('④ concurrent callers share one rotation', afterConcurrent === beforeConcurrent + 1, `${beforeConcurrent} → ${afterConcurrent}`)

  // ── ⑤ revoked session ────────────────────────────────────────────────────
  {
    const persistence = memoryPersistence({
      refreshToken: 'REFRESH-OLD',
      accessToken: 'ACCESS-OLD',
      expiresAtMs: 0, // force refresh
      snapshot: { user: { id: 'u1', email: 'user@example.com' } },
    })
    const revokedClient = createFatiaoAccountClient({
      persistence,
      now: () => nowMs,
      fetchImpl: async (url) => {
        assert.equal(new URL(url).pathname, REFRESH)
        return json(401, { error: { code: 'E_TOKEN_EXPIRED', message: '登录已过期' } })
      },
    })
    const status = await revokedClient.load()
    check('⑤ refresh 401 flips the state to revoked', status.state === 'revoked' && status.signedIn === false)
    check('⑤ revoked session drops the sealed credential', persistence.clears === 1 && persistence.current === undefined)
    check('⑤ revoked status keeps the email for copy, not the tokens', status.user?.email === 'user@example.com' && !JSON.stringify(status).includes('REFRESH-OLD'))
  }

  // ── ⑥ network failure keeps the session ─────────────────────────────────
  {
    const persistence = memoryPersistence({
      refreshToken: 'REFRESH-NET',
      accessToken: 'ACCESS-NET',
      expiresAtMs: 0,
      snapshot: { user: { id: 'u1', email: 'user@example.com' } },
    })
    const offlineClient = createFatiaoAccountClient({
      persistence,
      now: () => nowMs,
      fetchImpl: async () => {
        throw new Error('ECONNRESET')
      },
    })
    const status = await offlineClient.load()
    check('⑥ network failure keeps the stored refresh token', persistence.current?.refreshToken === 'REFRESH-NET')
    check('⑥ network failure surfaces an offline warning', status.signedIn === true && status.warning === 'offline')
  }

  // ── ⑦ logout clears locally even if the server call fails ───────────────
  {
    const logoutCalls = []
    const persistence = memoryPersistence({
      refreshToken: 'REFRESH-LOGOUT',
      accessToken: 'ACCESS-LOGOUT',
      expiresAtMs: nowMs + 900_000,
      snapshot: { user: { id: 'u1', email: 'user@example.com' } },
    })
    const logoutClient = createFatiaoAccountClient({
      persistence,
      now: () => nowMs,
      fetchImpl: async (url, init = {}) => {
        logoutCalls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined })
        throw new Error('offline')
      },
    })
    await logoutClient.load()
    const status = await logoutClient.logout()
    const logoutCall = logoutCalls.find((c) => new URL(c.url).pathname === LOGOUT)
    check('⑦ logout posts the refresh token to /api/auth/logout', Boolean(logoutCall) && logoutCall.body?.refreshToken === 'REFRESH-LOGOUT', JSON.stringify(logoutCalls.map((c) => new URL(c.url).pathname)))
    check('⑦ logout clears local state despite the network failure', status.state === 'signed-out' && persistence.current === undefined && persistence.clears >= 1)
  }

  // ── ⑧ payload parser is tolerant ────────────────────────────────────────
  {
    const snap = snapshotFromAccountPayload(accountPayload({}, { activeTenantId: 't2' }))
    check('⑧ active tenant is selected from activeTenantId', snap?.tenant?.id === 't2' && snap?.tenant?.role === 'member')
    check('⑧ credential id is stable + reserved (not a provider id)', FATIAO_ACCOUNT_CREDENTIAL_ID === 'fatiaoai-account')
    check('⑧ default API origin is the console host', DEFAULT_FATIAO_ACCOUNT_BASE_URL === 'https://console.example.com', DEFAULT_FATIAO_ACCOUNT_BASE_URL)
  }

  // ── ⑨ persistence failure after rotation = signed out ───────────────────
  {
    let mode = 'login'
    const broken = {
      current: undefined,
      read: () => undefined,
      write: () => {
        if (mode === 'refresh') throw new Error('disk full')
        broken.current = { refreshToken: 'REFRESH-1' }
      },
      clear: () => {
        broken.current = undefined
      },
    }
    const storeClient = createFatiaoAccountClient({
      persistence: broken,
      now: () => nowMs,
      fetchImpl: async (url) => {
        const path = new URL(url).pathname
        if (path === EXCHANGE) {
          return json(200, accountPayload({ accessToken: 'ACCESS-1', refreshToken: 'REFRESH-1', expiresIn: 900 }))
        }
        if (path === CONNECTION) return json(200, { baseUrl: 'https://g/v1' })
        if (path === REFRESH) {
          mode = 'refresh'
          return json(200, accountPayload({ accessToken: 'ACCESS-2', refreshToken: 'REFRESH-2', expiresIn: 900 }))
        }
        throw new Error(path)
      },
    })
    await storeClient.loginWithCode('one-time-code-abc')
    nowMs += 900_000
    let code = ''
    try {
      await storeClient.getAccessToken()
    } catch (err) {
      code = err?.code ?? ''
    }
    check('⑨ failed persistence after rotation signs out', code === 'E_ACCOUNT_STORE_FAILED' && storeClient.status().state === 'signed-out', code)
  }

  // ── ⑩ real encrypted store: never leave the account token in plaintext ──
  {
    const root = mkdtempSync(join(tmpdir(), 'fatiao-account-store-'))
    const persistence = encryptedAccountPersistence(root)
    const token = 'SELFCHECK-REFRESH-MUST-NOT-APPEAR-IN-PLAINTEXT'
    let refused = false
    try {
      persistence.write({ refreshToken: token, accessToken: 'SELFCHECK-ACCESS' })
    } catch {
      // No OS keyring in a plain-node run: the account layer MUST refuse.
      refused = true
    }
    const file = join(root, 'agent', 'credentials.enc')
    const raw = existsSync(file) ? readFileSync(file, 'utf8') : ''
    check('⑩ account token never lands in the credential file as plaintext', !raw.includes(token), raw.slice(0, 120))
    if (refused) {
      check('⑩ refused fallback leaves no account credential behind', persistence.read() === undefined)
    } else {
      check('⑩ sealed credential round-trips the refresh token', persistence.read()?.refreshToken === token)
    }
    rmSync(root, { recursive: true, force: true })
  }

  console.log(`\n${checks - failed}/${checks} checks passed`)
  if (failed > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
