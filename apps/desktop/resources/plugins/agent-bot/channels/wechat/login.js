// login.js — the QR login state machine for the WeChat (iLink) channel.
//
// Pairing is the whole setup: scan the QR with the WeChat account that should
// become the bot, and the flow records the token/baseurl/account id into the
// channel config. The live snapshot is persisted in state.json so the channel
// page can show a pending QR across a reload.
//
// The state machine is injected with its I/O (store, senders, startPolling), so
// it stays unit-testable without a transport — the fake server lives in the
// selfcheck's `setTransportForTest`.

import { ILINK_BASE_URL } from './protocol.js'
import { getBotQrcode, getQrcodeStatus, notifyStart, parseAccount } from './ilink.js'
import { qrMatrixText } from '../../qr.js'

export const LOGIN_TTL_MS = 300_000
export const LOGIN_POLL_MS = 1_000
export const LOGIN_REFRESH_MAX = 3

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Normalizes a redirect host into a base URL. */
export function normalizeBase(host) {
  const s = String(host || '').trim()
  if (!s) return ILINK_BASE_URL
  return /^https?:\/\//i.test(s) ? s.replace(/\/+$/, '') : `https://${s.replace(/\/+$/, '')}`
}

function parseAllowlist(raw) {
  return String(raw || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Config patch applied after a successful QR confirm (pure — unit-tested).
 * Pairing is the whole setup: turn the channel on, switch to allowlist-only and
 * record the WeChat account that scanned the QR — but never overwrite an
 * allowlist the user already curated.
 */
export function pairingPatch(cfg, acc) {
  const patch = {}
  if (acc?.token && acc.token !== cfg.botToken) patch.botToken = acc.token
  if (acc?.accountId && acc.accountId !== cfg.accountId) patch.accountId = acc.accountId
  const accountBase = normalizeBase(acc?.baseUrl)
  if (acc?.baseUrl && accountBase !== cfg.baseUrl) patch.baseUrl = accountBase
  if (cfg.enabled !== true) patch.enabled = true
  if (acc?.userId && !parseAllowlist(cfg.allowedUserIds).length) {
    patch.allowedUserIds = acc.userId
    // Only the FIRST pairing forces allowlist-only; an existing config keeps the
    // policy the user picked (e.g. open) across re-pairs.
    if (!cfg.accountId) patch.dmPolicy = 'allowlist'
  }
  return patch
}

/**
 * @param deps {{
 *   store: object,                          // channel store (config/state/account)
 *   startPolling: () => Promise<any>,       // kicked after a confirmed pairing
 *   log?: (message: string) => void,
 *   warn?: (message: string) => void,
 *   getTicker?: () => Date,                 // test seam
 * }}
 */
export function createLoginFlow(deps) {
  const { store, startPolling } = deps
  const warn = deps.warn ?? (() => {})
  const now = deps.getTicker ?? Date.now

  let gen = 0
  let loginState = null // { qrcode, url, status, startedAt, expiresAt, qr }

  function loginActive() {
    if (!loginState) return false
    return loginState.status === 'wait' || loginState.status === 'scaned' || loginState.status === 'scaned_but_redirect'
  }

  function setLoginState(patch) {
    loginState = { ...loginState, ...patch }
    store.writeState({ qr: loginState })
  }

  function stop() {
    gen++
    loginState = null
    store.writeState({ qr: null })
  }

  /** Snapshot for status()/UI (never the token). */
  function snapshot() {
    return loginState
      ? {
          qrcode: loginState.qrcode,
          status: loginState.status,
          startedAt: loginState.startedAt,
          expiresAt: loginState.expiresAt,
          qr: loginState.qr,
        }
      : null
  }

  async function loginStart() {
    stop()
    // Capture the generation BEFORE any await: an overlapping second loginStart
    // bumps `gen` synchronously, and a late capture would adopt the new one —
    // leaving two flows racing to write config and call notifyStart.
    const myGen = gen
    const cfg = store.readConfig()
    const base = cfg.baseUrl || ILINK_BASE_URL
    const qr = await getBotQrcode({ baseUrl: base, localTokenList: [] })
    const content = String(qr.qrcode_img_content || qr.qrcode || '')
    if (!content) throw new Error('登录接口没有返回二维码内容')
    if (myGen !== gen) return snapshot() // superseded while awaiting
    const qrcode = String(qr.qrcode || '')
    loginState = {
      qrcode,
      url: content,
      status: 'wait',
      startedAt: now(),
      expiresAt: now() + LOGIN_TTL_MS,
      qr: qrMatrixText(content),
    }
    store.writeState({ qr: loginState })
    void loginPollFlow(myGen, base, qrcode).catch((e) => {
      store.writeState({ lastError: e instanceof Error ? e.message : String(e), lastErrorAt: now() })
      if (myGen === gen) setLoginState({ status: 'error' })
    })
    return { qr: loginState.qr, expiresInMs: LOGIN_TTL_MS }
  }

  async function loginPollFlow(myGen, base, initialQrcode) {
    let currentQr = initialQrcode
    let pollBase = base
    let refreshes = 0
    const deadline = now() + LOGIN_TTL_MS

    while (myGen === gen && now() < deadline) {
      await sleep(LOGIN_POLL_MS)
      if (myGen !== gen) return

      let status = ''
      let redirectHost = ''
      let confirmed = null
      try {
        const st = await getQrcodeStatus({ baseUrl: pollBase, qrcode: currentQr })
        status = String(st?.status || '')
        redirectHost = String(st?.redirect_host || '')
        confirmed = st
      } catch (e) {
        if (myGen !== gen) return
        // Client-side poll timeouts are control flow, not failures.
        if (!isAbortLike(e)) {
          store.writeState({ lastError: e instanceof Error ? e.message : String(e), lastErrorAt: now() })
        }
        continue
      }
      if (myGen !== gen) return

      if (status === 'wait' || status === 'scaned') {
        if (loginState && loginState.status !== status) setLoginState({ status })
        continue
      }
      if (status === 'scaned_but_redirect') {
        if (redirectHost) pollBase = normalizeBase(redirectHost)
        if (loginState && loginState.status !== status) setLoginState({ status })
        continue
      }
      if (status === 'expired') {
        if (refreshes >= LOGIN_REFRESH_MAX) {
          setLoginState({ status: 'expired' })
          return
        }
        refreshes++
        try {
          const fresh = await getBotQrcode({ baseUrl: base, localTokenList: [] })
          if (myGen !== gen) return // logged out / restarted while we awaited
          currentQr = String(fresh.qrcode || '')
          const content = String(fresh.qrcode_img_content || currentQr)
          setLoginState({
            status: 'wait',
            qrcode: currentQr,
            url: content,
            qr: qrMatrixText(content),
            expiresAt: now() + LOGIN_TTL_MS,
          })
        } catch (e) {
          store.writeState({ lastError: e instanceof Error ? e.message : String(e), lastErrorAt: now() })
        }
        continue
      }
      if (status === 'verify_code_blocked') {
        setLoginState({ status: 'error' })
        store.writeState({
          lastError: '登录被验证码拦截（verify_code_blocked），请在微信里按提示操作后重试',
          lastErrorAt: now(),
        })
        return
      }
      if (status === 'confirmed') {
        await finishLogin(myGen, confirmed, base)
        return
      }
      // Unknown status: keep waiting; the TTL bounds the loop.
    }
    if (myGen === gen && loginState) setLoginState({ status: 'expired' })
  }

  async function finishLogin(myGen, confirmed, base) {
    const acc = parseAccount(confirmed)
    const patch = pairingPatch(store.readConfig(), acc)
    if (Object.keys(patch).length > 0) store.writeConfig(patch)

    store.writeAccount({ accountId: acc.accountId, userId: acc.userId })
    store.writeState({ pausedUntil: 0, lastError: '' })
    // Keep the confirmed status but drop the QR payload: status() polls every 2s
    // and re-shipping the QR matrix would be dead weight.
    if (myGen === gen) setLoginState({ status: 'confirmed', qrcode: '', qr: null, url: '' })

    const after = store.readConfig()
    await notifyStart({ baseUrl: after.baseUrl, token: after.botToken, botAgent: after.botAgent || undefined }).catch((e) => {
      warn(`notifyStart failed: ${e instanceof Error ? e.message : String(e)}`)
    })
    await startPolling()
  }

  return { loginStart, stop, snapshot, loginActive, pairingPatch }
}

/** Long-poll client timeouts and stop-aborts are control flow, not errors. */
export function isAbortLike(e) {
  const name = e?.name || e?.constructor?.name || ''
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    e?.code === 'ABORT_ERR' ||
    e?.code === 'ETIMEDOUT' ||
    e?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    e?.code === 'UND_ERR_SOCKET'
  )
}
