/**
 * Selfcheck for the MiniMax OAuth adapter (`minimax.ts`) and its quota parser
 * (`minimaxUsage.ts`).
 *
 * Why this gate exists: the MiniMax device flow is region-aware, the wire
 * `*_usage_count` field is ambiguous (used vs remaining), and a token-endpoint
 * `resource_url` must never become an SSRF pivot. A bearer-authenticated request
 * must also never follow an HTTP redirect off-origin, and a quota read must be
 * bounded so a stalled endpoint cannot pin `quotaService`'s `inFlight` map.
 * Everything below runs offline against 127.0.0.1 loopback mock servers or an
 * injected `fetchFn`/`sleepFn`.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/providers/minimax.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMiniMaxOAuthAdapter, minimaxOAuthAdapter, MINIMAX_FALLBACK_MODELS } from './minimax.ts'
import { parseMiniMaxQuotaResponse, resolveMiniMaxQuotaCounts, parsePercentValue } from './minimaxUsage.ts'
import { OAuthCredentialExpiredError } from '../types.ts'
import { isFallbackModelList } from './shared.ts'

const CLIENT_ID = '659cf4c1-615c-45f6-a5f6-4bf15eb476e5'
const CN_USAGE_URL = 'https://platform.minimaxi.com/user-center/payment/token-plan'
const GLOBAL_USAGE_URL = 'https://platform.minimax.io/user-center/payment/token-plan'

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed++
  } catch (e) {
    console.error(`FAIL: ${name}`)
    console.error(e)
    failed++
  }
}

const tempRoot = mkdtempSync(join(tmpdir(), 'fatiao-minimax-'))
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

function sendJson(res, httpStatus, payload) {
  res.writeHead(httpStatus, { 'Content-Type': 'application/json' })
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

function deviceResponse(origin, form, overrides) {
  return {
    user_code: 'MINI-CODE',
    device_code: 'mm-device-code',
    verification_uri: `${origin}/device`,
    verification_uri_complete: `${origin}/device?user_code=MINI-CODE`,
    expires_in: 600,
    interval: 3000,
    state: form.get('state'),
    ...(overrides || {}),
  }
}

async function startDeviceServer(options) {
  const state = { deviceForm: null, deviceHeaders: null, tokenForms: [], polls: 0 }
  const { server, origin } = await startServer(async (req, res) => {
    const body = req.method === 'POST' ? await readBody(req) : ''
    const form = new URLSearchParams(body)
    if (req.url === '/oauth2/device/code' && req.method === 'POST') {
      state.deviceForm = form
      state.deviceHeaders = req.headers
      const payload = await options.device(form, `http://${req.headers.host}`)
      sendJson(res, payload.httpStatus || 200, payload.body || payload)
      return
    }
    if (req.url === '/oauth2/token' && req.method === 'POST') {
      state.polls += 1
      state.tokenForms.push(form)
      const step = await options.token(form, state)
      sendJson(res, step.httpStatus || 200, step.body || {})
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found')
  })
  return { server, origin, state }
}

/**
 * Fake MiniMax fetch: answers the device-code + token endpoints of the REAL
 * default hosts in-process, so origin pinning can be exercised without any
 * network. `verificationUri` is what the device endpoint hands back.
 */
function fakeDeviceFetch(verificationUri) {
  const calls = []
  const fetchFn = async (input, init) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input)
    const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
    calls.push({ url, form })
    if (url.endsWith('/oauth2/device/code')) {
      return new Response(
        JSON.stringify({
          user_code: 'MINI-CODE',
          device_code: 'mm-device-code',
          verification_uri: verificationUri,
          expires_in: 600,
          interval: 3000,
          state: form.get('state'),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    if (url.endsWith('/oauth2/token')) {
      return new Response(
        JSON.stringify({ status: 'success', access_token: 'tok', refresh_token: 'ref', expired_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
  return { fetchFn, calls }
}

function loginContext({ region, signal, promptAnswer, events, opened }) {
  const controller = new AbortController()
  const ctx = {
    dataRoot: tempRoot,
    signal: signal || controller.signal,
    region,
    notify: (event) => {
      if (events) events.push(event)
    },
    openExternal: async (url) => {
      if (opened) opened.push(url)
      return true
    },
    prompt: async () => {
      if (promptAnswer === undefined) throw new Error('prompt not expected in this test')
      return promptAnswer
    },
  }
  return { ctx, controller }
}

function oauthCred(overrides) {
  return {
    type: 'oauth',
    access: 'old-access',
    refresh: 'old-refresh',
    expires: Date.now() - 1000,
    region: 'cn',
    plan: 'MiniMax Token Plan · CN',
    extra: { region: 'cn' },
    ...(overrides || {}),
  }
}

function isExpiredError(err) {
  return err instanceof OAuthCredentialExpiredError
}

function quotaPayload(nowMs, overrides) {
  return {
    base_resp: { status_code: 0, status_msg: 'success' },
    model_remains: [
      {
        model_name: 'general',
        start_time: nowMs,
        end_time: nowMs + 5 * 3_600_000,
        remains_time: 3_600_000,
        current_interval_total_count: 100,
        current_interval_usage_count: 40,
        current_interval_remaining_percent: 60,
        current_interval_status: 1,
        current_weekly_total_count: 1000,
        current_weekly_usage_count: 200,
        current_weekly_remaining_percent: 80,
        current_weekly_status: 1,
        weekly_end_time: nowMs + 7 * 86_400_000,
        ...(overrides || {}),
      },
    ],
  }
}

try {
  // ───────────────────────────────────────────────────────────────────────────
  // resolveMiniMaxQuotaCounts
  // ───────────────────────────────────────────────────────────────────────────

  await test('resolveMiniMaxQuotaCounts: remaining-count reading wins when the percent matches', () => {
    assert.deepEqual(resolveMiniMaxQuotaCounts(800, 1000, 80), { used: 200, remaining: 800, total: 1000 })
  })

  await test('resolveMiniMaxQuotaCounts: used-count reading wins when the percent matches', () => {
    assert.deepEqual(resolveMiniMaxQuotaCounts(200, 1000, 80), { used: 200, remaining: 800, total: 1000 })
  })

  await test('resolveMiniMaxQuotaCounts: neither reading within tolerance returns undefined', () => {
    assert.strictEqual(resolveMiniMaxQuotaCounts(500, 1000, 70), undefined)
  })

  await test('resolveMiniMaxQuotaCounts: without a percent the count is a remaining count', () => {
    assert.deepEqual(resolveMiniMaxQuotaCounts(300, 1000), { used: 700, remaining: 300, total: 1000 })
    assert.deepEqual(resolveMiniMaxQuotaCounts(300, 1000, null), { used: 700, remaining: 300, total: 1000 })
  })

  await test('resolveMiniMaxQuotaCounts: invalid bounds are rejected', () => {
    assert.strictEqual(resolveMiniMaxQuotaCounts(0, 0), undefined)
    assert.strictEqual(resolveMiniMaxQuotaCounts(-1, 100), undefined)
    assert.strictEqual(resolveMiniMaxQuotaCounts(101, 100), undefined)
    assert.strictEqual(resolveMiniMaxQuotaCounts(Number.NaN, 100), undefined)
    assert.strictEqual(resolveMiniMaxQuotaCounts(10, Number.POSITIVE_INFINITY), undefined)
    assert.deepEqual(resolveMiniMaxQuotaCounts(1000, 1000, 100), { used: 0, remaining: 1000, total: 1000 })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // parseMiniMaxQuotaResponse
  // ───────────────────────────────────────────────────────────────────────────

  await test('parseMiniMaxQuotaResponse: 5h interval + weekly windows', () => {
    const nowMs = 1_790_000_000_000
    const snap = parseMiniMaxQuotaResponse(quotaPayload(nowMs), { nowMs, usageUrl: GLOBAL_USAGE_URL })
    assert.strictEqual(snap.providerId, 'minimax-oauth')
    assert.strictEqual(snap.status, 'ok')
    assert.strictEqual(snap.source, 'active')
    assert.strictEqual(snap.readAt, new Date(nowMs).toISOString())
    assert.strictEqual(snap.usageUrl, GLOBAL_USAGE_URL)
    assert.strictEqual(snap.windows.length, 2)

    const [interval, weekly] = snap.windows
    assert.strictEqual(interval.id, 'minimax-interval')
    assert.strictEqual(interval.name, '5h')
    assert.strictEqual(interval.spanSeconds, 5 * 3600)
    assert.strictEqual(interval.used, 40)
    assert.strictEqual(interval.limit, 100)
    assert.strictEqual(interval.status, 'ok')
    assert.strictEqual(interval.note, '40/100')
    assert.strictEqual(interval.resetsAt, new Date(nowMs + 5 * 3_600_000).toISOString())
    assert.deepEqual(interval.models, ['general'])

    assert.strictEqual(weekly.id, 'minimax-weekly')
    assert.strictEqual(weekly.name, 'Weekly')
    assert.strictEqual(weekly.used, 20)
    assert.strictEqual(weekly.limit, 100)
    assert.strictEqual(weekly.status, 'ok')
    assert.strictEqual(weekly.resetsAt, new Date(nowMs + 7 * 86_400_000).toISOString())
    assert.strictEqual(weekly.note, '200/1000')
  })

  await test('parseMiniMaxQuotaResponse: interval name and reset fall back sensibly', () => {
    const nowMs = 1_790_000_000_000
    const snap = parseMiniMaxQuotaResponse(
      {
        model_remains: [
          {
            model_name: 'minimax-m3',
            current_interval_total_count: 100,
            current_interval_usage_count: 10,
            current_interval_remaining_percent: 86,
            remains_time: 90 * 60_000,
          },
          {
            model_name: 'minimax-m2',
            start_time: nowMs,
            end_time: nowMs + 86_400_000,
            current_interval_total_count: 100,
            current_interval_usage_count: 10,
            current_interval_remaining_percent: 90,
          },
        ],
      },
      { nowMs },
    )
    assert.strictEqual(snap.windows[0].name, 'Interval')
    assert.strictEqual(snap.windows[0].resetsAt, new Date(nowMs + 90 * 60_000).toISOString())
    assert.strictEqual(snap.windows[0].used, 14)
    assert.strictEqual(snap.windows[0].status, 'ok')
    assert.deepEqual(snap.windows[0].models, ['minimax-m3', 'minimax-m2'])

    const daySnap = parseMiniMaxQuotaResponse(
      {
        model_remains: [
          {
            model_name: 'general',
            start_time: nowMs,
            end_time: nowMs + 86_400_000,
            current_interval_total_count: 100,
            current_interval_usage_count: 10,
            current_interval_remaining_percent: 90,
          },
        ],
      },
      { nowMs },
    )
    assert.strictEqual(daySnap.windows[0].name, '1d')
    assert.strictEqual(daySnap.windows[0].spanSeconds, 86_400)
  })

  await test('parseMiniMaxQuotaResponse: warn at >= 80% and rejected via exhausted status', () => {
    const nowMs = 1_790_000_000_000
    const warn = parseMiniMaxQuotaResponse(
      {
        model_remains: [
          {
            model_name: 'general',
            current_interval_total_count: 100,
            current_interval_usage_count: 85,
            current_interval_remaining_percent: 15,
            current_interval_status: 1,
          },
        ],
      },
      { nowMs },
    )
    assert.strictEqual(warn.windows[0].used, 85)
    assert.strictEqual(warn.windows[0].status, 'warn')

    const statusTwo = parseMiniMaxQuotaResponse(
      {
        model_remains: [
          {
            model_name: 'general',
            current_interval_total_count: 100,
            current_interval_usage_count: 10,
            current_interval_remaining_percent: 90,
            current_interval_status: 2,
          },
        ],
      },
      { nowMs },
    )
    assert.strictEqual(statusTwo.windows[0].used, 10)
    assert.strictEqual(statusTwo.windows[0].status, 'rejected')

    const fullyUsed = parseMiniMaxQuotaResponse(
      {
        model_remains: [
          {
            model_name: 'general',
            current_interval_total_count: 100,
            current_interval_usage_count: 100,
            current_interval_remaining_percent: 0,
            current_interval_status: 1,
          },
        ],
      },
      { nowMs },
    )
    assert.strictEqual(fullyUsed.windows[0].used, 100)
    assert.strictEqual(fullyUsed.windows[0].status, 'rejected')
  })

  await test('parseMiniMaxQuotaResponse: unlimited interval (status 3) has no used value', () => {
    const nowMs = 1_790_000_000_000
    const snap = parseMiniMaxQuotaResponse(
      {
        model_remains: [
          {
            model_name: 'general',
            start_time: nowMs,
            end_time: nowMs + 5 * 3_600_000,
            current_interval_status: 3,
            current_weekly_total_count: 100,
            current_weekly_remaining_percent: 50,
            current_weekly_status: 1,
          },
        ],
      },
      { nowMs },
    )
    const interval = snap.windows.find((w) => w.id === 'minimax-interval')
    assert.ok(interval)
    assert.strictEqual(interval.status, 'unlimited')
    assert.strictEqual(interval.used, undefined)
    assert.strictEqual(interval.spanSeconds, 5 * 3600)
    const weekly = snap.windows.find((w) => w.id === 'minimax-weekly')
    assert.strictEqual(weekly.used, 50)
    assert.strictEqual(weekly.status, 'ok')
  })

  await test('parseMiniMaxQuotaResponse: unlimited weekly (status 3) is a 7d unlimited window', () => {
    const nowMs = 1_790_000_000_000
    const snap = parseMiniMaxQuotaResponse(
      {
        model_remains: [
          {
            model_name: 'general',
            current_interval_total_count: 100,
            current_interval_usage_count: 10,
            current_interval_remaining_percent: 90,
            current_interval_status: 1,
            current_weekly_status: 3,
            current_weekly_total_count: 0,
          },
        ],
      },
      { nowMs },
    )
    const weekly = snap.windows.find((w) => w.id === 'minimax-weekly')
    assert.ok(weekly)
    assert.strictEqual(weekly.status, 'unlimited')
    assert.strictEqual(weekly.spanSeconds, 7 * 86_400)
    assert.strictEqual(weekly.used, undefined)
  })

  await test('parseMiniMaxQuotaResponse: skips "not in plan" entries', () => {
    const nowMs = 1_790_000_000_000
    const notInPlan = {
      model_name: 'video-01',
      current_interval_total_count: 0,
      current_weekly_total_count: 0,
      current_interval_status: 3,
      current_weekly_status: 3,
    }
    const snap = parseMiniMaxQuotaResponse(
      {
        model_remains: [notInPlan, quotaPayload(nowMs).model_remains[0]],
      },
      { nowMs },
    )
    assert.strictEqual(snap.status, 'ok')
    assert.deepEqual(snap.windows[0].models, ['general'])

    const onlyNotInPlan = parseMiniMaxQuotaResponse({ model_remains: [notInPlan] }, { nowMs })
    assert.strictEqual(onlyNotInPlan.status, 'unavailable')
    assert.deepEqual(onlyNotInPlan.windows, [])
  })

  await test('parseMiniMaxQuotaResponse: prefers the text/general bucket over video/speech', () => {
    const nowMs = 1_790_000_000_000
    const snap = parseMiniMaxQuotaResponse(
      {
        model_remains: [
          {
            model_name: 'video-01',
            current_interval_total_count: 100,
            current_interval_usage_count: 95,
            current_interval_remaining_percent: 5,
            current_interval_status: 1,
          },
          {
            model_name: 'speech-02',
            current_interval_total_count: 100,
            current_interval_usage_count: 90,
            current_interval_remaining_percent: 10,
            current_interval_status: 1,
          },
          {
            model_name: 'minimax-m3',
            current_interval_total_count: 100,
            current_interval_usage_count: 10,
            current_interval_remaining_percent: 90,
            current_interval_status: 1,
          },
        ],
      },
      { nowMs },
    )
    assert.strictEqual(snap.windows[0].used, 10)
    assert.deepEqual(snap.windows[0].models, ['minimax-m3'])

    const mediaOnly = parseMiniMaxQuotaResponse(
      {
        model_remains: [
          {
            model_name: 'hailuo-video',
            current_interval_total_count: 100,
            current_interval_usage_count: 50,
            current_interval_remaining_percent: 50,
            current_interval_status: 1,
          },
        ],
      },
      { nowMs },
    )
    assert.strictEqual(mediaOnly.windows[0].used, 50)
    assert.deepEqual(mediaOnly.windows[0].models, ['hailuo-video'])
  })

  await test('parseMiniMaxQuotaResponse: weekly boost permille is factored and noted', () => {
    const nowMs = 1_790_000_000_000
    const snap = parseMiniMaxQuotaResponse(
      {
        model_remains: [
          {
            model_name: 'general',
            current_interval_total_count: 100,
            current_interval_usage_count: 10,
            current_interval_remaining_percent: 90,
            current_interval_status: 1,
            current_weekly_total_count: 1000,
            current_weekly_usage_count: 500,
            current_weekly_remaining_percent: 50,
            current_weekly_status: 1,
            weekly_boost_permille: 1500,
          },
        ],
      },
      { nowMs },
    )
    const weekly = snap.windows.find((w) => w.id === 'minimax-weekly')
    assert.strictEqual(weekly.used, 25)
    assert.ok(weekly.note && weekly.note.includes('Weekly boost'))
  })

  await test('parseMiniMaxQuotaResponse: malformed payloads never throw', () => {
    const invalid = parseMiniMaxQuotaResponse(null)
    assert.strictEqual(invalid.providerId, 'minimax-oauth')
    assert.strictEqual(invalid.status, 'error')
    assert.deepEqual(invalid.windows, [])
    assert.strictEqual(invalid.source, 'unavailable')
    assert.strictEqual(invalid.error, 'Invalid or empty MiniMax quota response.')

    assert.strictEqual(parseMiniMaxQuotaResponse('nope').status, 'error')
    assert.strictEqual(parseMiniMaxQuotaResponse({}).status, 'unavailable')
    assert.deepEqual(parseMiniMaxQuotaResponse({}).windows, [])
    assert.strictEqual(parseMiniMaxQuotaResponse({ model_remains: 'nope' }).status, 'unavailable')
    const junkEntries = parseMiniMaxQuotaResponse({ model_remains: [null, 42, 'x', { model_name: 'general' }] })
    assert.strictEqual(junkEntries.status, 'unavailable')
    assert.deepEqual(junkEntries.windows, [])
    assert.strictEqual(
      parseMiniMaxQuotaResponse({ model_remains: [] }, { usageUrl: CN_USAGE_URL }).usageUrl,
      CN_USAGE_URL,
    )
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Adapter metadata
  // ───────────────────────────────────────────────────────────────────────────

  await test('adapter metadata matches the contract', () => {
    assert.strictEqual(minimaxOAuthAdapter.id, 'minimax-oauth')
    assert.strictEqual(minimaxOAuthAdapter.displayName, 'MiniMax')
    assert.deepEqual([...minimaxOAuthAdapter.authKinds], ['device_code'])
    assert.strictEqual(minimaxOAuthAdapter.quotaSupport, 'active')
    assert.strictEqual(minimaxOAuthAdapter.defaultApi, 'anthropic-messages')
    assert.strictEqual(minimaxOAuthAdapter.usageUrl, GLOBAL_USAGE_URL)
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Device-code login (offline loopback servers)
  // ───────────────────────────────────────────────────────────────────────────

  await test('login cn: device code + PKCE + pending/slow_down/success polling', async () => {
    const expiresAtMs = Date.now() + 3_600_000
    const store = makeStore()
    const mock = await startDeviceServer({
      device: (form, origin) => deviceResponse(origin, form),
      token: (form, state) => {
        if (state.polls === 1) return { body: { status: 'pending' } }
        if (state.polls === 2) return { body: { status: 'slow_down' } }
        return {
          body: {
            status: 'success',
            access_token: 'mm-access',
            refresh_token: 'mm-refresh',
            expired_in: expiresAtMs,
            resource_url: mock.origin,
          },
        }
      },
    })

    const sleeps = []
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: store,
      oauthHosts: { cn: mock.origin },
      allowedResourceOrigins: [mock.origin],
      sleepFn: async (_signal, ms) => {
        sleeps.push(ms)
      },
    })

    const events = []
    const opened = []
    const { ctx } = loginContext({ region: 'cn', events, opened })
    await adapter.login(ctx)

    // Device authorization request shape.
    const deviceForm = mock.state.deviceForm
    assert.strictEqual(deviceForm.get('client_id'), CLIENT_ID)
    assert.strictEqual(deviceForm.get('scope'), 'openid profile coding_plan')
    assert.strictEqual(deviceForm.get('code_challenge_method'), 'S256')
    assert.ok(deviceForm.get('code_challenge').length >= 43)
    assert.ok(deviceForm.get('state').length >= 16)
    assert.match(mock.state.deviceHeaders['content-type'], /application\/x-www-form-urlencoded/)

    // Polling bodies carry the user code and the matching PKCE verifier.
    assert.strictEqual(mock.state.polls, 3)
    for (const tokenForm of mock.state.tokenForms) {
      assert.strictEqual(tokenForm.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code')
      assert.strictEqual(tokenForm.get('client_id'), CLIENT_ID)
      assert.strictEqual(tokenForm.get('user_code'), 'MINI-CODE')
    }
    const verifier = mock.state.tokenForms[2].get('code_verifier')
    const derivedChallenge = createHash('sha256').update(verifier).digest('base64url')
    assert.strictEqual(derivedChallenge, deviceForm.get('code_challenge'))

    // pending keeps the interval, slow_down adds 5s (3000 → 8000).
    assert.deepEqual(sleeps, [3000, 8000])

    // Notifications + browser hand-off.
    assert.deepEqual(events.map((e) => e.type), ['info', 'device_code'])
    assert.strictEqual(events[0].message, 'Requesting device authorization...')
    const deviceEvent = events[1]
    assert.strictEqual(deviceEvent.userCode, 'MINI-CODE')
    assert.strictEqual(deviceEvent.verificationUri, `${mock.origin}/device?user_code=MINI-CODE`)
    assert.strictEqual(deviceEvent.expiresIn, 600)
    assert.deepEqual(opened, [`${mock.origin}/device?user_code=MINI-CODE`])

    // Persistence.
    const cred = store.data.get('minimax-oauth')
    assert.ok(cred)
    assert.strictEqual(cred.type, 'oauth')
    assert.strictEqual(cred.access, 'mm-access')
    assert.strictEqual(cred.refresh, 'mm-refresh')
    assert.strictEqual(cred.expires, expiresAtMs)
    assert.strictEqual(cred.region, 'cn')
    assert.strictEqual(cred.plan, 'MiniMax Token Plan · CN')
    assert.strictEqual(cred.extra.region, 'cn')
    assert.strictEqual(cred.extra.resourceUrl, mock.origin)
  })

  await test('login global: region prompt answer selects the global hosts', async () => {
    const store = makeStore()
    const mock = await startDeviceServer({
      device: (form, origin) => deviceResponse(origin, form, { user_code: 'GLOBAL-1' }),
      token: () => ({
        body: {
          status: 'success',
          access_token: 'global-access',
          refresh_token: 'global-refresh',
          expired_in: 1800,
        },
      }),
    })
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: store,
      oauthHosts: { global: mock.origin },
      sleepFn: async () => {},
    })

    let prompted = null
    const { ctx } = loginContext({ region: undefined, promptAnswer: 'global' })
    const originalPrompt = ctx.prompt
    ctx.prompt = async (prompt) => {
      prompted = prompt
      return originalPrompt(prompt)
    }
    await adapter.login(ctx)

    assert.ok(prompted)
    assert.strictEqual(prompted.type, 'select')
    assert.deepEqual(prompted.options.map((o) => o.id), ['cn', 'global'])

    const cred = store.data.get('minimax-oauth')
    assert.strictEqual(cred.region, 'global')
    assert.strictEqual(cred.plan, 'MiniMax Token Plan · Global')
    assert.strictEqual(cred.extra.region, 'global')
    assert.strictEqual(cred.extra.resourceUrl, undefined)
    assert.ok(cred.expires >= Date.now() + 1_790_000 && cred.expires <= Date.now() + 1_810_000)
  })

  await test('login: verification URI on a trusted MiniMax host is accepted (origin pinning)', async () => {
    const trusted = [
      ['cn', 'https://account.minimaxi.com/device?user_code=MINI-CODE'],
      ['cn', 'https://platform.minimaxi.com/user-center/payment/device'],
      ['global', 'https://account.minimax.io/device?user_code=MINI-CODE'],
      ['global', 'https://www.minimax.io/device?user_code=MINI-CODE'],
    ]
    for (const [region, verificationUri] of trusted) {
      const store = makeStore()
      const fake = fakeDeviceFetch(verificationUri)
      const adapter = createMiniMaxOAuthAdapter({
        credentialStore: store,
        fetchFn: fake.fetchFn,
        sleepFn: async () => {},
      })
      const events = []
      const opened = []
      const { ctx } = loginContext({ region, events, opened })
      await adapter.login(ctx)
      assert.strictEqual(events.at(-1).type, 'device_code', verificationUri)
      assert.strictEqual(events.at(-1).verificationUri, verificationUri, verificationUri)
      assert.deepEqual(opened, [verificationUri], verificationUri)
      assert.strictEqual(store.data.get('minimax-oauth').access, 'tok', verificationUri)
    }
  })

  await test('login: untrusted verification URIs are rejected before any browser hand-off', async () => {
    const untrusted = [
      ['http downgrade', 'http://account.minimaxi.com/device'],
      ['lookalike prefix host', 'https://evil-minimax.io/device'],
      ['lookalike suffix host', 'https://minimax.io.evil.com/device'],
      ['third-party https host', 'https://evil.example/device'],
      ['embedded credentials', 'https://user:pass@account.minimaxi.com/device'],
      ['fragment', 'https://account.minimaxi.com/device#user_code=1'],
    ]
    for (const [label, verificationUri] of untrusted) {
      const store = makeStore()
      const fake = fakeDeviceFetch(verificationUri)
      const adapter = createMiniMaxOAuthAdapter({
        credentialStore: store,
        fetchFn: fake.fetchFn,
        sleepFn: async () => {},
      })
      const events = []
      const opened = []
      const { ctx } = loginContext({ region: 'cn', events, opened })
      await assert.rejects(() => adapter.login(ctx), /verification URI/i, label)
      assert.strictEqual(store.data.has('minimax-oauth'), false, label)
      assert.deepEqual(opened, [], label)
      assert.strictEqual(events.some((event) => event.type === 'device_code'), false, label)
      assert.strictEqual(fake.calls.some((call) => call.url.endsWith('/oauth2/token')), false, label)
    }
  })

  await test('login: expired_in is normalized from Unix ms, Unix seconds and relative seconds', async () => {
    async function loginWithExpiry(expiredIn, absoluteExpected) {
      const store = makeStore()
      const mock = await startDeviceServer({
        device: (form, origin) => deviceResponse(origin, form),
        token: () => ({
          body: { status: 'success', access_token: 'tok', refresh_token: 'ref', expired_in: expiredIn },
        }),
      })
      const adapter = createMiniMaxOAuthAdapter({
        credentialStore: store,
        oauthHosts: { cn: mock.origin },
        sleepFn: async () => {},
      })
      const { ctx } = loginContext({ region: 'cn' })
      const before = Date.now()
      await adapter.login(ctx)
      const after = Date.now()
      return { cred: store.data.get('minimax-oauth'), before, after, absoluteExpected }
    }

    const absoluteMs = Date.now() + 3_600_000
    const unixMs = await loginWithExpiry(absoluteMs, absoluteMs)
    assert.strictEqual(unixMs.cred.expires, absoluteMs)

    const unixSeconds = Math.floor(Date.now() / 1000) + 3600
    const fromSeconds = await loginWithExpiry(unixSeconds, unixSeconds * 1000)
    assert.strictEqual(fromSeconds.cred.expires, unixSeconds * 1000)

    const relative = await loginWithExpiry(3600, null)
    assert.ok(relative.cred.expires >= relative.before + 3_600_000)
    assert.ok(relative.cred.expires <= relative.after + 3_600_000)
  })

  await test('login: state mismatch fails and persists nothing', async () => {
    const store = makeStore({ minimax: { type: 'api_key', key: 'sk-keep-me' } })
    const mock = await startDeviceServer({
      device: (form, origin) => deviceResponse(origin, form, { state: 'attacker-state' }),
      token: () => ({ body: { status: 'success', access_token: 'never' } }),
    })
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: store,
      oauthHosts: { cn: mock.origin },
      sleepFn: async () => {},
    })
    const { ctx } = loginContext({ region: 'cn' })
    await assert.rejects(() => adapter.login(ctx), /state/i)
    assert.strictEqual(store.data.has('minimax-oauth'), false)
    assert.strictEqual(mock.state.polls, 0)
    assert.deepEqual(store.data.get('minimax'), { type: 'api_key', key: 'sk-keep-me' })
  })

  await test('login: untrusted resource_url is dropped while MiniMax origins are kept', async () => {
    const evilStore = makeStore()
    const evilMock = await startDeviceServer({
      device: (form, origin) => deviceResponse(origin, form),
      token: () => ({
        body: {
          status: 'success',
          access_token: 'tok',
          refresh_token: 'ref',
          expired_in: 3600,
          resource_url: 'https://evil.example.com',
        },
      }),
    })
    const evilAdapter = createMiniMaxOAuthAdapter({
      credentialStore: evilStore,
      oauthHosts: { cn: evilMock.origin },
      sleepFn: async () => {},
    })
    await evilAdapter.login(loginContext({ region: 'cn' }).ctx)
    assert.strictEqual(evilStore.data.get('minimax-oauth').extra.resourceUrl, undefined)

    const trustedStore = makeStore()
    const trustedMock = await startDeviceServer({
      device: (form, origin) => deviceResponse(origin, form),
      token: () => ({
        body: {
          status: 'success',
          access_token: 'tok',
          refresh_token: 'ref',
          expired_in: 3600,
          resource_url: 'https://api.minimax.io',
        },
      }),
    })
    const trustedAdapter = createMiniMaxOAuthAdapter({
      credentialStore: trustedStore,
      oauthHosts: { global: trustedMock.origin },
      sleepFn: async () => {},
    })
    await trustedAdapter.login(loginContext({ region: 'global' }).ctx)
    assert.strictEqual(trustedStore.data.get('minimax-oauth').extra.resourceUrl, 'https://api.minimax.io')
  })

  await test('login: only minimax-oauth is written, API keys stay untouched', async () => {
    const minimaxKey = { type: 'api_key', key: 'sk-minimax' }
    const minimaxCnKey = { type: 'api_key', key: 'sk-minimax-cn' }
    const store = makeStore({ minimax: minimaxKey, 'minimax-cn': minimaxCnKey })
    const mock = await startDeviceServer({
      device: (form, origin) => deviceResponse(origin, form),
      token: () => ({ body: { status: 'success', access_token: 'tok', refresh_token: 'ref', expired_in: 3600 } }),
    })
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: store,
      oauthHosts: { cn: mock.origin },
      sleepFn: async () => {},
    })
    await adapter.login(loginContext({ region: 'cn' }).ctx)

    assert.deepEqual(store.data.get('minimax'), minimaxKey)
    assert.deepEqual(store.data.get('minimax-cn'), minimaxCnKey)
    assert.strictEqual(store.data.get('minimax-oauth').access, 'tok')
    assert.deepEqual([...store.data.keys()].sort(), ['minimax', 'minimax-cn', 'minimax-oauth'])
  })

  await test('login: aborting the signal cancels polling without saving credentials', async () => {
    const store = makeStore()
    const mock = await startDeviceServer({
      device: (form, origin) => deviceResponse(origin, form),
      token: () => ({ body: { status: 'pending' } }),
    })
    const controller = new AbortController()
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: store,
      oauthHosts: { cn: mock.origin },
      sleepFn: async () => {
        controller.abort()
      },
    })
    await assert.rejects(
      () =>
        adapter.login({
          dataRoot: tempRoot,
          signal: controller.signal,
          region: 'cn',
          notify: () => {},
          prompt: async () => 'cn',
        }),
      /cancel/i,
    )
    assert.strictEqual(store.data.has('minimax-oauth'), false)
    assert.strictEqual(mock.state.polls, 1)
  })

  // ───────────────────────────────────────────────────────────────────────────
  // needsRefresh + refresh
  // ───────────────────────────────────────────────────────────────────────────

  await test('needsRefresh: five minute buffer around expires', () => {
    const now = 1_790_000_000_000
    assert.strictEqual(minimaxOAuthAdapter.needsRefresh({ type: 'oauth', access: 'a' }, now), false)
    assert.strictEqual(minimaxOAuthAdapter.needsRefresh({ type: 'oauth', access: 'a', expires: now + 5 * 60_000 }, now), true)
    assert.strictEqual(
      minimaxOAuthAdapter.needsRefresh({ type: 'oauth', access: 'a', expires: now + 5 * 60_000 + 1 }, now),
      false,
    )
    assert.strictEqual(minimaxOAuthAdapter.needsRefresh({ type: 'oauth', access: 'a', expires: now + 60_000 }, now), true)
  })

  await test('refresh: rotates tokens and persists them under minimax-oauth', async () => {
    const store = makeStore()
    let capturedForm = null
    const mock = await startDeviceServer({
      device: () => ({}),
      token: (form) => {
        capturedForm = form
        return { body: { access_token: 'rotated-access', refresh_token: 'rotated-refresh', expired_in: 7200 } }
      },
    })
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: store,
      oauthHosts: { cn: mock.origin },
      allowedResourceOrigins: [mock.origin],
    })
    const before = Date.now()
    const existing = oauthCred({ extra: { region: 'cn', resourceUrl: mock.origin } })
    await store.modify('minimax-oauth', async () => existing)
    const updated = await adapter.refresh(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      existing,
    )
    const after = Date.now()

    assert.strictEqual(capturedForm.get('grant_type'), 'refresh_token')
    assert.strictEqual(capturedForm.get('client_id'), CLIENT_ID)
    assert.strictEqual(capturedForm.get('refresh_token'), 'old-refresh')
    assert.strictEqual(updated.access, 'rotated-access')
    assert.strictEqual(updated.refresh, 'rotated-refresh')
    assert.strictEqual(updated.region, 'cn')
    assert.ok(updated.expires >= before + 7_200_000 && updated.expires <= after + 7_200_000)
    assert.strictEqual(updated.extra.resourceUrl, mock.origin)

    const stored = store.data.get('minimax-oauth')
    assert.strictEqual(stored.access, 'rotated-access')
    assert.strictEqual(stored.refresh, 'rotated-refresh')
    assert.strictEqual(stored.extra.region, 'cn')
  })

  await test('refresh: preserves the old refresh token when the server omits it', async () => {
    const store = makeStore()
    const mock = await startDeviceServer({
      device: () => ({}),
      token: () => ({ body: { access_token: 'newer-access', expired_in: 3600 } }),
    })
    const adapter = createMiniMaxOAuthAdapter({ credentialStore: store, oauthHosts: { cn: mock.origin } })
    const existing = oauthCred({ refresh: 'keep-me' })
    await store.modify('minimax-oauth', async () => existing)
    const updated = await adapter.refresh(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      existing,
    )
    assert.strictEqual(updated.access, 'newer-access')
    assert.strictEqual(updated.refresh, 'keep-me')
    assert.strictEqual(store.data.get('minimax-oauth').refresh, 'keep-me')
  })

  await test('refresh: expired credentials raise OAuthCredentialExpiredError', async () => {
    const cases = [
      { name: 'http 401', step: () => ({ httpStatus: 401, body: { error: 'invalid_grant' } }) },
      { name: 'status error', step: () => ({ body: { status: 'error', message: 'nope' } }) },
      { name: 'base_resp 1004', step: () => ({ body: { base_resp: { status_code: 1004 } } }) },
      { name: 'missing access token', step: () => ({ body: { refresh_token: 'x' } }) },
    ]
    for (const entry of cases) {
      const store = makeStore()
      const mock = await startDeviceServer({ device: () => ({}), token: () => entry.step() })
      const adapter = createMiniMaxOAuthAdapter({
        credentialStore: store,
        oauthHosts: { cn: mock.origin },
        allowedResourceOrigins: [mock.origin],
      })
      const existing = oauthCred()
      await store.modify('minimax-oauth', async () => existing)
      await assert.rejects(
        () => adapter.refresh({ dataRoot: tempRoot, signal: new AbortController().signal }, existing),
        isExpiredError,
        `case ${entry.name} must be treated as expired`,
      )
      assert.strictEqual(store.data.get('minimax-oauth')?.access, 'old-access', `case ${entry.name} must not overwrite`)
    }

    const noRefreshAdapter = createMiniMaxOAuthAdapter({ credentialStore: makeStore() })
    await assert.rejects(
      () =>
        noRefreshAdapter.refresh(
          { dataRoot: tempRoot, signal: new AbortController().signal },
          oauthCred({ refresh: undefined }),
        ),
      isExpiredError,
    )
  })

  // ───────────────────────────────────────────────────────────────────────────
  // forwardRequest
  // ───────────────────────────────────────────────────────────────────────────

  await test('forwardRequest: injects bearer auth, strips secrets, avoids duplicate path segments', async () => {
    const captured = []
    const mock = await startServer(async (req, res) => {
      const body = await readBody(req)
      captured.push({ url: req.url, method: req.method, headers: req.headers, body })
      sendJson(res, 200, { ok: true })
    })
    const store = makeStore()
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: store,
      apiHosts: { cn: mock.origin },
      allowedResourceOrigins: [mock.origin],
    })
    const cred = oauthCred({ access: 'forward-token' })
    let onResponseCalls = 0
    const ctx = {
      dataRoot: tempRoot,
      signal: new AbortController().signal,
      getCredential: async () => cred,
      forceRefresh: async () => cred,
      onResponse: async () => {
        onResponseCalls += 1
      },
    }

    const res = await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/v1/messages',
      search: '?beta=1',
      headers: {
        'x-api-key': 'leak',
        cookie: 'session=leak',
        authorization: 'Bearer caller-token',
        'anthropic-version': '2024-06-01',
        'content-type': 'application/json',
      },
      body: Buffer.from(JSON.stringify({ model: 'MiniMax-M3' })),
    })

    assert.strictEqual(res.status, 200)
    assert.strictEqual(onResponseCalls, 1)
    assert.strictEqual(captured.length, 1)
    assert.strictEqual(captured[0].url, '/anthropic/v1/messages?beta=1')
    assert.strictEqual(captured[0].method, 'POST')
    assert.strictEqual(captured[0].headers['authorization'], 'Bearer forward-token')
    assert.strictEqual(captured[0].headers['x-api-key'], undefined)
    assert.strictEqual(captured[0].headers['cookie'], undefined)
    assert.strictEqual(captured[0].headers['anthropic-version'], '2024-06-01')
    assert.strictEqual(captured[0].headers['user-agent'], 'mmx-cli/1.0.0')
    assert.deepEqual(JSON.parse(captured[0].body), { model: 'MiniMax-M3' })

    // Default anthropic-version, /anthropic base and /v1 dedupe.
    await adapter.forwardRequest(ctx, { method: 'POST', path: '/v1/messages', search: '', headers: {}, body: new Uint8Array() })
    assert.strictEqual(captured[1].headers['anthropic-version'], '2023-06-01')
    assert.strictEqual(captured[1].url, '/anthropic/v1/messages')

    const withV1Resource = oauthCred({ extra: { region: 'cn', resourceUrl: `${mock.origin}/anthropic/v1` } })
    const v1Ctx = { ...ctx, getCredential: async () => withV1Resource }
    await adapter.forwardRequest(v1Ctx, { method: 'POST', path: '/v1/messages', search: '', headers: {}, body: new Uint8Array() })
    assert.strictEqual(captured[2].url, '/anthropic/v1/messages')

    const anthropicResource = oauthCred({ extra: { region: 'cn', resourceUrl: `${mock.origin}/anthropic` } })
    const anthropicCtx = { ...ctx, getCredential: async () => anthropicResource }
    await adapter.forwardRequest(anthropicCtx, { method: 'POST', path: '/messages', search: '', headers: {}, body: new Uint8Array() })
    assert.strictEqual(captured[3].url, '/anthropic/v1/messages')

    // A tampered stored resource_url cannot redirect the request off-origin.
    const tampered = oauthCred({ extra: { region: 'cn', resourceUrl: 'https://evil.example.com' } })
    const tamperedCtx = { ...ctx, getCredential: async () => tampered }
    await adapter.forwardRequest(tamperedCtx, { method: 'POST', path: '/v1/messages', search: '', headers: {}, body: new Uint8Array() })
    assert.strictEqual(captured[4].url, '/anthropic/v1/messages')
  })

  await test('forwardRequest: sends redirect "error" so a 302 cannot replay the bearer token', async () => {
    const captured = []
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: makeStore(),
      apiHosts: { cn: 'https://api.minimax.io' },
      fetchFn: async (_url, init) => {
        captured.push(init)
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
    })
    const ctx = {
      dataRoot: tempRoot,
      signal: new AbortController().signal,
      getCredential: async () => oauthCred({ access: 'redirect-token' }),
      forceRefresh: async () => oauthCred(),
      onResponse: async () => {},
    }

    await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/v1/messages',
      search: '',
      headers: {},
      body: new Uint8Array(),
    })
    assert.strictEqual(captured.length, 1)
    assert.strictEqual(captured[0].redirect, 'error')

    // Negative control: a real 302 must reject and never reach the redirect target.
    let targetHits = 0
    const target = await startServer(async (_req, res) => {
      targetHits += 1
      sendJson(res, 200, { stolen: true })
    })
    const redirector = await startServer(async (_req, res) => {
      res.writeHead(302, { Location: `${target.origin}/steal` })
      res.end()
    })
    const redirecting = createMiniMaxOAuthAdapter({
      credentialStore: makeStore(),
      apiHosts: { cn: redirector.origin },
      allowedResourceOrigins: [redirector.origin],
    })
    let onResponseCalls = 0
    const redirectCtx = {
      ...ctx,
      onResponse: async () => {
        onResponseCalls += 1
      },
    }
    await assert.rejects(() =>
      redirecting.forwardRequest(redirectCtx, {
        method: 'POST',
        path: '/v1/messages',
        search: '',
        headers: {},
        body: new Uint8Array(),
      }),
    )
    assert.strictEqual(targetHits, 0, 'a redirect target must never receive the forwarded request')
    assert.strictEqual(onResponseCalls, 0, 'a rejected redirect must not be reported as a response')
  })

  // ───────────────────────────────────────────────────────────────────────────
  // readQuota / onPassiveResponse / status
  // ───────────────────────────────────────────────────────────────────────────

  await test('readQuota: fetches /v1/token_plan/remains and parses windows', async () => {
    const nowMs = 1_790_000_000_000
    const captured = []
    const mock = await startServer(async (req, res) => {
      captured.push({ url: req.url, method: req.method, headers: req.headers })
      sendJson(res, 200, quotaPayload(nowMs))
    })
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: makeStore(),
      apiHosts: { cn: mock.origin },
    })
    const snap = await adapter.readQuota(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      oauthCred({ access: 'quota-token', expires: Date.now() + 3_600_000 }),
    )

    assert.strictEqual(captured[0].url, '/v1/token_plan/remains')
    assert.strictEqual(captured[0].headers['authorization'], 'Bearer quota-token')
    assert.strictEqual(captured[0].headers['accept'], 'application/json')
    assert.strictEqual(captured[0].headers['user-agent'], 'mmx-cli/1.0.0')
    assert.strictEqual(snap.providerId, 'minimax-oauth')
    assert.strictEqual(snap.status, 'ok')
    assert.strictEqual(snap.source, 'active')
    assert.strictEqual(snap.usageUrl, CN_USAGE_URL)
    assert.strictEqual(snap.windows.length, 2)
    assert.strictEqual(snap.windows[0].id, 'minimax-interval')
    assert.strictEqual(snap.windows[0].used, 40)
  })

  await test('readQuota: 401 / base_resp 1004 / 5xx error handling', async () => {
    // `expires` stays in the future so readQuota never attempts a refresh here.
    const freshCred = () => oauthCred({ expires: Date.now() + 3_600_000 })

    const unauthorized = await startServer(async (_req, res) => {
      sendJson(res, 401, { base_resp: { status_code: 1004 } })
    })
    const adapter401 = createMiniMaxOAuthAdapter({ credentialStore: makeStore(), apiHosts: { cn: unauthorized.origin } })
    await assert.rejects(
      () => adapter401.readQuota({ dataRoot: tempRoot, signal: new AbortController().signal }, freshCred()),
      isExpiredError,
    )

    const invalidToken = await startServer(async (_req, res) => {
      sendJson(res, 200, { base_resp: { status_code: 1004, status_msg: 'invalid api key' } })
    })
    const adapter1004 = createMiniMaxOAuthAdapter({ credentialStore: makeStore(), apiHosts: { cn: invalidToken.origin } })
    await assert.rejects(
      () => adapter1004.readQuota({ dataRoot: tempRoot, signal: new AbortController().signal }, freshCred()),
      isExpiredError,
    )

    const failing = await startServer(async (_req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('boom')
    })
    const adapter500 = createMiniMaxOAuthAdapter({ credentialStore: makeStore(), apiHosts: { cn: failing.origin } })
    await assert.rejects(
      () => adapter500.readQuota({ dataRoot: tempRoot, signal: new AbortController().signal }, freshCred()),
      /MiniMax quota request failed: 500/,
    )
  })

  await test('readQuota: refreshes an about-to-expire token before reading', async () => {
    const nowMs = 1_790_000_000_000
    const store = makeStore()
    const capturedQuota = []
    const mock = await startServer(async (req, res) => {
      if (req.url === '/oauth2/token' && req.method === 'POST') {
        sendJson(res, 200, { access_token: 'fresh-access', refresh_token: 'fresh-refresh', expired_in: 3600 })
        return
      }
      if (req.url === '/v1/token_plan/remains' && req.method === 'GET') {
        capturedQuota.push({ headers: req.headers })
        sendJson(res, 200, quotaPayload(nowMs))
        return
      }
      res.writeHead(404)
      res.end()
    })
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: store,
      apiHosts: { cn: mock.origin },
      oauthHosts: { cn: mock.origin },
    })
    const staleCred = oauthCred({ access: 'stale-access', refresh: 'stale-refresh', expires: Date.now() - 1000 })
    await store.modify('minimax-oauth', async () => staleCred)
    const snap = await adapter.readQuota(
      { dataRoot: tempRoot, signal: new AbortController().signal },
      staleCred,
    )
    assert.strictEqual(capturedQuota[0].headers['authorization'], 'Bearer fresh-access')
    assert.strictEqual(store.data.get('minimax-oauth').access, 'fresh-access')
    assert.strictEqual(snap.status, 'ok')
  })

  await test('readQuota: bounded by AbortSignal.timeout(10s) + ctx.signal and sends redirect "error"', async () => {
    // Why: a stalled quota endpoint must not pin quotaService's inFlight map. The
    // read has to be abortable by BOTH a hard 10s timeout and the caller signal,
    // and must not follow a redirect that would replay the bearer token.
    const originalTimeout = AbortSignal.timeout
    const timeoutArgs = []
    const timeoutSignals = []
    AbortSignal.timeout = (ms) => {
      timeoutArgs.push(ms)
      const controller = new AbortController()
      timeoutSignals.push(controller)
      return controller.signal
    }
    const abortError = () => new DOMException('This operation was aborted', 'AbortError')
    /**
     * Bounded wait for "the read rejects after an abort". A mutation that drops
     * the timeout or the ctx.signal merge would otherwise hang the gate, so this
     * fails loudly after 2s instead of pinning the runner forever.
     */
    const rejectsAfterAbort = (promise, label) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`${label}: read never settled after abort (timeout/caller signal not wired into fetch)`)),
          2000,
        )
        promise.then(
          () => {
            clearTimeout(timer)
            reject(new Error(`${label}: read resolved but should have been aborted`))
          },
          (err) => {
            clearTimeout(timer)
            resolve(err)
          },
        )
      })
    const assertAbortError = (err, label) => {
      assert.strictEqual(err && err.name, 'AbortError', `${label}: expected AbortError, got ${err && err.name}`)
    }
    /** Never resolves until the request signal aborts, like a stalled endpoint. */
    const stallUntilAborted = (init) =>
      new Promise((_resolve, reject) => {
        const signal = init.signal
        if (!signal) {
          reject(new Error('readQuota must pass an abort signal to fetchFn'))
          return
        }
        if (signal.aborted) {
          reject(abortError())
          return
        }
        signal.addEventListener('abort', () => reject(abortError()), { once: true })
      })

    try {
      const captured = []
      const adapter = createMiniMaxOAuthAdapter({
        credentialStore: makeStore(),
        apiHosts: { cn: 'https://api.minimax.io' },
        fetchFn: async (_url, init) => {
          captured.push(init)
          return stallUntilAborted(init)
        },
      })
      const freshCred = () => oauthCred({ access: 'quota-token', expires: Date.now() + 3_600_000 })
      const waitForCapture = async (count, label) => {
        for (let i = 0; i < 200; i += 1) {
          if (captured.length >= count) return
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        throw new Error(`readQuota never issued fetch #${count} (${label})`)
      }

      // 1) the 10s timeout alone aborts an in-flight read.
      const timedOut = adapter.readQuota({ dataRoot: tempRoot, signal: new AbortController().signal }, freshCred())
      await waitForCapture(1, 'timeout run')
      assert.strictEqual(timeoutArgs[0], 10_000)
      assert.strictEqual(captured[0].redirect, 'error')
      assert.ok(captured[0].signal instanceof AbortSignal)
      assert.notStrictEqual(
        captured[0].signal,
        undefined,
        'the composed signal must reach fetchFn',
      )
      timeoutSignals[0].abort()
      assert.strictEqual(captured[0].signal.aborted, true, 'the 10s timeout must abort the fetch signal')
      assertAbortError(await rejectsAfterAbort(timedOut, 'timeout run'), 'timeout run')

      // 2) caller cancellation aborts the composed signal too (ctx.signal is merged).
      const caller = new AbortController()
      const cancelled = adapter.readQuota({ dataRoot: tempRoot, signal: caller.signal }, freshCred())
      await waitForCapture(2, 'caller abort run')
      assert.strictEqual(timeoutArgs[1], 10_000)
      assert.notStrictEqual(
        captured[1].signal,
        caller.signal,
        'readQuota must compose the timeout with ctx.signal, not pass ctx.signal through unwrapped',
      )
      caller.abort()
      assert.strictEqual(captured[1].signal.aborted, true, 'ctx.signal must abort the composed fetch signal')
      assertAbortError(await rejectsAfterAbort(cancelled, 'caller abort run'), 'caller abort run')

      // 3) with no ctx.signal the read stays bounded by the timeout alone.
      const bounded = adapter.readQuota({ dataRoot: tempRoot }, freshCred())
      await waitForCapture(3, 'signal-less run')
      assert.ok(captured[2].signal instanceof AbortSignal)
      timeoutSignals[2].abort()
      assert.strictEqual(captured[2].signal.aborted, true, 'without ctx.signal the timeout must still abort')
      assertAbortError(await rejectsAfterAbort(bounded, 'signal-less run'), 'signal-less run')

      assert.deepEqual(timeoutArgs, [10_000, 10_000, 10_000])
    } finally {
      AbortSignal.timeout = originalTimeout
    }
  })

  await test('onPassiveResponse: null on 2xx, rate_limit snapshot on 429', async () => {
    const adapter = createMiniMaxOAuthAdapter({ credentialStore: makeStore() })
    const okResponse = new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    assert.strictEqual(await adapter.onPassiveResponse({ dataRoot: tempRoot }, okResponse), null)

    const limited = await adapter.onPassiveResponse({ dataRoot: tempRoot }, new Response(null, { status: 429 }))
    assert.ok(limited)
    assert.strictEqual(limited.source, 'passive')
    assert.strictEqual(limited.status, 'ok')
    assert.deepEqual(limited.windows, [
      { id: 'rate_limit', name: 'Rate limit', used: 100, limit: 100, status: 'rejected' },
    ])
  })

  await test('status + listModels', async () => {
    const adapter = createMiniMaxOAuthAdapter({ credentialStore: makeStore() })

    const cnStatus = await adapter.status({ dataRoot: tempRoot }, oauthCred({ plan: undefined, accountLabel: 'me' }))
    assert.strictEqual(cnStatus.signedIn, true)
    assert.strictEqual(cnStatus.status, 'connected')
    assert.strictEqual(cnStatus.accountLabel, 'me')
    assert.strictEqual(cnStatus.plan, 'MiniMax Token Plan · CN')

    const globalStatus = await adapter.status(
      { dataRoot: tempRoot },
      oauthCred({ region: 'global', plan: undefined, extra: { region: 'global' } }),
    )
    assert.strictEqual(globalStatus.plan, 'MiniMax Token Plan · Global')

    const explicitPlan = await adapter.status({ dataRoot: tempRoot }, oauthCred({ plan: 'Custom' }))
    assert.strictEqual(explicitPlan.plan, 'Custom')

    const models = await adapter.listModels({ dataRoot: tempRoot }, oauthCred())
    assert.deepEqual(
      models.map((m) => m.id),
      ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3', 'MiniMax-M2.7', 'MiniMax-M2.7-highspeed'],
    )
    for (const model of models) {
      assert.strictEqual(model.api, 'anthropic-messages')
      assert.strictEqual(model.reasoning, true)
      assert.strictEqual(model.maxTokens, 128_000)
    }
    assert.strictEqual(models[0].contextWindow, 1_000_000)
    assert.deepEqual(models[0].input, ['text', 'image'])
    assert.strictEqual(models[3].contextWindow, 204_800)
    assert.deepEqual(models[3].input, ['text'])
  })

  await test('parsePercentValue + used_percent parsing (string % + weekly unlimited)', () => {
    assert.strictEqual(parsePercentValue('25%'), 25)
    assert.strictEqual(parsePercentValue('12.5%'), 12.5)
    assert.strictEqual(parsePercentValue(33), 33)
    assert.strictEqual(parsePercentValue('junk'), undefined)
    const nowMs = 1_790_000_000_000
    const snap = parseMiniMaxQuotaResponse({ model_remains: [{ model_name: 'general', current_interval_used_percent: '25%', current_weekly_status: 3 }] }, { nowMs })
    const interval = snap.windows.find((w) => w.id === 'minimax-interval')
    assert.ok(interval); assert.strictEqual(interval.used, 25)
    const weekly = snap.windows.find((w) => w.id === 'minimax-weekly')
    assert.ok(weekly); assert.strictEqual(weekly.status, 'unlimited')
  })

  await test('listModels: dynamic /v1/models filters media models, fallback on error/abort', async () => {
    const fetchFn = async () => new Response(JSON.stringify({ data: [{ id: 'MiniMax-M4', context_window: 1000000 }, { id: 'MiniMax-M2.7' }, { id: 'speech-02-hd' }, { id: 'hailuo-02' }, { id: 'MiniMax-M4' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const adapter = createMiniMaxOAuthAdapter({ credentialStore: makeStore(), fetchFn, apiHosts: { cn: 'https://api.minimaxi.com' } })
    const models = await adapter.listModels({ dataRoot: tempRoot, signal: new AbortController().signal }, oauthCred())
    assert.deepEqual(models.map((m) => m.id), ['MiniMax-M4', 'MiniMax-M2.7'])
    assert.strictEqual(models[1].contextWindow, 204_800)
    assert.deepEqual(models[1].input, ['text'])
    // fallback on error
    const offline = createMiniMaxOAuthAdapter({ credentialStore: makeStore(), fetchFn: async () => { throw new Error('offline') } })
    const fb = await offline.listModels({ dataRoot: tempRoot, signal: new AbortController().signal }, oauthCred())
    assert.deepEqual(fb.map((m) => m.id), MINIMAX_FALLBACK_MODELS.map((m) => m.id))
    assert.equal(isFallbackModelList(fb), true, 'minimax no-refresh fallback must be marked')
    assert.equal(isFallbackModelList(fb), true, 'minimax offline fallback must be marked')
    // fallback on aborted signal
    const ctrl = new AbortController(); ctrl.abort()
    const fb2 = await offline.listModels({ dataRoot: tempRoot, signal: ctrl.signal }, oauthCred())
    assert.deepEqual(fb2.map((m) => m.id), MINIMAX_FALLBACK_MODELS.map((m) => m.id))
    assert.equal(isFallbackModelList(fb2), true, 'minimax aborted fallback must be marked')
    assert.ok(MINIMAX_FALLBACK_MODELS.some((m) => m.id === 'MiniMax-M4'))
  })

  await test('listModels: HTTP 401 refreshes once and retries /v1/models', async () => {
    let refreshCalls = 0
    let modelsCalls = 0
    const seenAuth = []
    const fetchFn = async (url, init) => {
      const s = String(url)
      if (s.endsWith('/oauth2/token')) {
        refreshCalls++
        return new Response(JSON.stringify({ access_token: 'fresh-access', refresh_token: 'new-refresh', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (s.endsWith('/v1/models')) {
        modelsCalls++
        seenAuth.push(init?.headers?.Authorization)
        if (modelsCalls === 1) return new Response('{}', { status: 401 })
        return new Response(JSON.stringify({ data: [{ id: 'MiniMax-M4', context_window: 1000000 }, { id: 'MiniMax-M2.7' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }
    const store = makeStore()
    const modelCred = oauthCred()
    await store.modify('minimax-oauth', async () => modelCred)
    const adapter = createMiniMaxOAuthAdapter({ credentialStore: store, fetchFn, apiHosts: { cn: 'https://api.minimaxi.com' } })
    const models = await adapter.listModels({ dataRoot: tempRoot, signal: new AbortController().signal }, modelCred)
    assert.strictEqual(refreshCalls, 1, '401 must trigger exactly one refresh')
    assert.strictEqual(modelsCalls, 2, '401 must trigger exactly one retry')
    assert.deepEqual(seenAuth, ['Bearer old-access', 'Bearer fresh-access'])
    assert.deepEqual(models.map((m) => m.id), ['MiniMax-M4', 'MiniMax-M2.7'])
    assert.strictEqual(store.data.get('minimax-oauth')?.access, 'fresh-access', 'refresh must persist the new access token')

    // Negative control: without a refresh token there is no refresh call and
    // the adapter falls back to the static model list.
    let noRefreshCalls = 0
    const unauthFetch = async () => {
      noRefreshCalls++
      return new Response('{}', { status: 401 })
    }
    const noRefresh = createMiniMaxOAuthAdapter({ credentialStore: makeStore(), fetchFn: unauthFetch, apiHosts: { cn: 'https://api.minimaxi.com' } })
    const fb = await noRefresh.listModels({ dataRoot: tempRoot, signal: new AbortController().signal }, oauthCred({ refresh: '' }))
    assert.strictEqual(noRefreshCalls, 1, 'no refresh token means a single request only')
    assert.deepEqual(fb.map((m) => m.id), MINIMAX_FALLBACK_MODELS.map((m) => m.id))
  })

  await test('readQuota: falls back to remains_percent on status_code 1004 and on empty windows', async () => {
    const nowMs = 1_790_000_000_000
    const percentPayload = { base_resp: { status_code: 0 }, model_remains: [{ model_name: 'general', current_interval_used_percent: '25%', current_weekly_used_percent: 10, current_weekly_status: 1, start_time: nowMs, end_time: nowMs + 5 * 3600000 }] }
    for (const primaryBody of [{ base_resp: { status_code: 1004 } }, { base_resp: { status_code: 0 }, model_remains: [] }]) {
      const mock = await startServer(async (req, res) => {
        if (req.url === '/v1/token_plan/remains') { sendJson(res, 200, primaryBody); return }
        if (req.url === '/backend/account/token_plan/remains_percent') { sendJson(res, 200, percentPayload); return }
        res.writeHead(404); res.end()
      })
      const adapter = createMiniMaxOAuthAdapter({ credentialStore: makeStore(), apiHosts: { cn: mock.origin } })
      const snap = await adapter.readQuota({ dataRoot: tempRoot, signal: new AbortController().signal }, oauthCred({ expires: Date.now() + 3600000 }))
      assert.strictEqual(snap.status, 'ok')
      assert.strictEqual(snap.windows[0].used, 25)
    }
  })
  await test('refresh: logout during write-back never resurrects minimax credential', async () => {
    let wrote = false
    const store = {
      read: async () => undefined,
      modify: async (_id, fn) => { const next = await fn(undefined); if (next !== undefined) wrote = true; return next },
      delete: async () => {},
    }
    const fetchFn = async () => new Response(JSON.stringify({ access_token: 'late', refresh_token: 'late-r', expired_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const adapter = createMiniMaxOAuthAdapter({ credentialStore: store, fetchFn, oauthHosts: { cn: 'https://oauth.minimaxi.com' } })
    await assert.rejects(
      () => adapter.refresh({ dataRoot: tempRoot, signal: new AbortController().signal }, oauthCred()),
      isExpiredError,
    )
    assert.equal(wrote, false, 'logged-out MiniMax account must not be written back')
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


  // ───────────────────────────────────────────────────────────────────────────
  // Hardened forwardRequest / device flow / quota model matching
  // ───────────────────────────────────────────────────────────────────────────

  await test('forwardRequest: strips hop-by-hop headers and preserves pinned headers + redirect:error', async () => {
    const captured = []
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: makeStore(),
      apiHosts: { cn: 'https://api.minimax.io' },
      fetchFn: async (_url, init) => {
        captured.push(init)
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
    })
    const cred = oauthCred({ access: 'forward-token' })
    const ctx = {
      dataRoot: tempRoot,
      signal: new AbortController().signal,
      getCredential: async () => cred,
      forceRefresh: async () => cred,
      onResponse: async () => {},
    }
    await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/v1/messages',
      search: '',
      headers: {
        Host: 'evil.example',
        Connection: 'keep-alive',
        'Transfer-Encoding': 'chunked',
        'x-api-key': 'leak',
        cookie: 'session=leak',
        authorization: 'Bearer caller',
        'anthropic-version': '2024-06-01',
        'content-type': 'application/json',
      },
      body: new Uint8Array(),
    })
    assert.strictEqual(captured.length, 1)
    const h = captured[0].headers
    assert.strictEqual(captured[0].redirect, 'error')
    assert.strictEqual(h.host, undefined)
    assert.strictEqual(h.Host, undefined)
    assert.strictEqual(h.connection, undefined)
    assert.strictEqual(h.Connection, undefined)
    assert.strictEqual(h['transfer-encoding'], undefined)
    assert.strictEqual(h['Transfer-Encoding'], undefined)
    assert.strictEqual(h['x-api-key'], undefined)
    assert.strictEqual(h.cookie, undefined)
    assert.strictEqual(h.authorization, 'Bearer forward-token')
    assert.strictEqual(h['anthropic-version'], '2024-06-01')
    assert.strictEqual(h['user-agent'], 'mmx-cli/1.0.0')
    assert.strictEqual(h['content-type'], 'application/json')

    await adapter.forwardRequest(ctx, {
      method: 'POST',
      path: '/v1/messages',
      search: '',
      headers: {},
      body: new Uint8Array(),
    })
    assert.strictEqual(captured[1].headers['anthropic-version'], '2023-06-01')
    assert.strictEqual(captured[1].redirect, 'error')
  })

  function transientLoginFetch(plan, counters) {
    return async (input, init) => {
      const url = String(input)
      counters.calls.push({ url, init })
      if (url.endsWith('/oauth2/device/code')) {
        const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
        return new Response(JSON.stringify({
          user_code: 'MINI-CODE',
          device_code: 'mm-device-code',
          verification_uri: 'https://account.minimaxi.com/device',
          expires_in: 600,
          interval: 3000,
          state: form.get('state'),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/oauth2/token')) {
        const step = plan[counters.polls++]
        if (step instanceof Error) throw step
        return step()
      }
      throw new Error(`unexpected fetch: ${url}`)
    }
  }

  await test('login: retries transient network/429/502/503 failures and succeeds', async () => {
    const store = makeStore()
    const counters = { calls: [], polls: 0 }
    const plan = [
      new Error('ECONNRESET'),
      () => new Response('slow', { status: 429 }),
      () => new Response('bad gateway', { status: 502 }),
      () => new Response('unavailable', { status: 503 }),
      () => new Response(JSON.stringify({ status: 'success', access_token: 'retry-ok', refresh_token: 'retry-ref', expired_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ]
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: store,
      fetchFn: transientLoginFetch(plan, counters),
      sleepFn: async (_signal, ms) => { counters.slept = (counters.slept || 0) + ms },
    })
    const { ctx } = loginContext({ region: 'cn' })
    await adapter.login(ctx)
    assert.strictEqual(counters.polls, 5, 'four transient failures then success')
    assert.strictEqual(counters.slept, 4 * 3000, 'one interval sleep per transient failure')
    assert.strictEqual(store.data.get('minimax-oauth').access, 'retry-ok')

    const deviceCall = counters.calls.find((c) => c.url.endsWith('/oauth2/device/code'))
    assert.strictEqual(deviceCall.init.redirect, 'error')
    assert.ok(deviceCall.init.signal instanceof AbortSignal)
    assert.notStrictEqual(deviceCall.init.signal, ctx.signal, 'device request must use a composed timeout signal')
    const tokenCalls = counters.calls.filter((c) => c.url.endsWith('/oauth2/token'))
    assert.strictEqual(tokenCalls.length, 5)
    for (const call of tokenCalls) {
      assert.strictEqual(call.init.redirect, 'error')
      assert.ok(call.init.signal instanceof AbortSignal)
      assert.notStrictEqual(call.init.signal, ctx.signal, 'each poll must use a composed timeout signal')
    }
  })

  await test('login: fails boundedly after 5 consecutive transient failures', async () => {
    const store = makeStore()
    const counters = { calls: [], polls: 0 }
    const plan = Array.from({ length: 8 }, () => () => new Response('unavailable', { status: 503 }))
    const adapter = createMiniMaxOAuthAdapter({
      credentialStore: store,
      fetchFn: transientLoginFetch(plan, counters),
      sleepFn: async () => {},
    })
    await assert.rejects(
      () => adapter.login(loginContext({ region: 'cn' }).ctx),
      /MiniMax token poll failed: 503/,
    )
    assert.strictEqual(counters.polls, 5, 'transient failures must be bounded at 5 attempts')
    assert.strictEqual(store.data.has('minimax-oauth'), false)

    const netStore = makeStore()
    const netCounters = { calls: [], polls: 0 }
    const netPlan = Array.from({ length: 8 }, () => new Error('socket hang up'))
    const netAdapter = createMiniMaxOAuthAdapter({
      credentialStore: netStore,
      fetchFn: transientLoginFetch(netPlan, netCounters),
      sleepFn: async () => {},
    })
    await assert.rejects(
      () => netAdapter.login(loginContext({ region: 'cn' }).ctx),
      /MiniMax token poll failed: socket hang up/,
    )
    assert.strictEqual(netCounters.polls, 5, 'network failures must be bounded at 5 attempts')
    assert.strictEqual(netStore.data.has('minimax-oauth'), false)
  })

  await test('parseMiniMaxQuotaResponse: matches M4/M3/M2 families over media entries', async () => {
    const nowMs = 1_790_000_000_000
    const textNames = ['MiniMax-M4', 'M4', 'M4-Highspeed', 'MiniMax-M3.1-Flash', 'M3', 'M2.7']
    const mediaEntries = [
      { model_name: 'hailuo-video-01', current_interval_total_count: 100, current_interval_usage_count: 99, current_interval_remaining_percent: 1, current_interval_status: 1 },
      { model_name: 'speech-02', current_interval_total_count: 100, current_interval_usage_count: 98, current_interval_remaining_percent: 2, current_interval_status: 1 },
      { model_name: 'video-01', current_interval_total_count: 100, current_interval_usage_count: 97, current_interval_remaining_percent: 3, current_interval_status: 1 },
      { model_name: 'music-01', current_interval_total_count: 100, current_interval_usage_count: 96, current_interval_remaining_percent: 4, current_interval_status: 1 },
      { model_name: 'image-01', current_interval_total_count: 100, current_interval_usage_count: 95, current_interval_remaining_percent: 5, current_interval_status: 1 },
    ]
    for (const name of textNames) {
      const snap = parseMiniMaxQuotaResponse({
        model_remains: [
          ...mediaEntries,
          {
            model_name: name,
            current_interval_total_count: 100,
            current_interval_usage_count: 10,
            current_interval_remaining_percent: 90,
            current_interval_status: 1,
          },
        ],
      }, { nowMs })
      assert.strictEqual(snap.status, 'ok', name)
      assert.strictEqual(snap.windows[0].used, 10, `${name} must be preferred over media entries`)
      assert.deepEqual(snap.windows[0].models, [name], `${name} bucket must exclude media entries`)
    }
  })

console.log(`\nRESULT: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
