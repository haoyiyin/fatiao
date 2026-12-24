#!/usr/bin/env node
/**
 * steamMicrotxn selfcheck — run from the worktree root:
 *   node --import tsx apps/desktop/src/main/workshop/steamMicrotxn.selfcheck.mjs
 *
 * Why this gate exists: a top-up moves real money. The controller must never
 * lose a fast Overlay callback, must never finalise a cancelled purchase, must
 * preserve canonical backend error codes, and must unsubscribe the Steam
 * callback on every path (success, cancel, timeout, HTTP error). The Overlay-free
 * `web` checkout adds its own rules: the console-supplied `steamUrl` may only be
 * opened on Valve's https checkout origins, "not approved yet" answers must keep
 * the poll loop alive, a terminal answer must stop it, and cancel/manual-finalize
 * must leave exactly one settled start() promise. Everything runs offline
 * against a 127.0.0.1 loopback mock of the FatiaoAI console.
 *
 * Negative controls exercised here: reordering the subscription after /init
 * breaks the early-callback test; removing `redirect: 'error'` makes the 302
 * trap pass; skipping unsubscribe leaves the handle count non-zero; dropping the
 * `user_session` field or opening an unvalidated `steamUrl` fails the web-mode
 * tests; settling a manual finalize without touching the active attempt makes the
 * web `finalize` test hang.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { isEvent } from './steamHelper/protocol.ts'
import {
  createSteamMicrotxnController,
  STEAM_CALLBACK_MICROTXN_AUTH_RESPONSE,
  validateSteamCheckoutUrl,
} from './steamMicrotxn.ts'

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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const HELPER_HOST_SRC = fileURLToPath(new URL('./steamHelper/helperHost.ts', import.meta.url))

/**
 * Split `app.on(` call sites of helperHost.ts into guarded / unguarded.
 *
 * Why: out/main/agentWorker.js inlines helperHost.ts (steamProfile.ts →
 * fatiaoai-oauth reach it) and evaluates it under ELECTRON_RUN_AS_NODE=1, where
 * the worker bundle's `electron` alias is electronStub.ts and `app` is
 * `undefined`. A bare top-level `app.on('before-quit', …)` therefore threw
 * "Cannot read properties of undefined (reading 'on')" and every chat turn hung
 * on "Preparing response…". The registration must sit under a
 * `typeof app?.on === 'function'` guard. Comments are stripped first so the
 * explanatory comment may name `app.on(` freely.
 */
function appOnCallSites(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  const guardRe = /if\s*\(\s*typeof\s+app\s*\?\.\s*on\s*===\s*['"]function['"]\s*\)\s*\{([^{}]*)\}/g
  let guarded = 0
  const withoutGuards = code.replace(guardRe, (_m, body) => {
    guarded += (body.match(/\bapp\s*\.\s*on\s*\(/g) || []).length
    return ''
  })
  const unguarded = (withoutGuards.match(/\bapp\s*\.\s*on\s*\(/g) || []).length
  return { guarded, unguarded }
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await delay(5)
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

function packsPayload() {
  return {
    enabled: true,
    sandbox: false,
    platformFeeBps: 3000,
    dailyCapUsd: '100.00000000',
    monthlyCapUsd: '500.00000000',
    packs: [5, 10, 20, 50].map((usd) => ({
      packId: `pack_${usd}`,
      itemId: 1000 + usd,
      creditUsd: `${usd}.00000000`,
      creditCents: usd * 100,
      chargeCents: usd * 143,
      chargeUsd: ((usd * 143) / 100).toFixed(2),
      description: `Fatiao calling credit — $${usd}.00`,
    })),
  }
}

function initPayload(packId, orderId = '1234567890', sandbox = false, steamUrl = null) {
  return {
    order: {
      orderId,
      steamId: '76561198000000000',
      appId: '1416190',
      sandbox,
      packId,
      itemId: 1005,
      creditUsd: '5.00000000',
      chargeCurrency: 'USD',
      chargeAmountCents: 715,
      status: 'init',
      ...(steamUrl ? { steamUrl } : {}),
    },
    replayed: false,
  }
}

function finalizePayload(orderId, replayed = false) {
  return {
    order: { orderId, creditUsd: '5.00000000', status: 'succeeded', sandbox: false },
    replayed,
    credited: true,
  }
}

async function createApi() {
  const api = {
    origin: '',
    packs: packsPayload(),
    redirectPacks: false,
    packsRequests: 0,
    initRequests: [],
    finalizeRequests: [],
    initOverride: null,
    finalizeOverride: null,
    authHandler: null,
    /** `steamUrl` the default /init answer carries (web checkout mode). */
    steamUrl: null,
    server: null,
  }

  api.emitAuth = (ev) => {
    if (typeof api.authHandler !== 'function') throw new Error('no auth handler registered')
    api.authHandler(ev)
  }

  api.server = http.createServer((req, res) => {
    ;(async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/api/steam/microtxn/packs') {
        api.packsRequests++
        if (api.redirectPacks) {
          res.writeHead(302, { Location: 'https://evil.example/steal' })
          res.end()
          return
        }
        sendJson(res, 200, api.packs)
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/steam/microtxn/init') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const record = { body, authorization: req.headers.authorization ?? '' }
        api.initRequests.push(record)
        if (api.initOverride) {
          const handled = await api.initOverride(req, res, body, api, record)
          if (handled !== false) return
        }
        sendJson(res, 201, initPayload(body.pack_id, '1234567890', false, api.steamUrl))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/steam/microtxn/finalize') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const record = { body, authorization: req.headers.authorization ?? '' }
        api.finalizeRequests.push(record)
        if (api.finalizeOverride) {
          const handled = await api.finalizeOverride(req, res, body, api, record)
          if (handled !== false) return
        }
        sendJson(res, 200, finalizePayload(body.order_id, api.finalizeRequests.length > 1))
        return
      }
      sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
    })().catch((err) => {
      try {
        sendJson(res, 500, { error: { code: 'E_SELFCHECK', message: String(err) } })
      } catch {
        /* connection already gone */
      }
    })
  })

  await new Promise((resolve) => api.server.listen(0, '127.0.0.1', resolve))
  api.origin = `http://127.0.0.1:${api.server.address().port}`
  api.close = () => new Promise((resolve) => api.server.close(() => resolve()))
  return api
}

function makeController(api, overrides = {}) {
  const calls = {
    tokens: [],
    balances: 0,
    statuses: [],
    subscribeCalls: 0,
    unsubscribed: 0,
    handler: null,
  }
  const controller = createSteamMicrotxnController({
    origin: api.origin,
    getAccessToken: async (opts) => {
      calls.tokens.push(Boolean(opts?.forceRefresh))
      return {
        accessToken: opts?.forceRefresh ? 'fresh-token' : 'console-token',
        origin: api.origin,
      }
    },
    subscribeAuthResponse: async (handler) => {
      calls.subscribeCalls++
      calls.handler = handler
      api.authHandler = handler
      return () => {
        calls.unsubscribed++
        if (api.authHandler === handler) api.authHandler = null
      }
    },
    onBalanceUpdated: () => {
      calls.balances++
    },
    overlayTimeoutMs: 2000,
    onStatus: (ev) => calls.statuses.push(ev),
    ...overrides,
  })
  return { controller, calls }
}

function phases(calls) {
  return calls.statuses.map((ev) => ev.phase)
}

async function main() {
  // ── 11. protocol event framing round-trip ──
  await test('protocol: SteamHelperEvent isEvent round-trip', () => {
    const frame = {
      type: 'event',
      event: 'microtxn_auth_response',
      payload: { appId: 1416190, orderId: '999', authorized: true },
    }
    const wire = JSON.parse(JSON.stringify(frame))
    assert.equal(isEvent(wire), true)
    assert.equal(isEvent({ type: 'ready' }), false)
    assert.equal(isEvent({ id: 1, method: 'init' }), false)
    assert.equal(STEAM_CALLBACK_MICROTXN_AUTH_RESPONSE, 9)
  })

  // ── 12. worker-startup safety: no unguarded Electron main API at import ──
  await test('helperHost: app.on(before-quit) is guarded for ELECTRON_RUN_AS_NODE=1', () => {
    const source = readFileSync(HELPER_HOST_SRC, 'utf-8')
    const { guarded, unguarded } = appOnCallSites(source)
    assert.equal(
      unguarded,
      0,
      'helperHost.ts registers an app.on() call outside a `typeof app?.on === function` guard; ' +
        'agentWorker.js evaluates this module with app === undefined',
    )
    assert.equal(guarded, 1, 'the before-quit teardown hook must still register in the main process')

    // Negative controls: the pre-fix shape and a de-guarded copy must both fail.
    assert.equal(
      appOnCallSites("app.on('before-quit', () => steamHelperHost.dispose())\n").unguarded,
      1,
      'the bare top-level registration (pre-fix shape) must be detected',
    )
    const deGuarded = source.replace(
      /if\s*\(\s*typeof app\s*\?\.\s*on\s*===\s*['"]function['"]\s*\)\s*\{\s*\n?\s*app\.on/,
      'app.on',
    )
    assert.notEqual(deGuarded, source, 'mutation must actually remove the guard')
    assert.equal(appOnCallSites(deGuarded).unguarded, 1, 'removing the guard must fail this gate')
  })

  const api = await createApi()
  try {
    // ── 1. packs + redirect trap ──
    await test('fetchSteamTopupPacks parses the four fixed packs', async () => {
      const { controller } = makeController(api)
      const result = await controller.fetchPacks()
      assert.equal(result.enabled, true)
      assert.equal(result.sandbox, false)
      assert.equal(result.platformFeeBps, 3000)
      assert.equal(result.dailyCapUsd, '100.00000000')
      assert.equal(result.packs.length, 4)
      assert.deepEqual(
        result.packs.map((p) => p.packId),
        ['pack_5', 'pack_10', 'pack_20', 'pack_50'],
      )
      assert.equal(result.packs[0].chargeCents, 715)
      assert.equal(result.packs[0].creditCents, 500)
      assert.equal(result.packs[0].bonusCents, 0)
      assert.equal(result.packs[0].totalCreditCents, 500)
      assert.equal(result.packs[0].promoActive, false)
      assert.equal(result.packs[0].promoEndsAt, null)
      assert.equal(api.packsRequests, 1)
    })

    await test('fetchSteamTopupPacks propagates promo bonus fields and falls back totalCreditCents', async () => {
      const previous = api.packs
      api.packs = {
        ...previous,
        packs: [
          {
            ...previous.packs[0],
            bonusCents: 250,
            totalCreditCents: 750,
            promoActive: true,
            promoEndsAt: '2026-03-01T00:00:00.000Z',
          },
          {
            ...previous.packs[1],
            bonusCents: 500,
            promoActive: true,
          },
        ],
      }
      try {
        const { controller } = makeController(api)
        const result = await controller.fetchPacks()
        assert.equal(result.packs[0].bonusCents, 250)
        assert.equal(result.packs[0].totalCreditCents, 750)
        assert.equal(result.packs[0].promoActive, true)
        assert.equal(result.packs[0].promoEndsAt, '2026-03-01T00:00:00.000Z')
        assert.equal(result.packs[1].bonusCents, 500)
        assert.equal(result.packs[1].totalCreditCents, 1500, 'missing totalCreditCents derives credit + bonus')
        assert.equal(result.packs[1].promoEndsAt, null)
      } finally {
        api.packs = previous
      }
    })

    await test('fetchSteamTopupPacks rejects a 302 redirect (redirect: error)', async () => {
      api.redirectPacks = true
      try {
        const { controller } = makeController(api)
        await assert.rejects(() => controller.fetchPacks())
      } finally {
        api.redirectPacks = false
      }
    })

    // ── 2. happy path ──
    await test('start: subscribes before init, waits for auth, finalizes, unsubscribes', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      const { controller, calls } = makeController(api)
      const promise = controller.start({ packId: 'pack_5', language: 'en' })
      await waitFor(() => api.initRequests.length === 1, 'init request')
      assert.equal(calls.subscribeCalls, 1, 'callback subscribed before /init')

      const init = api.initRequests[0]
      assert.equal(init.body.pack_id, 'pack_5')
      assert.equal(init.body.user_session, 'client')
      assert.equal(init.body.language, 'en')
      assert.equal(typeof init.body.idempotency_key, 'string')
      assert.ok(init.body.idempotency_key.length > 0)
      assert.equal(init.authorization, 'Bearer console-token')

      calls.handler({ appId: 1416190, orderId: '1234567890', authorized: true })
      const result = await promise

      assert.deepEqual(result, {
        status: 'succeeded',
        orderId: '1234567890',
        sandbox: false,
        creditUsd: '5.00000000',
        creditedUsd: '5.00000000',
        replayed: false,
      })
      assert.equal(api.finalizeRequests.length, 1)
      assert.equal(api.finalizeRequests[0].body.order_id, '1234567890')
      assert.equal(api.finalizeRequests[0].authorization, 'Bearer console-token')
      assert.equal(calls.balances, 1)
      assert.deepEqual(phases(calls), ['initiating', 'awaiting_overlay', 'finalizing', 'succeeded'])
      assert.equal(calls.unsubscribed, 1)
      assert.equal(controller.isActive(), false)
    })

    // ── 3. early callback race ──
    await test('start: callback arriving before /init resolves is buffered and matched', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      api.initOverride = async (_req, res, body, theApi) => {
        // Valve answers before the console's HTTP response reaches us.
        theApi.emitAuth({ appId: 1416190, orderId: '1234567891', authorized: true })
        await delay(30)
        sendJson(res, 201, initPayload(body.pack_id, '1234567891'))
        return true
      }
      try {
        const { controller, calls } = makeController(api)
        const result = await Promise.race([
          controller.start({ packId: 'pack_10' }),
          delay(3000).then(() => {
            throw new Error('start hung on the early callback')
          }),
        ])
        assert.equal(result.status, 'succeeded')
        assert.equal(result.orderId, '1234567891')
        assert.equal(api.finalizeRequests.length, 1)
        assert.equal(api.finalizeRequests[0].body.order_id, '1234567891')
        assert.equal(calls.balances, 1)
        assert.equal(calls.unsubscribed, 1)
        assert.deepEqual(phases(calls), ['initiating', 'awaiting_overlay', 'finalizing', 'succeeded'])
      } finally {
        api.initOverride = null
      }
    })

    // ── 4. user cancels in the Overlay ──
    await test('start: authorized:false returns cancelled and never finalizes', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      const { controller, calls } = makeController(api)
      const promise = controller.start({ packId: 'pack_20' })
      await waitFor(() => api.initRequests.length === 1, 'init request')
      calls.handler({ appId: 1416190, orderId: '1234567890', authorized: false })
      const result = await promise
      assert.equal(result.status, 'cancelled')
      assert.equal(result.orderId, '1234567890')
      assert.equal(api.finalizeRequests.length, 0)
      assert.equal(calls.balances, 0)
      assert.equal(calls.unsubscribed, 1)
      assert.ok(phases(calls).includes('cancelled'))
    })

    // ── 5. explicit cancel mid-Overlay ──
    await test('cancelSteamTopup cancels mid-awaiting_overlay and resolves start as cancelled', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      const { controller, calls } = makeController(api)
      const promise = controller.start({ packId: 'pack_50' })
      await waitFor(() => phases(calls).includes('awaiting_overlay'), 'awaiting_overlay')
      const cancel = await controller.cancel()
      assert.deepEqual(cancel, { cancelled: true })
      const result = await promise
      assert.equal(result.status, 'cancelled')
      assert.equal(result.orderId, '1234567890')
      assert.equal(api.finalizeRequests.length, 0)
      assert.equal(calls.unsubscribed, 1)
      assert.ok(phases(calls).includes('cancelled'))
      assert.deepEqual(await controller.cancel(), { cancelled: false })
    })

    // ── 6. disabled channel ──
    await test('start: 503 E_STEAM_MICROTXN_DISABLED propagates and unsubscribes', async () => {
      api.initRequests.length = 0
      api.initOverride = async (_req, res) => {
        sendJson(res, 503, {
          error: { code: 'E_STEAM_MICROTXN_DISABLED', message: 'Steam top-ups are disabled' },
        })
        return true
      }
      try {
        const { controller, calls } = makeController(api)
        await assert.rejects(
          () => controller.start({ packId: 'pack_5' }),
          (err) => {
            assert.match(err.message, /E_STEAM_MICROTXN_DISABLED/)
            return true
          },
        )
        assert.equal(api.finalizeRequests.length, 0)
        assert.equal(calls.unsubscribed, 1)
        assert.ok(phases(calls).includes('error'))
      } finally {
        api.initOverride = null
      }
    })

    // ── 7. Steam unavailable ──
    await test('start: subscription failure fails with E_STEAM_UNAVAILABLE before /init', async () => {
      api.initRequests.length = 0
      const { controller } = makeController(api, {
        subscribeAuthResponse: async () => {
          throw new Error('no-steam')
        },
      })
      await assert.rejects(
        () => controller.start({ packId: 'pack_5' }),
        (err) => {
          assert.match(err.message, /E_STEAM_UNAVAILABLE/)
          return true
        },
      )
      assert.equal(api.initRequests.length, 0)
    })

    // ── 8. standalone finalize (idempotent) ──
    await test('finalizeSteamTopup succeeds, reports replayed, refreshes balance', async () => {
      api.finalizeRequests.length = 0
      const { controller, calls } = makeController(api)
      const first = await controller.finalize('1234567890')
      const second = await controller.finalize('1234567890')
      assert.deepEqual(first, {
        status: 'succeeded',
        orderId: '1234567890',
        creditedUsd: '5.00000000',
        replayed: false,
        sandbox: false,
      })
      assert.equal(second.replayed, true)
      assert.equal(api.finalizeRequests.length, 2)
      assert.equal(calls.balances, 2)
    })

    await test('finalize reports totalCreditedUsd (bonus included) when the console returns it', async () => {
      api.finalizeRequests.length = 0
      let sawPlayer = null
      api.finalizeOverride = async (_req, res, body) => {
        sendJson(res, 200, {
          order: { orderId: body.order_id, creditUsd: '5.00000000', status: 'succeeded', sandbox: false },
          totalCreditedUsd: '$7.50',
          replayed: false,
          credited: true,
        })
        return true
      }
      try {
        const { controller } = makeController(api)
        const result = await controller.finalize('1234567890')
        assert.equal(result.status, 'succeeded')
        assert.equal(result.creditedUsd, '$7.50')
        sawPlayer = result.creditedUsd
      } finally {
        api.finalizeOverride = null
      }
      assert.equal(sawPlayer, '$7.50')
    })

    // ── 9. transient 500 on /finalize ──
    await test('finalize retries once after a transient 500', async () => {
      api.finalizeRequests.length = 0
      let attempts = 0
      api.finalizeOverride = async (_req, res, body) => {
        attempts++
        if (attempts === 1) {
          sendJson(res, 500, { error: { code: 'E_INTERNAL', message: 'boom' } })
          return true
        }
        sendJson(res, 200, finalizePayload(body.order_id))
        return true
      }
      try {
        const { controller, calls } = makeController(api)
        const result = await controller.finalize('1234567890')
        assert.equal(result.status, 'succeeded')
        assert.equal(attempts, 2)
        assert.equal(api.finalizeRequests.length, 2)
        assert.equal(calls.balances, 1)
      } finally {
        api.finalizeOverride = null
      }
    })

    // ── 10. 401 on /init refreshes once ──
    await test('init 401 refreshes the access token once and retries', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      api.initOverride = async (_req, res, body, _api, record) => {
        if (record.authorization !== 'Bearer fresh-token') {
          sendJson(res, 401, { error: { code: 'E_UNAUTHORIZED', message: 'expired' } })
          return true
        }
        sendJson(res, 201, initPayload(body.pack_id))
        return true
      }
      try {
        const { controller, calls } = makeController(api)
        const promise = controller.start({ packId: 'pack_5' })
        await waitFor(() => api.initRequests.length === 2, 'init retry')
        assert.deepEqual(calls.tokens, [false, true])
        calls.handler({ appId: 1416190, orderId: '1234567890', authorized: true })
        const result = await promise
        assert.equal(result.status, 'succeeded')
        assert.equal(api.initRequests[1].authorization, 'Bearer fresh-token')
        assert.equal(calls.unsubscribed, 1)
      } finally {
        api.initOverride = null
      }
    })

    await test('persistent 401 fails as E_OAUTH_EXPIRED without leaking the token', async () => {
      api.initRequests.length = 0
      api.initOverride = async (_req, res) => {
        sendJson(res, 401, { error: { code: 'E_UNAUTHORIZED', message: 'nope' } })
        return true
      }
      try {
        const secret = 'super-secret-console-token'
        const { controller } = makeController(api, {
          getAccessToken: async () => ({ accessToken: secret, origin: api.origin }),
        })
        await assert.rejects(
          () => controller.start({ packId: 'pack_5' }),
          (err) => {
            assert.match(err.message, /E_OAUTH_EXPIRED/)
            assert.equal(err.message.includes(secret), false)
            return true
          },
        )
      } finally {
        api.initOverride = null
      }
    })
    // ── 13. `web` checkout URL validation (no Overlay needed) ──
    await test('validateSteamCheckoutUrl accepts only Valve https checkout origins', () => {
      assert.equal(
        validateSteamCheckoutUrl('https://checkout.steampowered.com/checkout/approvetxn/123/'),
        'https://checkout.steampowered.com/checkout/approvetxn/123/',
      )
      assert.match(
        validateSteamCheckoutUrl('https://store.steampowered.com/checkout/approvetxn/9/'),
        /^https:\/\/store\.steampowered\.com\//,
      )
      // Host comparison is case-insensitive; the returned URL is normalised.
      assert.equal(
        validateSteamCheckoutUrl('https://CHECKOUT.SteamPowered.com/checkout/approvetxn/1/'),
        'https://checkout.steampowered.com/checkout/approvetxn/1/',
      )
      const rejected = [
        'http://checkout.steampowered.com/checkout/approvetxn/123/',
        'https://evil.example/checkout/approvetxn/123/',
        'https://checkout.steampowered.com.evil.example/checkout/approvetxn/123/',
        'https://user:pass@checkout.steampowered.com/checkout/approvetxn/123/',
        'https://user@checkout.steampowered.com/checkout/approvetxn/123/',
        'javascript:alert(1)',
        'not a url',
        '',
        '   ',
        null,
        undefined,
        42,
        {},
      ]
      for (const bad of rejected) {
        assert.throws(
          () => validateSteamCheckoutUrl(bad),
          (err) => {
            assert.equal(err.code, 'E_STEAM_MICROTXN_INVALID_RESPONSE')
            return true
          },
          `expected ${String(bad)} to be rejected`,
        )
      }
    })

    // ── 14. `web` mode: /init → open browser → poll /finalize ──
    await test('web mode: opens the validated steamUrl and polls until finalize credits', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      api.steamUrl = 'https://checkout.steampowered.com/checkout/approvetxn/123/'
      let polls = 0
      api.finalizeOverride = async (_req, res, body) => {
        polls++
        if (polls <= 2) {
          // Steam's checkout page has not been confirmed yet — keep polling.
          sendJson(res, 502, {
            error: {
              code: 'E_STEAM_MICROTXN_FINALIZE_FAILED',
              message: 'Steam has not approved this transaction yet',
            },
          })
          return true
        }
        sendJson(res, 200, finalizePayload(body.order_id))
        return true
      }
      const opened = []
      try {
        // `openCheckoutUrl` without an explicit userSession selects web mode.
        const { controller, calls } = makeController(api, {
          openCheckoutUrl: (url) => {
            opened.push(url)
          },
          webPollIntervalMs: 25,
        })
        const result = await controller.start({ packId: 'pack_5', language: 'en' })

        assert.deepEqual(opened, ['https://checkout.steampowered.com/checkout/approvetxn/123/'])
        assert.equal(api.initRequests.length, 1)
        assert.equal(api.initRequests[0].body.user_session, 'web')
        assert.equal(api.initRequests[0].body.pack_id, 'pack_5')
        assert.equal(api.initRequests[0].body.language, 'en')
        assert.equal(calls.subscribeCalls, 0, 'web checkout must not hook the Overlay callback')

        assert.equal(result.status, 'succeeded')
        assert.equal(result.orderId, '1234567890')
        assert.equal(result.creditedUsd, '5.00000000')
        assert.equal(polls, 3, 'two pending ticks then a success')
        assert.equal(calls.balances, 1, 'balance refreshed exactly once on success')
        assert.deepEqual(phases(calls), ['initiating', 'awaiting_overlay', 'succeeded'])
        assert.equal(controller.isActive(), false)
      } finally {
        api.finalizeOverride = null
        api.steamUrl = null
      }
    })

    await test('web mode: an off-origin steamUrl is rejected and never opened', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      api.steamUrl = 'https://evil.example/checkout/approvetxn/123/'
      const opened = []
      try {
        const { controller, calls } = makeController(api, {
          openCheckoutUrl: (url) => {
            opened.push(url)
          },
          webPollIntervalMs: 20,
        })
        await assert.rejects(
          () => controller.start({ packId: 'pack_5' }),
          (err) => {
            assert.match(err.message, /E_STEAM_MICROTXN_INVALID_RESPONSE/)
            return true
          },
        )
        assert.deepEqual(opened, [], 'an unvalidated URL must never reach the browser')
        assert.equal(api.finalizeRequests.length, 0)
        assert.ok(phases(calls).includes('error'))
      } finally {
        api.steamUrl = null
      }
    })

    await test('web mode: no openCheckoutUrl fails as E_STEAM_UNAVAILABLE', async () => {
      api.initRequests.length = 0
      api.steamUrl = 'https://checkout.steampowered.com/checkout/approvetxn/123/'
      try {
        const { controller } = makeController(api, { userSession: 'web' })
        await assert.rejects(
          () => controller.start({ packId: 'pack_5' }),
          (err) => {
            assert.match(err.message, /E_STEAM_UNAVAILABLE/)
            return true
          },
        )
      } finally {
        api.steamUrl = null
      }
    })

    // ── 15. `web` mode cancel: the poll loop must stop ──
    await test('web mode: cancel stops polling and settles the start promise as cancelled', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      api.steamUrl = 'https://checkout.steampowered.com/checkout/approvetxn/456/'
      api.finalizeOverride = async (_req, res) => {
        sendJson(res, 502, {
          error: { code: 'E_STEAM_MICROTXN_FINALIZE_FAILED', message: 'pending' },
        })
        return true
      }
      try {
        const { controller, calls } = makeController(api, {
          userSession: 'web',
          openCheckoutUrl: () => {},
          webPollIntervalMs: 20,
        })
        const promise = controller.start({ packId: 'pack_10' })
        await waitFor(() => phases(calls).includes('awaiting_overlay'), 'awaiting_overlay')
        await waitFor(() => api.finalizeRequests.length >= 1, 'first poll tick')

        assert.deepEqual(await controller.cancel(), { cancelled: true })
        const result = await promise
        assert.equal(result.status, 'cancelled')
        assert.equal(result.orderId, '1234567890')
        assert.equal(controller.isActive(), false)
        assert.ok(phases(calls).includes('cancelled'))
        assert.equal(phases(calls).includes('succeeded'), false)
        assert.equal(calls.balances, 0)

        // Give any in-flight tick time to land, then prove the loop is dead.
        await delay(80)
        const seen = api.finalizeRequests.length
        await delay(150)
        assert.equal(api.finalizeRequests.length, seen, 'polling continued after cancel()')
        assert.deepEqual(await controller.cancel(), { cancelled: false })
      } finally {
        api.finalizeOverride = null
        api.steamUrl = null
      }
    })

    // ── 15b. `web` mode: cancel while /init is still in flight ──
    await test('web mode: cancel during in-flight init settles cancelled and never opens checkout', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      api.steamUrl = 'https://checkout.steampowered.com/checkout/approvetxn/111/'
      let releaseInit = null
      const initGate = new Promise((resolve) => {
        releaseInit = resolve
      })
      api.initOverride = async (req, res, body) => {
        await initGate
        sendJson(res, 201, initPayload(body.pack_id, '1234567890', false, api.steamUrl))
        return true
      }
      const opened = []
      try {
        const { controller, calls } = makeController(api, {
          openCheckoutUrl: (url) => {
            opened.push(url)
          },
          webPollIntervalMs: 20,
        })
        const promise = controller.start({ packId: 'pack_5' })
        await waitFor(() => api.initRequests.length === 1, 'in-flight init request')

        assert.deepEqual(await controller.cancel(), { cancelled: true })
        releaseInit()
        const result = await promise

        assert.equal(result.status, 'cancelled')
        assert.equal(result.orderId, '1234567890')
        assert.deepEqual(opened, [], 'cancelled in-flight init must never open checkout')
        assert.equal(api.finalizeRequests.length, 0)
        assert.equal(calls.balances, 0)
        assert.equal(calls.subscribeCalls, 0)
        assert.ok(phases(calls).includes('cancelled'))
        assert.equal(phases(calls).includes('awaiting_overlay'), false)
        assert.equal(controller.isActive(), false)
      } finally {
        api.initOverride = null
        api.steamUrl = null
      }
    })

    // ── 16. `web` mode: manual "Already paid? Verify and credit" ──
    await test('web mode: manual finalize settles the pending start() and stops polling', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      api.steamUrl = 'https://checkout.steampowered.com/checkout/approvetxn/789/'
      let manual = false
      api.finalizeOverride = async (_req, res, body) => {
        if (!manual) {
          sendJson(res, 502, {
            error: { code: 'E_STEAM_MICROTXN_FINALIZE_FAILED', message: 'pending' },
          })
          return true
        }
        sendJson(res, 200, finalizePayload(body.order_id, true))
        return true
      }
      try {
        const { controller, calls } = makeController(api, {
          userSession: 'web',
          openCheckoutUrl: () => {},
          webPollIntervalMs: 250,
        })
        const promise = controller.start({ packId: 'pack_50' })
        await waitFor(() => phases(calls).includes('awaiting_overlay'), 'awaiting_overlay')
        await waitFor(() => api.finalizeRequests.length >= 1, 'first poll tick')

        manual = true
        const result = await controller.finalize('1234567890')
        assert.equal(result.status, 'succeeded')
        assert.equal(result.replayed, true)

        const settled = await promise
        assert.equal(settled.status, 'succeeded')
        assert.equal(settled.orderId, '1234567890')
        assert.equal(settled.creditedUsd, '5.00000000')
        assert.equal(settled.replayed, true)
        assert.equal(calls.balances, 1, 'the settled attempt must not refresh the balance twice')
        assert.deepEqual(phases(calls), ['initiating', 'awaiting_overlay', 'succeeded'])
        assert.equal(controller.isActive(), false)

        // The armed poll tick (250ms) must be gone after the manual settle.
        await delay(120)
        const seen = api.finalizeRequests.length
        await delay(300)
        assert.equal(api.finalizeRequests.length, seen, 'polling survived the manual finalize')
      } finally {
        api.finalizeOverride = null
        api.steamUrl = null
      }
    })

    // ── 17. `web` mode: terminal finalize answers stop the loop ──
    await test('web mode: a terminal finalize answer stops polling and settles error', async () => {
      api.initRequests.length = 0
      api.finalizeRequests.length = 0
      api.steamUrl = 'https://checkout.steampowered.com/checkout/approvetxn/321/'
      api.finalizeOverride = async (_req, res) => {
        sendJson(res, 409, {
          error: { code: 'E_ORDER_NOT_FINALIZABLE', message: 'order is not finalizable' },
        })
        return true
      }
      try {
        const { controller, calls } = makeController(api, {
          userSession: 'web',
          openCheckoutUrl: () => {},
          webPollIntervalMs: 20,
        })
        await assert.rejects(
          () => controller.start({ packId: 'pack_20' }),
          (err) => {
            assert.match(err.message, /E_ORDER_NOT_FINALIZABLE/)
            return true
          },
        )
        assert.ok(phases(calls).includes('error'))
        const seen = api.finalizeRequests.length
        assert.ok(seen >= 1, 'the loop polled at least once')
        await delay(120)
        assert.equal(api.finalizeRequests.length, seen, 'polling continued after a terminal error')
        assert.equal(calls.balances, 0)
      } finally {
        api.finalizeOverride = null
        api.steamUrl = null
      }
    })
  } finally {
    await api.close()
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
