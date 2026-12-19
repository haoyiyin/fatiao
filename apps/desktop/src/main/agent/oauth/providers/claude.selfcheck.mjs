/**
 * Selfcheck for Claude OAuth adapter + rate limit parser.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/claude.selfcheck.mjs
 */

import http from 'node:http'
import assert from 'node:assert/strict'
import { parseClaudeRateLimitHeaders, parseClaudeCliUsageOutput, parseClaudeOAuthUsageResponse } from './claudeLimits'
import { createClaudeOAuthAdapter, CLAUDE_FALLBACK_MODELS, setClaudeClientVersion, getClaudeClientVersion, cacheThinkingSignature, lookupThinkingSignature, clearThinkingSignatureCache } from './claude.ts'
import { setOAuthCredentialStore } from '../storeRef.ts'

let passCount = 0
let failCount = 0

function pass() { passCount++ }
function fail(msg) { failCount++; console.error(`FAIL: ${msg}`) }

let loopbackResolve

async function testParseRateLimitHeadersAllKinds() {
  try {
    const headers = new Map([
      ['anthropic-ratelimit-five_hour-utilization', '0.75'],
      ['anthropic-ratelimit-five_hour-reset', String(Math.floor(Date.now() / 1000) + 18000)],
      ['anthropic-ratelimit-five_hour-status', 'allowed'],
      ['anthropic-ratelimit-seven_day-utilization', '0.5'],
      ['anthropic-ratelimit-seven_day-reset', String(Math.floor(Date.now() / 1000) + 604800)],
      ['anthropic-ratelimit-seven_day-status', 'allowed_warning'],
      ['anthropic-ratelimit-seven_day_opus-utilization', '0.9'],
      ['anthropic-ratelimit-seven_day_opus-reset', String(Math.floor(Date.now() / 1000) + 604800)],
      ['anthropic-ratelimit-seven_day_opus-status', 'rejected'],
      ['anthropic-ratelimit-seven_day_sonnet-utilization', '0.3'],
      ['anthropic-ratelimit-seven_day_sonnet-reset', String(Math.floor(Date.now() / 1000) + 604800)],
      ['anthropic-ratelimit-seven_day_sonnet-status', 'allowed'],
      ['anthropic-ratelimit-seven_day_overage_included-utilization', '0.2'],
      ['anthropic-ratelimit-seven_day_overage_included-reset', String(Math.floor(Date.now() / 1000) + 604800)],
      ['anthropic-ratelimit-seven_day_overage_included-status', 'allowed'],
    ])
    const windows = parseClaudeRateLimitHeaders(headers)
    assert.equal(windows.length, 5, 'Must have 5 windows')
    assert.equal(windows[0].name, '5h', 'First must be 5h')
    assert.equal(windows[1].name, '7d', 'Second must be 7d')
    assert.equal(windows[2].name, '7d · Opus', 'Third must be 7d · Opus')
    assert.equal(windows[3].name, '7d · Sonnet', 'Fourth must be 7d · Sonnet')
    assert.equal(windows[4].name, '7d · Fable', 'Fifth must be 7d · Fable (overage_included)')
    assert.equal(windows[0].used, 75, '5h used must be 75')
    assert.equal(windows[1].status, 'warn', '7d status must be warn')
    assert.equal(windows[2].status, 'rejected', 'Opus status must be rejected')
    pass()
  } catch (err) {
    fail(`Parse rate limit all kinds: ${err.message}`)
  }
}

async function testParseRateLimitHeadersNoFiveHourGuard() {
  try {
    const headers = new Map([
      ['anthropic-ratelimit-five_hour-utilization', '0.75'],
      ['anthropic-ratelimit-five_hour-reset', String(Math.floor(Date.now() / 1000) + 18000)],
      ['anthropic-ratelimit-five_hour-status', 'allowed'],
    ])
    const windowsWith = parseClaudeRateLimitHeaders(headers)
    assert.equal(windowsWith.length, 1, 'Must include 5h when allowed')
    const windowsWithout = parseClaudeRateLimitHeaders(headers, { noFiveHour: true })
    assert.equal(windowsWithout.length, 0, 'Must exclude 5h when guard is set')
    pass()
  } catch (err) {
    fail(`Parse rate limit noFiveHour guard: ${err.message}`)
  }
}

async function testParseRateLimitHeadersStatusMapping() {
  try {
    const headers = new Map([
      ['anthropic-ratelimit-five_hour-utilization', '0.5'],
      ['anthropic-ratelimit-five_hour-reset', String(Math.floor(Date.now() / 1000) + 18000)],
      ['anthropic-ratelimit-five_hour-status', 'rejected'],
    ])
    const windows = parseClaudeRateLimitHeaders(headers)
    assert.equal(windows[0].status, 'rejected', 'Status must map to rejected')
    const headersWarn = new Map([
      ['anthropic-ratelimit-five_hour-utilization', '0.5'],
      ['anthropic-ratelimit-five_hour-reset', String(Math.floor(Date.now() / 1000) + 18000)],
      ['anthropic-ratelimit-five_hour-status', 'allowed_warning'],
    ])
    const windowsWarn = parseClaudeRateLimitHeaders(headersWarn)
    assert.equal(windowsWarn[0].status, 'warn', 'Status must map to warn')
    pass()
  } catch (err) {
    fail(`Parse rate limit status mapping: ${err.message}`)
  }
}

async function testParseRateLimitHeadersLongFormNames() {
  try {
    const headers = new Map([
      ['anthropic-ratelimit-five_hour-utilization', '0.5'],
      ['anthropic-ratelimit-five_hour-reset', String(Math.floor(Date.now() / 1000) + 18000)],
      ['anthropic-ratelimit-five_hour-status', 'allowed'],
      ['anthropic-ratelimit-seven_day_utilization', '0.6'],
      ['anthropic-ratelimit-seven_day_reset', String(Math.floor(Date.now() / 1000) + 604800)],
      ['anthropic-ratelimit-seven_day_status', 'ok'],
      ['anthropic-ratelimit-seven_day_opus_utilization', '0.7'],
      ['anthropic-ratelimit-seven_day_opus_reset', String(Math.floor(Date.now() / 1000) + 604800)],
      ['anthropic-ratelimit-seven_day_opus_status', 'ok'],
      ['anthropic-ratelimit-seven_day_sonnet_utilization', '0.8'],
      ['anthropic-ratelimit-seven_day_sonnet_reset', String(Math.floor(Date.now() / 1000) + 604800)],
      ['anthropic-ratelimit-seven_day_sonnet_status', 'ok'],
      ['anthropic-ratelimit-seven_day_overage_included_utilization', '0.9'],
      ['anthropic-ratelimit-seven_day_overage_included_reset', String(Math.floor(Date.now() / 1000) + 604800)],
      ['anthropic-ratelimit-seven_day_overage_included_status', 'ok'],
    ])
    const windows = parseClaudeRateLimitHeaders(headers)
    assert.equal(windows.length, 5, 'Must accept long form names too')
    pass()
  } catch (err) {
    fail(`Parse rate limit long form names: ${err.message}`)
  }
}

async function testParseCliUsageOutputNormal() {
  try {
    const stdout = `
Session: 75% (reset at Mon, 1 Jan 2025 12:00:00 GMT)
Weekly: 50% (reset at Mon, 8 Jan 2025 12:00:00 GMT)
Opus: 90% (reset at Mon, 8 Jan 2025 12:00:00 GMT)
Sonnet: 30% (reset at Mon, 8 Jan 2025 12:00:00 GMT)
Plan: pro
`
    const result = parseClaudeCliUsageOutput(stdout)
    assert.equal(result.windows.length, 4, 'Must have 4 windows')
    assert.equal(result.plan, 'pro', 'Plan must be pro')
    assert.ok(result.windows[0].id === 'session-5h', 'First window must be session-5h')
    pass()
  } catch (err) {
    fail(`Parse CLI usage normal: ${err.message}`)
  }
}

async function testParseCliUsageOutputEnterprise() {
  try {
    const stdout = `
enterprise_usage_based: true
Overage: $10.00
`
    const result = parseClaudeCliUsageOutput(stdout)
    assert.equal(result.enterpriseUsageBased, true, 'Must detect enterprise usage based')
    assert.equal(result.windows.length, 0, 'No fixed windows for enterprise')
    assert.ok(result.overageNote?.includes('$10.00'), 'Must capture overage note')
    pass()
  } catch (err) {
    fail(`Parse CLI usage enterprise: ${err.message}`)
  }
}

async function testParseCliUsageOutputIdleUnstarted() {
  try {
    const stdout = `
Session: 0% (not started)
`
    const result = parseClaudeCliUsageOutput(stdout)
    assert.equal(result.windows.length, 0, 'Idle unstarted session not fabricated')
    pass()
  } catch (err) {
    fail(`Parse CLI usage idle unstarted: ${err.message}`)
  }
}

async function testClaudeLoginPersistenceStatus() {
  try {
    const inMemStore = { store: {}, read: async (id) => inMemStore.store[id], modify: async (id, fn) => { inMemStore.store[id] = await fn(inMemStore.store[id]); return inMemStore.store[id] }, delete: async (id) => { delete inMemStore.store[id] } }
    setOAuthCredentialStore(inMemStore)

    let capturedClientId = null
    let capturedRedirectUri = null
    const fetchFn = async (url, opts) => {
      if (url.includes('/token')) {
        assert.equal(opts?.headers?.['Content-Type'], 'application/json', 'Token exchange must use JSON')
        const body = JSON.parse(opts.body)
        assert.equal(body.client_id, '9d1c250a-e61b-44d9-88ed-5944d1962f5e', 'Must use real Anthropic client_id')
        assert.ok(body.state, 'Token exchange must include state')
        assert.ok(body.redirect_uri, 'Token exchange must include redirect_uri')
        assert.ok(body.code_verifier, 'Token exchange must include code_verifier')
        return { ok: true, json: async () => ({ access_token: 'mock-access', refresh_token: 'mock-refresh', expires_in: 3600, account_label: 'test@claude.ai' }) }
      }
      return { ok: false }
    }

    const adapter = createClaudeOAuthAdapter({ fetchFn, callbackPort: 0 }) // omit credentialStore to use storeRef

    const ctx = {
      dataRoot: '/tmp/test',
      signal: AbortSignal.timeout(10_000),
      method: 'pkce',
      prompt: async () => '',
      notify: () => {},
      openExternal: async (u) => {
        const authorizeUrl = new URL(u)
        capturedClientId = authorizeUrl.searchParams.get('client_id')
        capturedRedirectUri = authorizeUrl.searchParams.get('redirect_uri')
        assert.equal(capturedClientId, '9d1c250a-e61b-44d9-88ed-5944d1962f5e', 'Authorize URL must use real Anthropic client_id')
        assert.ok(capturedRedirectUri?.startsWith('http://localhost:'), 'redirect_uri must use localhost')
        const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
        const state = authorizeUrl.searchParams.get('state')
        await fetch(`${redirectUri}?code=mock-code&state=${state}`).catch(() => {})
        return true
      },
    }

    await adapter.login(ctx)

    const saved = inMemStore.store['claude-oauth']
    assert.ok(saved, 'Default store must persist claude-oauth')
    assert.equal(saved.type, 'oauth', 'Type must be oauth')
    assert.ok(saved.access, 'Must have access token')
    assert.equal(saved.refresh, 'mock-refresh', 'Refresh token must be preserved')
    assert.equal(saved.accountLabel, 'test@claude.ai', 'Account label must match')

    const status = await adapter.status(ctx, saved)
    assert.equal(status.signedIn, true, 'Must be signed in')
    assert.equal(status.status, 'connected', 'Status must be connected')
    assert.equal(status.accountLabel, 'test@claude.ai', 'Account label must match')

    pass()
  } catch (err) {
    fail(`Claude login/persistence/status: ${err.message}`)
  } finally {
    setOAuthCredentialStore(undefined)
  }
}

async function testPkceSignInStoresUnderClaudeOAuthOnly() {
  try {
    const localStore = { store: { anthropic: { type: 'api_key', key: 'existing-key' } }, read: async (id) => localStore.store[id], modify: async (id, fn) => { localStore.store[id] = await fn(localStore.store[id]); return localStore.store[id] }, delete: async () => {} }
    const fetchFn = async (url, opts) => {
      if (url.includes('/token')) {
        return { ok: true, json: async () => ({ access_token: 'mock-access', refresh_token: '', expires_in: 3600, account_label: 'test@claude.ai' }) }
      }
      return { ok: false }
    }
    const adapter = createClaudeOAuthAdapter({ fetchFn, callbackPort: 0, credentialStore: localStore })
    let notifyEvents = []
    await adapter.login({
      dataRoot: '/tmp/test',
      signal: AbortSignal.timeout(10_000),
      method: 'pkce',
      prompt: async () => '',
      notify: (ev) => { notifyEvents.push(ev) },
      openExternal: async (u) => { const p = new URL(u); const redir = p.searchParams.get('redirect_uri'); const st = p.searchParams.get('state'); await fetch(`${redir}?code=mock-code&state=${st}`); return true },
    })
    const cred = localStore.store['claude-oauth']
    assert.ok(cred?.type === 'oauth', 'Credential type must be oauth')
    assert.ok(cred.access === 'mock-access', 'Access token must match')
    assert.equal(localStore.store['anthropic']?.key, 'existing-key', 'Anthropic key must remain unchanged')
    assert.equal(cred.authMode, 'pkce', 'Auth mode must be pkce')
    pass()
  } catch (err) {
    fail(`PKCE sign-in stores under claude-oauth only: ${err.message}`)
  }
}

async function testForwardRequestAndOnPassiveResponse() {
  try {
    const localStore = { store: { 'claude-oauth': { type: 'oauth', access: 'secret-token', refresh: '', expires: Date.now() + 3600_000 } }, read: async (id) => localStore.store[id], modify: async (id, fn) => { localStore.store[id] = await fn(localStore.store[id]); return localStore.store[id] }, delete: async () => {} }
    let capturedHeaders = {}
    const mockRes = {
      status: 200,
      headers: new Map([
        ['anthropic-ratelimit-five_hour-utilization', '0.5'],
        ['anthropic-ratelimit-five_hour-reset', String(Math.floor(Date.now() / 1000) + 18000)],
        ['anthropic-ratelimit-five_hour-status', 'allowed'],
      ]),
      ok: true,
      json: async () => ({ output: [] }),
    }
    const fetchFn = async (_url, init) => { const hdrs = init?.headers ?? {}; capturedHeaders = typeof hdrs === 'object' ? hdrs : {}; return mockRes }
    const adapter = createClaudeOAuthAdapter({ fetchFn, apiBaseUrl: 'https://api.anthropic.com', callbackPort: 0, credentialStore: localStore })
    const cred = localStore.store['claude-oauth']
    assert.ok(cred, 'Credential must exist')
    await adapter.forwardRequest?.(
      { dataRoot: '/tmp/test', signal: AbortSignal.timeout(10_000), getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async (res) => {} },
      { method: 'POST', path: '/messages', search: '', headers: {}, body: new Uint8Array() },
    )
    assert.equal(capturedHeaders['authorization'], 'Bearer secret-token', 'Must attach Bearer token')
    assert.equal(capturedHeaders['anthropic-version'], '2023-06-01', 'Must set version header')
    assert.equal(capturedHeaders['x-api-key'], undefined, 'Must strip x-api-key header')
    assert.ok(capturedHeaders['anthropic-beta']?.includes('oauth-2025-04-20'), 'Must include oauth-2025-04-20 beta flag')
    const snap = await adapter.onPassiveResponse?.({ dataRoot: '/tmp/test' }, mockRes)
    assert.ok(snap, 'Must return snapshot on passive response')
    assert.equal(snap?.source, 'passive', 'Source must be passive')
    assert.equal(snap?.windows.length, 1, 'Must have one window')
    pass()
  } catch (err) {
    fail(`Forward request and onPassiveResponse: ${err.message}`)
  }
}

async function testMissingCliDegradesCleanly() {
  try {
    const localStore = { store: {}, read: async (id) => localStore.store[id], modify: async (id, fn) => { localStore.store[id] = await fn(localStore.store[id]); return localStore.store[id] }, delete: async () => {} }
    const adapter = createClaudeOAuthAdapter({ execCli: undefined, callbackPort: 0, credentialStore: localStore })
    const snap = await adapter.readQuota?.({ dataRoot: '/tmp/test' }, { type: 'oauth', access: 't', accountLabel: 'u', authMode: 'cli' })
    assert.equal(snap?.status, 'unavailable', 'Status must be unavailable')
    assert.equal(snap?.windows.length, 0, 'No windows')
    assert.equal(snap?.source, 'passive', 'Source must be passive')
    pass()
  } catch (err) {
    fail(`Missing CLI degrades cleanly: ${err.message}`)
  }
}

async function testLoopbackRedirectWithCodeAndState() {
  try {
    const localStore = { 'anthropic': { type: 'api_key', key: 'existing-key' }, 'claude-oauth': undefined, read: async (id) => localStore[id], modify: async (id, fn) => { localStore[id] = await fn(localStore[id]); return localStore[id] }, delete: async () => {} }
    const fetchFn = async (url, opts) => {
      if (url.includes('/token')) {
        return { ok: true, json: async () => ({ access_token: 'mock-access', refresh_token: '', expires_in: 3600, account_label: 'test@claude.ai' }) }
      }
      return { ok: false }
    }
    const adapter = createClaudeOAuthAdapter({ fetchFn, callbackPort: 0, credentialStore: localStore })
    await adapter.login({
      dataRoot: '/tmp/test',
      signal: AbortSignal.timeout(10_000),
      method: 'pkce',
      prompt: async () => '',
      notify: () => {},
      openExternal: async (u) => {
        const authorizeUrl = new URL(u)
        const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
        const state = authorizeUrl.searchParams.get('state')
        await fetch(`${redirectUri}?code=mock-code&state=${state}`).catch(() => {})
        return true
      },
    })
    assert.ok(localStore['claude-oauth']?.access === 'mock-access', 'Access token must be stored')
    assert.equal(localStore['anthropic'].key, 'existing-key', 'Anthropic key must remain unchanged')
    pass()
  } catch (err) {
    fail(`Loopback redirect with code and state: ${err.message}`)
  }
}

async function testCallbackServerEaddrinuse() {
  try {
    const localStore = { 'anthropic': { type: 'api_key', key: 'existing-key' }, 'claude-oauth': undefined, read: async (id) => localStore[id], modify: async (id, fn) => { localStore[id] = await fn(localStore[id]); return localStore[id] }, delete: async () => {} }
    // Start a server on port 0 to get an available port
    const blocker = await new Promise((resolve) => {
      const srv = http.createServer(() => {})
      srv.listen(0, '127.0.0.1', () => resolve(srv))
    })
    const blockedPort = blocker.address().port
    const fetchFn = async (url, opts) => {
      if (url.includes('/token')) {
        return { ok: true, json: async () => ({ access_token: 'mock-access', refresh_token: '', expires_in: 3600, account_label: 'test@claude.ai' }) }
      }
      return { ok: false }
    }
    const adapter = createClaudeOAuthAdapter({ fetchFn, callbackPort: blockedPort, credentialStore: localStore })
    let notifyEvents = []
    await adapter.login({
      dataRoot: '/tmp/test',
      signal: AbortSignal.timeout(10_000),
      method: 'pkce',
      prompt: async () => '',
      notify: (ev) => { notifyEvents.push(ev) },
      openExternal: async (u) => {
        const authorizeUrl = new URL(u)
        const redirectUri = authorizeUrl.searchParams.get('redirect_uri')
        const state = authorizeUrl.searchParams.get('state')
        // Use the port that was bound (likely different due to EADDRINUSE fallback)
        await fetch(`${redirectUri}?code=mock-code&state=${state}`).catch(() => {})
        return true
      },
    })
    try {
      assert.ok(localStore['claude-oauth']?.access === 'mock-access', 'Must succeed with EADDRINUSE fallback')
      pass()
    } finally {
      blocker.close()
    }
  } catch (err) {
    fail(`Callback server EADDRINUSE handling: ${err.message}`)
  }
}


async function testDefaultExecCliWired() {
  try {
    const fs = await import('node:fs')
    const src = fs.readFileSync(new URL('./claude.ts', import.meta.url), 'utf8')
    assert.ok(/function defaultExecCli\(/.test(src), 'claude.ts must define a default execCli')
    assert.ok(/execFile\(/.test(src), 'default execCli must use node:child_process execFile')
    // No-arg adapter must not blow up; readQuota either reads the real CLI or degrades.
    const adapter = createClaudeOAuthAdapter()
    const snap = await adapter.readQuota?.({ dataRoot: '/tmp/fatiao-noop' }, { type: 'oauth', access: 't' })
    assert.ok(snap && typeof snap.status === 'string', 'no-arg adapter readQuota returns a snapshot')
    pass()
  } catch (err) {
    fail(`Default execCli wired: ${err.message}`)
  }
}

async function testRefresh401Expired() {
  try {
    const { OAuthCredentialExpiredError } = await import('../types')
    const localStore = { read: async () => ({ type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 3600_000 }), modify: async (_id, fn) => fn(await localStore.read()), delete: async () => {} }
    const fetchFn = async () => new Response('{"error":"invalid_grant"}', { status: 401 })
    const adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: localStore })
    let threw = null
    try {
      await adapter.refresh({ dataRoot: '/tmp' }, { type: 'oauth', access: 'a', refresh: 'r' })
    } catch (err) {
      threw = err
    }
    assert.ok(threw instanceof OAuthCredentialExpiredError, 'HTTP 401 refresh must throw OAuthCredentialExpiredError')
    pass()
  } catch (err) {
    fail(`Refresh 401 classification: ${err.message}`)
  }
}

async function testRefreshLogoutGuard() {
  try {
    const { OAuthCredentialExpiredError } = await import('../types')
    let wrote = false
    const localStore = {
      read: async () => ({ type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 3600_000 }),
      modify: async (_id, fn) => { const next = await fn(undefined); if (next !== undefined) wrote = true; return next },
      delete: async () => {},
    }
    const fetchFn = async () => new Response(JSON.stringify({ access_token: 'late', refresh_token: 'late-r', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: localStore })
    let threw = null
    try {
      await adapter.refresh({ dataRoot: '/tmp' }, { type: 'oauth', access: 'a', refresh: 'r', expires: 1 })
    } catch (err) {
      threw = err
    }
    assert.ok(threw instanceof OAuthCredentialExpiredError, 'logged-out Claude refresh must throw OAuthCredentialExpiredError')
    assert.equal(wrote, false, 'logged-out Claude account must not be written back')
    pass()
  } catch (err) {
    fail(`Refresh logout guard: ${err.message}`)
  }
}

async function testForwardRequestSignal() {
  try {
    let capturedSignal
    const fetchFn = async (_url, init) => { capturedSignal = init?.signal; return new Response('{}', { status: 200 }) }
    const localStore = { read: async () => ({ type: 'oauth', access: 'a' }), modify: async (_id, fn) => fn(await localStore.read()), delete: async () => {} }
    const adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: localStore })
    const ctrl = new AbortController()
    const cred = { type: 'oauth', access: 'a' }
    await adapter.forwardRequest(
      { dataRoot: '/tmp', signal: ctrl.signal, getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} },
      { method: 'POST', path: '/v1/messages', search: '', headers: {}, body: new Uint8Array() },
    )
    assert.strictEqual(capturedSignal, ctrl.signal, 'ctx.signal must reach upstream fetch')
    pass()
  } catch (err) {
    fail(`Forward signal: ${err.message}`)
  }
}

async function testDynamicListModels() {
  try {
    const localStore = { store: {}, read: async (id) => localStore.store[id], modify: async (id, fn) => { localStore.store[id] = await fn(localStore.store[id]); return localStore.store[id] }, delete: async () => {} }
    let calls = []
    const fetchFn = async (url, init) => {
      calls.push(String(url))
      const u = new URL(String(url))
      if (u.pathname === '/v1/models' && !u.searchParams.get('after_id')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'claude-opus-4-6', display_name: 'Opus 4.6', capabilities: { thinking: { supported: true }, image_input: { supported: true } }, max_input_tokens: 200000, max_tokens: 64000 }, { id: 'claude-old', lifecycle: 'retired' }, { id: '  ' }, { id: 'claude-opus-4-6' }], has_more: true, last_id: 'claude-opus-4-6' }) }
      if (u.pathname === '/v1/models' && u.searchParams.get('after_id')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'claude-haiku-4-5', name: 'Haiku', capabilities: { thinking: { supported: false }, image_input: { supported: false } } }], has_more: false }) }
      return { ok: false, status: 404, json: async () => ({}) }
    }
    const adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: localStore, apiBaseUrl: 'https://api.anthropic.com/v1' })
    const models = await adapter.listModels({ dataRoot: '/tmp/test', signal: AbortSignal.timeout(5000) }, { type: 'oauth', access: 'tok' })
    assert.equal(models.length, 2, 'retired/empty/dup filtered, pagination included')
    assert.equal(models[0].name, 'Opus 4.6')
    assert.equal(models[1].reasoning, false)
    assert.deepEqual(models[1].input, ['text'])
    assert.ok(!calls.some((c) => c.includes('/v1/v1/')), 'no duplicated /v1')
    assert.deepEqual(CLAUDE_FALLBACK_MODELS.map((m) => m.id), ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'])
    pass()
  } catch (err) { fail(`Dynamic listModels: ${err.message}`) }
}
async function testListModels401RefreshAndFallback() {
  try {
    const localStore = { store: { 'claude-oauth': { type: 'oauth', access: 'old', refresh: 'r1', expires: Date.now() + 3600000 } }, read: async (id) => localStore.store[id], modify: async (id, fn) => { localStore.store[id] = await fn(localStore.store[id]); return localStore.store[id] }, delete: async () => {} }
    let modelsCalls = 0
    const fetchFn = async (url, init) => {
      const s = String(url)
      if (s.includes('/oauth/token') || s.includes('console.anthropic.com')) return { ok: true, status: 200, json: async () => ({ access_token: 'new-access', refresh_token: 'r2', expires_in: 3600 }) }
      if (s.includes('/v1/models')) { modelsCalls++; if (modelsCalls === 1) return { ok: false, status: 401, json: async () => ({}) }; return { ok: true, status: 200, json: async () => ({ data: [{ id: 'claude-sonnet-4-6' }], has_more: false }) } }
      return { ok: false, status: 404, json: async () => ({}) }
    }
    const adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: localStore })
    const models = await adapter.listModels({ dataRoot: '/tmp/test', signal: AbortSignal.timeout(5000) }, localStore.store['claude-oauth'])
    assert.equal(models[0].id, 'claude-sonnet-4-6', '401 refresh retry succeeds')
    assert.equal(modelsCalls, 2)
    // offline fallback
    const adapter2 = createClaudeOAuthAdapter({ fetchFn: async () => { throw new Error('offline') }, credentialStore: localStore })
    const fb = await adapter2.listModels({ dataRoot: '/tmp/test', signal: AbortSignal.timeout(5000) }, { type: 'oauth', access: 't' })
    assert.deepEqual(fb.map((m) => m.id), CLAUDE_FALLBACK_MODELS.map((m) => m.id))
    pass()
  } catch (err) { fail(`ListModels 401/fallback: ${err.message}`) }
}
async function testParseOAuthUsage() {
  try {
    const snap = parseClaudeOAuthUsageResponse({ five_hour: { utilization: 25, resets_at: null }, seven_day: { utilization: 101, resets_at: '2030-01-08T00:00:00Z' }, seven_day_sonnet: { utilization: 85, resets_at: 1893456000 }, seven_day_fable: { utilization: 10, resets_at: 1893456000000 } }, { nowMs: 1700000000000 })
    assert.equal(snap.windows.length, 4)
    assert.equal(snap.windows[0].id, '5h'); assert.equal(snap.windows[0].used, 25); assert.equal(snap.windows[0].resetsAt, undefined)
    assert.equal(snap.windows[1].used, 100); assert.equal(snap.windows[1].status, 'rejected')
    assert.equal(snap.windows[2].status, 'warn'); assert.equal(snap.windows[2].resetsAt, new Date(1893456000000).toISOString())
    assert.equal(snap.windows[3].id, '7d-fable')
    const snap2 = parseClaudeOAuthUsageResponse({ limits: [{ kind: 'session', percent: 30, resets_at: null }, { kind: 'weekly_all', utilization: 40, resets_at: null }, { kind: 'weekly_scoped', percent: 55, resets_at: null, scope: { model: { display_name: 'Sonnet' } } }] })
    assert.equal(snap2.windows.length, 3)
    assert.equal(snap2.windows[2].name, '7d · Sonnet')
    const empty = parseClaudeOAuthUsageResponse({})
    assert.equal(empty.status, 'unavailable'); assert.equal(empty.source, 'unavailable')
    pass()
  } catch (err) { fail(`parseClaudeOAuthUsageResponse: ${err.message}`) }
}
async function testReadQuota401RefreshRetry() {
  try {
    const localStore = { store: { 'claude-oauth': { type: 'oauth', access: 'old-access', refresh: 'r1', expires: Date.now() + 3600000 } }, read: async (id) => localStore.store[id], modify: async (id, fn) => { localStore.store[id] = await fn(localStore.store[id]); return localStore.store[id] }, delete: async () => {} }
    let usageCalls = 0
    let cliCalled = false
    const fetchFn = async (url) => {
      const s = String(url)
      if (s.includes('/oauth/token')) return new Response(JSON.stringify({ access_token: 'new-access', refresh_token: 'r2', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (s.includes('/api/oauth/usage')) {
        usageCalls++
        if (usageCalls === 1) return new Response('{}', { status: 401 })
        return new Response(JSON.stringify({ five_hour: { utilization: 42, resets_at: '2030-01-01T00:00:00Z' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }
    const adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: localStore, execCli: async () => { cliCalled = true; return { stdout: '', stderr: '', exitCode: 0 } } })
    const snap = await adapter.readQuota({ dataRoot: '/tmp/test', signal: AbortSignal.timeout(5000) }, localStore.store['claude-oauth'])
    assert.equal(usageCalls, 2, '401 must trigger exactly one retry after refresh')
    assert.equal(snap.windows.length, 1, 'Retry must return live usage windows')
    assert.equal(snap.windows[0].used, 42)
    assert.equal(snap.source, 'active', 'Live usage must not degrade to passive')
    assert.equal(cliCalled, false, 'Live usage after refresh must skip the CLI')
    assert.equal(localStore.store['claude-oauth'].access, 'new-access', 'Refresh must persist the new access token')
    pass()
  } catch (err) { fail(`readQuota 401 refresh retry: ${err.message}`) }
}

async function testReadQuota401RefreshExpiredRethrows() {
  try {
    const { OAuthCredentialExpiredError } = await import('../types')
    const localStore = { store: { 'claude-oauth': { type: 'oauth', access: 'old-access', refresh: 'r1', expires: Date.now() + 3600000 } }, read: async (id) => localStore.store[id], modify: async (id, fn) => { localStore.store[id] = await fn(localStore.store[id]); return localStore.store[id] }, delete: async () => {} }
    let cliCalled = false
    const fetchFn = async (url) => {
      const s = String(url)
      if (s.includes('/oauth/token')) return new Response('{"error":"invalid_grant"}', { status: 401 })
      if (s.includes('/api/oauth/usage')) return new Response('{}', { status: 401 })
      return new Response('{}', { status: 404 })
    }
    const adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: localStore, execCli: async () => { cliCalled = true; return { stdout: '', stderr: '', exitCode: 0 } } })
    let threw = null
    try {
      await adapter.readQuota({ dataRoot: '/tmp/test', signal: AbortSignal.timeout(5000) }, localStore.store['claude-oauth'])
    } catch (err) {
      threw = err
    }
    assert.ok(threw instanceof OAuthCredentialExpiredError, 'Expired refresh token must reject readQuota with OAuthCredentialExpiredError')
    assert.equal(cliCalled, false, 'Expired refresh must not degrade to the CLI')
    pass()
  } catch (err) { fail(`readQuota 401 refresh expired rethrow: ${err.message}`) }
}

async function testReadQuotaLiveAndCliFallback() {
  try {
    const localStore = { store: { 'claude-oauth': { type: 'oauth', access: 'old', refresh: 'r', expires: Date.now() + 3600000 } }, read: async (id) => localStore.store[id], modify: async (id, fn) => { localStore.store[id] = await fn(localStore.store[id]); return localStore.store[id] }, delete: async () => {} }
    let cliCalled = false
    const fetchFn = async (url) => { if (String(url).includes('/api/oauth/usage')) return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 42, resets_at: '2030-01-01T00:00:00Z' } }) }; return { ok: false, status: 404, json: async () => ({}) } }
    const adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: localStore, execCli: async () => { cliCalled = true; return { stdout: '', stderr: '', exitCode: 0 } } })
    const snap = await adapter.readQuota({ dataRoot: '/tmp/test', signal: AbortSignal.timeout(5000) }, { type: 'oauth', access: 'tok', authMode: 'pkce' })
    assert.equal(snap.windows[0].used, 42); assert.equal(cliCalled, false, 'live usage avoids CLI')
    // CLI mode skips live API and uses CLI
    const adapter2 = createClaudeOAuthAdapter({ fetchFn, credentialStore: localStore, execCli: async () => { cliCalled = true; return { stdout: 'Session: 75% (reset at Mon, 1 Jan 2030 12:00:00 GMT)\n', stderr: '', exitCode: 0 } } })
    cliCalled = false
    const snap2 = await adapter2.readQuota({ dataRoot: '/tmp/test', signal: AbortSignal.timeout(5000) }, { type: 'oauth', access: 'tok', authMode: 'cli' })
    assert.equal(cliCalled, true); assert.equal(snap2.windows.length, 1)
    pass()
  } catch (err) { fail(`readQuota live/CLI fallback: ${err.message}`) }
}

async function testClaudeProtocolHeadersAndVersion() {
  try {
    const orig = getClaudeClientVersion()
    try {
      assert.equal(orig, '2.1.75')
      setClaudeClientVersion('9.9.9')
      assert.equal(getClaudeClientVersion(), '9.9.9')
      let seenHeaders = {}
      const fetchFn = async (_url, init) => {
        seenHeaders = init?.headers ?? {}
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const cred = { type: 'oauth', access: 'tok' }
      const adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: { read: async () => cred, modify: async (_id, fn) => fn(cred), delete: async () => {} } })
      await adapter.forwardRequest(
        { dataRoot: '/tmp', signal: new AbortController().signal, getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} },
        { method: 'POST', path: '/v1/messages', search: '', headers: { 'x-fatiao-session-id': 'claude-sess-1', 'anthropic-beta': '  oauth-2025-04-20 , custom-flag , custom-flag ' }, body: new Uint8Array(Buffer.from('{}')) },
      )
      assert.equal(seenHeaders['user-agent'], 'claude-cli/9.9.9')
      const betas = seenHeaders['anthropic-beta'].split(',')
      assert.deepEqual(betas, ['oauth-2025-04-20', 'claude-code-20250219', 'custom-flag'])
      assert.equal(seenHeaders['x-stainless-lang'], 'js')
      assert.equal(seenHeaders['x-stainless-runtime'], 'node')
      assert.ok(seenHeaders['x-stainless-os'])
      assert.ok(seenHeaders['x-stainless-arch'])
      assert.equal(seenHeaders['x-claude-code-session-id'], 'claude-sess-1')
      assert.equal(seenHeaders['x-fatiao-session-id'], undefined)
      pass()
    } finally { setClaudeClientVersion(orig) }
  } catch (err) { fail(`Claude protocol headers/version: ${err.message}`) }
}

async function testClaudeThinkingSignatureCacheRestoreAndObserve() {
  try {
    clearThinkingSignatureCache()
    const cred = { type: 'oauth', access: 'tok' }
    const store = { read: async () => cred, modify: async (_id, fn) => fn(cred), delete: async () => {} }
    // Non-streaming response caches signature.
    let fetchFn = async () => new Response(JSON.stringify({
      content: [{ type: 'thinking', thinking: 'deep thought', signature: 'sig-json-1' }, { type: 'text', text: 'ok' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    let adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: store })
    const ctx = { dataRoot: '/tmp', signal: new AbortController().signal, getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} }
    const reqBody = { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 }
    await adapter.forwardRequest(ctx, { method: 'POST', path: '/v1/messages', search: '', headers: { 'x-fatiao-session-id': 'sess-sig' }, body: new Uint8Array(Buffer.from(JSON.stringify(reqBody))) })
    assert.equal(lookupThinkingSignature('sess-sig', 'deep thought'), 'sig-json-1', 'non-stream thinking signature cached')

    // Next request missing signature restores it from cache.
    let capturedBody = null
    fetchFn = async (_url, init) => {
      capturedBody = JSON.parse(Buffer.from(init.body).toString())
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: store })
    const secondBody = {
      model: 'claude-sonnet-4-6',
      max_tokens: 100,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'deep thought' }, { type: 'text', text: 'ok' }] },
        { role: 'user', content: 'again' },
      ],
    }
    await adapter.forwardRequest(ctx, { method: 'POST', path: '/v1/messages', search: '', headers: { 'x-fatiao-session-id': 'sess-sig' }, body: new Uint8Array(Buffer.from(JSON.stringify(secondBody))) })
    assert.equal(capturedBody.messages[1].content[0].signature, 'sig-json-1', 'missing thinking signature restored')

    // Streaming response observes thinking_delta + signature_delta.
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":1,"output_tokens":0}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"stream thought"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-stream-1"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n')
    fetchFn = async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: store })
    const streamRes = await adapter.forwardRequest(ctx, { method: 'POST', path: '/v1/messages', search: '', headers: { 'x-fatiao-session-id': 'sess-stream' }, body: new Uint8Array(Buffer.from(JSON.stringify({ ...reqBody, stream: true }))) })
    const text = await streamRes.text()
    assert.ok(text.includes('signature_delta'), 'stream pass-through intact')
    assert.equal(lookupThinkingSignature('sess-stream', 'stream thought'), 'sig-stream-1', 'stream signature cached')
    pass()
  } catch (err) { fail(`Claude thinking signature cache: ${err.message}`) }
}

async function testClaudeThinking400StripRetry() {
  try {
    const cred = { type: 'oauth', access: 'tok' }
    const store = { read: async () => cred, modify: async (_id, fn) => fn(cred), delete: async () => {} }
    let calls = 0
    const bodies = []
    const fetchFn = async (_url, init) => {
      calls++
      bodies.push(JSON.parse(Buffer.from(init.body).toString()))
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: 'invalid thinking block signature' } }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const adapter = createClaudeOAuthAdapter({ fetchFn, credentialStore: store })
    const ctx = { dataRoot: '/tmp', signal: new AbortController().signal, getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} }
    const body = {
      model: 'claude-sonnet-4-6',
      max_tokens: 100,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'bad', signature: 'old' }, { type: 'redacted_thinking', data: 'x' }, { type: 'text', text: 'keep' }] },
        { role: 'user', content: 'next' },
      ],
    }
    const res = await adapter.forwardRequest(ctx, { method: 'POST', path: '/v1/messages', search: '', headers: { 'x-fatiao-session-id': 'sess-400' }, body: new Uint8Array(Buffer.from(JSON.stringify(body))) })
    assert.equal(calls, 2, '400 thinking/signature retries exactly once')
    assert.equal(res.status, 200)
    const retried = bodies[1]
    const assistant = retried.messages.find((m) => m.role === 'assistant')
    assert.ok(assistant, 'assistant message retained')
    assert.equal(assistant.content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking'), false, 'thinking blocks stripped')
    assert.equal(assistant.content[0].type, 'text')
    pass()
  } catch (err) { fail(`Claude 400 thinking signature retry: ${err.message}`) }
}

try {
  await testParseRateLimitHeadersAllKinds()
  await testParseRateLimitHeadersNoFiveHourGuard()
  await testParseRateLimitHeadersStatusMapping()
  await testParseRateLimitHeadersLongFormNames()
  await testParseCliUsageOutputNormal()
  await testParseCliUsageOutputEnterprise()
  await testParseCliUsageOutputIdleUnstarted()
  await testPkceSignInStoresUnderClaudeOAuthOnly()
  await testForwardRequestAndOnPassiveResponse()
  await testMissingCliDegradesCleanly()
  await testLoopbackRedirectWithCodeAndState()
  await testClaudeLoginPersistenceStatus()
  await testCallbackServerEaddrinuse()
  await testDefaultExecCliWired()
  await testRefresh401Expired()
  await testRefreshLogoutGuard()
  await testForwardRequestSignal()
  await testDynamicListModels()
  await testListModels401RefreshAndFallback()
  await testParseOAuthUsage()
  await testReadQuotaLiveAndCliFallback()
  await testReadQuota401RefreshRetry()
  await testReadQuota401RefreshExpiredRethrows()
  await testClaudeProtocolHeadersAndVersion()
  await testClaudeThinkingSignatureCacheRestoreAndObserve()
  await testClaudeThinking400StripRetry()
  console.log(`${passCount} passed, ${failCount} failed`)
  process.exit(failCount > 0 ? 1 : 0)
} catch (err) {
  console.error(`Fatal: ${err.message}`)
  console.error(`${passCount} passed, ${failCount + 1} failed`)
  process.exit(1)
} finally {
  stopMockServers?.()
}
