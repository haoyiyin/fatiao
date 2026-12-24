// feishu/pair.js — one-click app creation (OAuth 2.0 Device Authorization Grant).
//
// The page's "scan to create" button runs this module: the user scans a QR code
// with the phone app, confirms once, and the platform creates a personal-agent
// app whose bot capability, message-receive event and message scopes are already
// preselected — then hands back the appId/appSecret. No console round trip.
//
// One merged pack serves both brands: the caller passes the selected brand for
// labels/mismatch reporting, while the registration protocol itself ALWAYS
// bootstraps on the Feishu accounts host and switches to the Lark accounts host
// when a poll reports `tenant_brand=lark` (see below).
//
// Protocol verified 2026-09-29 against the official sources:
//   - Node SDK scene/registration/index.ts (registerApp): the begin/poll forms,
//     the QR URL params (from=sdk, source=node-sdk/<src>, tp=sdk), the once-only
//     Lark domain switch, and the polling error set. Confirmed identical in the
//     published npm package @larksuiteoapi/node-sdk@1.74.0 (compiled bundle).
//     https://github.com/larksuite/node-sdk/blob/main/scene/registration/index.ts
//   - hermes-agent (the reference this flow follows) never sends the `addons`
//     query param: it relies on the platform's default template for
//     `archetype=PersonalAgent`, which already carries the agent checklist
//     (bot scopes + im.message.receive_v1 + the long-connection subscription
//     mode), so its users need no console round trip. Addons is deliberately
//     ABSENT here for the same reason — and because the subscription mode is a
//     sensitive config that addons cannot carry anyway (SDK types.ts:
//     `events.subscription_type` only goes through the "update application
//     config" OpenAPI), so sending addons would only duplicate what the
//     template already pins.
//   - larksuite/cli internal/auth/app_registration.go + paths.go: begin ALWAYS
//     bootstraps on the Feishu accounts host for BOTH brands
//     (registrationBootstrapBrand), `request_user_info="open_id tenant_brand"`,
//     the `{open}/page/cli?user_code=…` fallback link, slow_down +5s (capped
//     60s), transient poll failures retried, terminal access_denied /
//     expired_token / invalid_grant.
//     https://github.com/larksuite/cli/blob/main/internal/auth/app_registration.go
//
// No I/O beyond ./http.js's postJson (which carries the pack's shared transport
// test seam); the only mutable state is the pairing object built per `pairStart`,
// plus the injectable sleep seam for selfchecks.

import { brandHosts } from './brands.js'
import { postJson } from './http.js'
import { qrMatrixText } from '../qr.js'

export const PAIR_ENDPOINT = '/oauth/v1/app/registration'
// Registration bootstraps on the Feishu accounts host regardless of brand; the
// tenant brand only selects the verification / issuing host (cli:
// registrationBootstrapBrand = feishu, SDK: DEFAULT_FEISHU_DOMAIN).
export const PAIR_BEGIN_HOST = brandHosts('feishu').accountsBase
// The one cross-brand switch: a poll that reports tenant_brand=lark moves the
// polled domain here (SDK: larkDomain, once, immediately).
export const PAIR_SWITCH_HOST = brandHosts('lark').accountsBase
export const PAIR_DEFAULT_INTERVAL_MS = 5000
export const PAIR_DEFAULT_EXPIRE_MS = 10 * 60 * 1000
export const PAIR_SLOW_DOWN_STEP_MS = 5000
export const PAIR_MAX_INTERVAL_MS = 60_000
// Sent as `source=node-sdk/<PAIR_SOURCE>`; used by the landing page for analytics.
export const PAIR_SOURCE = 'fatiao-agents'

const FORM_HEADERS = { 'Content-Type': 'application/x-www-form-urlencoded' }

const str = (v) => (typeof v === 'string' ? v : '')

function describeError(e) {
  return e instanceof Error ? e.message : String(e ?? 'unknown error')
}

/**
 * The URL the QR code encodes.
 *
 * The path is `/page/cli` on the BRAND host, rebuilt from `user_code` — that is
 * what the official Lark CLI ships (`internal/auth/app_registration.go`
 * BuildVerificationURL) and the only shape verified to work on Lark: the
 * server's own `verification_uri_complete` still points at the legacy
 * `/page/launcher`, which Lark rejects as 链接已失效 (hermes-agent issue
 * #100048, reproduced there against a fresh device code). The server URL stays
 * as the fallback for a response that carries no `user_code`.
 *
 * `from`/`tp` carry OUR name (the platform uses them for attribution — the
 * official agents do the same: `from=hermes&tp=hermes`); `source` keeps the
 * SDK provenance the landing page expects.
 */
export function qrUrlFor(begin, { openHost = '', source = PAIR_SOURCE } = {}) {
  const userCode = str(begin && begin.user_code)
  const raw = openHost && userCode
    ? `${openHost}/page/cli?user_code=${encodeURIComponent(userCode)}`
    : str(begin && begin.verification_uri_complete)
  if (!raw) throw new Error('feishu: the registration response carried no verification URL')
  const url = new URL(raw)
  url.searchParams.set('from', 'fatiao')
  url.searchParams.set('source', source ? `node-sdk/${source}` : 'node-sdk')
  url.searchParams.set('tp', 'fatiao')
  // NO `addons` param — see the header: the archetype's default template
  // already carries the bot checklist, and the long-connection subscription
  // mode is a sensitive setting addons could not carry anyway.
  // The landing page only honors the literal 'true'; it hides the "bind an
  // existing app" entry so a scan can never overwrite an existing app's config.
  url.searchParams.set('createOnly', 'true')
  return url.toString()
}

/** CLI-style fallback link, shown for users who cannot scan (cli app_registration.go). */
export function fallbackUrlFor(openHost, userCode) {
  return `${openHost}/page/cli?user_code=${encodeURIComponent(str(userCode))}`
}

function abortedError() {
  const err = new Error('app registration cancelled')
  err.name = 'AbortError'
  return err
}

/**
 * Cancellable sleep: the pairing's AbortController rejects this promise and
 * clears the timer, so cancel() / plugin-disabled / before-quit leaves no armed
 * timer behind (a bare setTimeout would stay armed for up to the poll interval).
 * The selfcheck seam keeps the `(ms) => Promise` shape — the signal rides second
 * and a fake that ignores it still works.
 */
const defaultSleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError())
      return
    }
    let timer = null
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer)
      reject(abortedError())
    }
    timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
let sleepImpl = defaultSleep

/** Test seam: install a fake sleep (`async (ms, signal) => {}`); null restores the real one. */
export function setPairSleepForTest(fn) {
  sleepImpl = typeof fn === 'function' ? fn : defaultSleep
}

function clampInterval(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return PAIR_DEFAULT_INTERVAL_MS
  return Math.min(PAIR_MAX_INTERVAL_MS, Math.max(1000, Math.trunc(n * 1000)))
}

/**
 * One device-authorization session: begin → poll until terminal.
 *
 * Returned object:
 *   start()    — runs begin, launches the poll loop, resolves with a snapshot
 *   snapshot() — copy of the current state (safe for the UI; never the device_code)
 *   cancel()   — stops the loop; a terminal state is never overwritten
 *
 * `onSuccess({clientId, clientSecret, brand, openId})` is awaited when the
 * platform hands over credentials; what it returns lands in `botId`/`botLabel`.
 */
export function createPairing(request = {}) {
  const openHost = str(request.openHost)
  const expectedBrand = str(request.expectedBrand)
  const source = str(request.source) || PAIR_SOURCE
  const log = typeof request.log === 'function' ? request.log : () => {}
  const onSuccess = typeof request.onSuccess === 'function' ? request.onSuccess : null
  const onExpired = typeof request.onExpired === 'function' ? request.onExpired : null
  const onTerminal = typeof request.onTerminal === 'function' ? request.onTerminal : null

  const state = {
    status: 'idle',
    brand: '',
    mismatch: false,
    message: '',
    userCode: '',
    qr: null,
    verificationUrl: '',
    fallbackUrl: '',
    startedAt: 0,
    expiresAt: 0,
    intervalMs: PAIR_DEFAULT_INTERVAL_MS,
    botId: '',
    botLabel: '',
  }

  let deviceCode = ''
  let pollHost = PAIR_BEGIN_HOST
  let switched = false
  let cancelled = false
  let terminal = false
  let intervalMs = PAIR_DEFAULT_INTERVAL_MS
  // Aborted by cancel(); the loop's sleeps listen to it so no timer survives.
  const cancelCtrl = new AbortController()

  /** Abortable wait: a cancel during the wait exits the loop without a timer. */
  async function wait(ms) {
    try {
      await sleepImpl(ms, cancelCtrl.signal)
    } catch {
      /* aborted: the loop condition below ends the session */
    }
  }

  function setTerminal(status, message) {
    // First terminal transition wins: a cancel during the async credential
    // handoff (onSuccess) must not be overwritten by the success report.
    if (terminal) return
    terminal = true
    state.status = status
    if (message) state.message = message
    if (onTerminal) {
      try {
        onTerminal(status, str(message), state)
      } catch {
        /* diagnostics only — never break the pairing flow */
      }
    }
  }

  /** Terminal expiry: reports the reason so the status page can show it. */
  function expire(message) {
    if (terminal) return
    setTerminal('expired', message)
    if (onExpired) {
      try {
        onExpired({ userCode: state.userCode, message: str(message) })
      } catch {
        /* diagnostics only — never break the pairing loop */
      }
    }
  }

  function snapshot() {
    return { ...state }
  }

  function cancel() {
    if (!terminal) {
      cancelled = true
      setTerminal('cancelled', '')
      log('app registration cancelled')
    }
    // Idempotent: also clears a wait that is still armed after a terminal state.
    cancelCtrl.abort()
    return snapshot()
  }

  async function post(fields) {
    return postJson({
      url: `${pollHost}${PAIR_ENDPOINT}`,
      headers: FORM_HEADERS,
      body: new URLSearchParams(fields).toString(),
    })
  }

  async function begin() {
    const res = await postJson({
      url: `${PAIR_BEGIN_HOST}${PAIR_ENDPOINT}`,
      headers: FORM_HEADERS,
      // request_user_info: the CLI asks for open_id + tenant_brand (the SDK only
      // asks for open_id but still relies on tenant_brand for the domain switch).
      body: new URLSearchParams({
        action: 'begin',
        archetype: 'PersonalAgent',
        auth_method: 'client_secret',
        request_user_info: 'open_id tenant_brand',
      }).toString(),
    })
    const data = (res && res.json) || {}
    const err = str(data.error)
    if (err || (res && res.status >= 400)) {
      throw new Error(str(data.error_description) || err || `HTTP ${res && res.status}`)
    }
    deviceCode = str(data.device_code)
    if (!deviceCode) throw new Error('app registration: begin response has no device_code')
    state.userCode = str(data.user_code)
    const expireSec = Number(data.expire_in) > 0 ? Number(data.expire_in) : Number(data.expires_in)
    state.expiresAt =
      Date.now() + (Number.isFinite(expireSec) && expireSec > 0 ? expireSec * 1000 : PAIR_DEFAULT_EXPIRE_MS)
    intervalMs = clampInterval(data.interval)
    state.intervalMs = intervalMs
    state.startedAt = Date.now()
    state.verificationUrl = qrUrlFor(data, { openHost, source })
    state.fallbackUrl = fallbackUrlFor(openHost, state.userCode)
    state.qr = qrMatrixText(state.verificationUrl)
    state.status = 'polling'
    // The user_code is public (it is on the QR page); the device_code is not.
    log(`app registration started (user_code=${state.userCode})`)
  }

  async function loop() {
    while (!cancelled) {
      if (Date.now() >= state.expiresAt) {
        expire('')
        return
      }
      let data
      try {
        data = (await post({ action: 'poll', device_code: deviceCode }))?.json || {}
      } catch (e) {
        if (cancelled) return
        // Transient transport failure: the CLI retries with a one-step back-off
        // instead of killing the session; the deadline still bounds the wait.
        intervalMs = Math.min(intervalMs + 1000, PAIR_MAX_INTERVAL_MS)
        state.intervalMs = intervalMs
        log(`app registration poll failed: ${describeError(e)}`)
        await wait(intervalMs)
        continue
      }
      if (cancelled) return

      const info = data.user_info && typeof data.user_info === 'object' ? data.user_info : {}
      const reported = str(info.tenant_brand)
      // The brand signal can ride along any status: switch the polled domain
      // once, immediately (SDK: domain_switched).
      if (!switched && reported === 'lark' && pollHost !== PAIR_SWITCH_HOST) {
        pollHost = PAIR_SWITCH_HOST
        switched = true
        continue
      }
      if (reported) state.brand = reported

      const error = str(data.error)
      const clientId = str(data.client_id)
      const clientSecret = str(data.client_secret)
      if (!error && clientId && clientSecret) {
        state.mismatch = Boolean(expectedBrand && state.brand && state.brand !== expectedBrand)
        if (state.mismatch) log(`app registration returned a ${state.brand} app for the ${expectedBrand} selection`)
        try {
          const out = onSuccess ? await onSuccess({ clientId, clientSecret, brand: state.brand, openId: str(info.open_id) }) : null
          if (out && typeof out === 'object') {
            state.botId = str(out.botId)
            state.botLabel = str(out.botLabel)
          }
          setTerminal('completed', '')
        } catch (e) {
          setTerminal('error', describeError(e))
        }
        return
      }
      if (!error) {
        // Incomplete credentials without an error: keep polling (SDK behavior).
        await wait(intervalMs)
        continue
      }
      if (error === 'authorization_pending') {
        state.status = 'polling'
        await wait(intervalMs)
        continue
      }
      if (error === 'slow_down') {
        intervalMs = Math.min(intervalMs + PAIR_SLOW_DOWN_STEP_MS, PAIR_MAX_INTERVAL_MS)
        state.intervalMs = intervalMs
        state.status = 'slow_down'
        await wait(intervalMs)
        continue
      }
      if (error === 'access_denied') {
        setTerminal('denied', str(data.error_description))
        return
      }
      if (error === 'expired_token' || error === 'invalid_grant') {
        expire(str(data.error_description))
        return
      }
      setTerminal('error', str(data.error_description) || error)
      return
    }
  }

  return {
    async start() {
      try {
        await begin()
      } catch (e) {
        setTerminal('error', describeError(e))
        throw e
      }
      void loop()
      return snapshot()
    },
    snapshot,
    cancel,
  }
}
