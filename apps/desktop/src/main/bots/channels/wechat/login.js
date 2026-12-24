// login.js — the QR login state machine for the WeChat (iLink) channel.
//
// ONE flow instance PER ACCOUNT (index.js builds one per account record): the
// flow's generation counter and live snapshot are closures, and its persistence
// is the ACCOUNT's own `state.json.qr` + `config.json`. Two concurrent
// `loginStart()` calls for two different accounts therefore cannot clobber each
// other's QR (the old single flow wrote one shared state.json.qr).
//
// Pairing is the whole setup: scan the QR with the WeChat account that should
// become the bot, and the flow records token/accountId/baseUrl into THAT
// account's config.json and flips the account record ON via the injected
// `onPaired` callback.
//
// The state machine is injected with its I/O (store, senders, startPolling), so
// it stays unit-testable without a transport — the fake server lives in the
// selfcheck's `setTransportForTest`.

import { ILINK_BASE_URL } from './protocol.js'
import { getBotQrcode, getQrcodeStatus, notifyStart, parseAccount } from './ilink.js'
import { qrMatrixText } from '../qr.js'

export const LOGIN_TTL_MS = 300_000
export const LOGIN_POLL_MS = 1_000
export const LOGIN_REFRESH_MAX = 3

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Validate a login URL with `new URL` and require the https: scheme before it
 * is stored or handed to shell.openExternal. Non-https schemes (file:, smb:,
 * javascript:, http:, custom schemes) throw a structured error instead.
 */
export function assertSafeLoginUrl(raw, label = '登录链接') {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) {
    const err = new Error(`${label}为空`)
    err.code = 'E_WECHAT_LOGIN_URL_MISSING'
    throw err
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    const err = new Error(`${label}不是有效的 URL`)
    err.code = 'E_WECHAT_LOGIN_URL_INVALID'
    throw err
  }
  if (parsed.protocol !== 'https:') {
    const err = new Error(`${label}必须使用 https: 协议（拒绝 ${parsed.protocol || '未知协议'}）`)
    err.code = 'E_WECHAT_LOGIN_URL_SCHEME'
    err.scheme = parsed.protocol
    throw err
  }
  return value
}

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
 * Pairing is the whole setup: record the WeChat account that scanned the QR,
 * switch to allowlist-only and turn the channel on — but never overwrite an
 * allowlist the user already curated nor the policy they already picked.
 *
 * `enabled` in the result is CHANNEL-level (the caller routes it to
 * config.json); every other key is ACCOUNT-level (accounts/<id>/config.json).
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
    // Only the FIRST pairing forces allowlist-only; an existing account keeps the
    // policy the user picked (e.g. open) across re-pairs.
    if (!cfg.accountId) patch.dmPolicy = 'allowlist'
  }
  return patch
}

/**
 * @param deps {{
 *   store: object,                          // channel store
 *   botId: string,                          // the account this flow signs in
 *   startPolling: (botId: string) => Promise<any>,  // kicked after a confirmed pairing
 *   onPaired?: (botId: string, acc: object) => void, // enable record / patch accountId
 *   ownerOfIdentity?: (identity: { userId: string, accountId: string }, draftBotId: string) => string,
 *     // DEDUPE: the id of an EXISTING record that already owns this WeChat
 *     // ACCOUNT identity, or '' (mapped to index.js's record lookup). The STABLE
 *     // key is `userId` (`ilink_user_id`); `accountId` (`ilink_bot_id`) is a
 *     // per-login bot id kept only as a secondary match.
 *   onAdopted?: (draftBotId: string, existingBotId: string, acc: object) => void,
 *     // index.js owns the I/O of an adoption: move the credential onto the
 *     // existing record and retire this draft (record + store dir)
 *   log?: (message: string) => void,
 *   warn?: (message: string) => void,
 *   getTicker?: () => Date,                 // test seam
 * }}
 */
export function createLoginFlow(deps) {
  const { store, startPolling } = deps
  const botId = String(deps.botId || '')
  const warn = deps.warn ?? (() => {})
  const onPaired = typeof deps.onPaired === 'function' ? deps.onPaired : () => {}
  // Identity dedupe: pairing the SAME WeChat account again must never allocate a
  // second record — it hands the existing id back so the create flow adopts it.
  // The scrutinee is the scanned ACCOUNT identity ({ userId, accountId }), not a
  // bare accountId: `ilink_bot_id` changes on every login, `ilink_user_id` does not.
  const ownerOfIdentity = typeof deps.ownerOfIdentity === 'function' ? deps.ownerOfIdentity : () => ''
  const onAdopted = typeof deps.onAdopted === 'function' ? deps.onAdopted : () => {}
  const onPhaseChange = typeof deps.onPhaseChange === 'function' ? deps.onPhaseChange : () => {}
  const now = deps.getTicker ?? Date.now

  let gen = 0
  let loginState = null // { qrcode, url, status, startedAt, expiresAt, qr }

  function loginActive() {
    if (!loginState) return false
    return loginState.status === 'wait' || loginState.status === 'scaned' || loginState.status === 'scaned_but_redirect'
  }

  function setLoginState(patch) {
    const prevStatus = loginState?.status
    loginState = { ...loginState, ...patch }
    store.writeAccountState(botId, { qr: loginState })
    if (loginState?.status && loginState.status !== prevStatus) {
      try {
        onPhaseChange(botId, loginState.status)
      } catch {
        /* diagnostics only — a listener failure must never break a login */
      }
    }
  }

  function stop() {
    gen++
    loginState = null
    store.writeAccountState(botId, { qr: null })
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
          url: loginState.url,
        }
      : null
  }

  async function loginStart() {
    stop()
    // Capture the generation BEFORE any await: an overlapping second loginStart
    // bumps `gen` synchronously, and a late capture would adopt the new one —
    // leaving two flows racing to write config and call notifyStart.
    const myGen = gen
    const cfg = store.readAccountConfig(botId)
    const base = cfg.baseUrl || ILINK_BASE_URL
    const qr = await getBotQrcode({ baseUrl: base, localTokenList: [] })
    const content = String(qr.qrcode_img_content || qr.qrcode || '')
    if (!content) throw new Error('登录接口没有返回二维码内容')
    if (myGen !== gen) return snapshot() // superseded while awaiting
    const safeUrl = assertSafeLoginUrl(content)
    const qrcode = String(qr.qrcode || '')
    loginState = {
      qrcode,
      url: safeUrl,
      status: 'wait',
      startedAt: now(),
      expiresAt: now() + LOGIN_TTL_MS,
      qr: qrMatrixText(content),
    }
    store.writeAccountState(botId, { qr: loginState })
    void loginPollFlow(myGen, base, qrcode).catch((e) => {
      store.writeAccountState(botId, { lastError: e instanceof Error ? e.message : String(e), lastErrorAt: now() })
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
      const t0 = now()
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
        // Client-side poll timeouts are control flow, not failures. Back off a
        // full cadence so an error loop can never spin hot.
        if (!isAbortLike(e)) {
          store.writeAccountState(botId, { lastError: e instanceof Error ? e.message : String(e), lastErrorAt: now() })
        }
        await sleep(LOGIN_POLL_MS)
        continue
      }
      const elapsed = now() - t0
      if (myGen !== gen) return

      if (status === 'scaned') {
        if (loginState && loginState.status !== status) setLoginState({ status })
        // Confirmation is imminent: long-poll the next round immediately.
        continue
      }
      if (status === 'wait') {
        if (loginState && loginState.status !== status) setLoginState({ status })
        // A real long-poll already held the request; only pace an instant reply.
        if (elapsed < 300) await sleep(300 - elapsed)
        continue
      }
      if (status === 'scaned_but_redirect') {
        if (redirectHost) pollBase = normalizeBase(redirectHost)
        if (loginState && loginState.status !== status) setLoginState({ status })
        // Continue immediately on the confirmed redirect host.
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
          const safeUrl = assertSafeLoginUrl(content)
          setLoginState({
            status: 'wait',
            qrcode: currentQr,
            url: safeUrl,
            qr: qrMatrixText(content),
            expiresAt: now() + LOGIN_TTL_MS,
          })
        } catch (e) {
          store.writeAccountState(botId, { lastError: e instanceof Error ? e.message : String(e), lastErrorAt: now() })
        }
        continue
      }
      if (status === 'verify_code_blocked') {
        setLoginState({ status: 'error' })
        store.writeAccountState(botId, {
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
      if (elapsed < LOGIN_POLL_MS) await sleep(LOGIN_POLL_MS - elapsed)
    }
    if (myGen === gen && loginState) setLoginState({ status: 'expired' })
  }

  async function finishLogin(myGen, confirmed, base) {
    const acc = parseAccount(confirmed)
    // DEDUPE BY ACCOUNT IDENTITY (frozen): this WeChat account may already own a
    // record (paired by an older agent). The STABLE identity is `userId`
    // (`ilink_user_id`, constant across re-logins); `accountId` (`ilink_bot_id`)
    // is minted fresh on every login and only kept as a secondary match. Never
    // write a second record — write into the EXISTING one and hand its id back,
    // so the create flow adopts it and `bind()` moves the account off its
    // previous owner (old agent goes offline).
    const owner = String(ownerOfIdentity({ userId: acc.userId, accountId: acc.accountId }, botId) || '')
    if (owner && owner !== botId) {
      // Retire this draft flow; index.js's onAdopted moves the credential and
      // deletes the draft record + its private store dir.
      if (myGen === gen) loginState = null
      onAdopted(botId, owner, acc)
      return { adoptedBotId: owner }
    }
    const patch = pairingPatch(store.readAccountConfig(botId), acc)
    // `enabled` is channel-level in the multi-account layout: pairing the first
    // account is the explicit opt-in that turns the channel on.
    const channelEnabled = patch.enabled === true
    delete patch.enabled
    if (Object.keys(patch).length > 0) store.writeAccountConfig(botId, patch)

    store.writeAccount(botId, { accountId: acc.accountId, userId: acc.userId })
    store.writeAccountState(botId, { pausedUntil: 0, lastError: '' })
    if (channelEnabled && store.readConfig().enabled !== true) store.writeConfig({ enabled: true })
    // Keep the confirmed status but drop the QR payload: status() polls every 2s
    // and re-shipping the QR matrix would be dead weight.
    if (myGen === gen) setLoginState({ status: 'confirmed', qrcode: '', qr: null, url: '' })

    onPaired(botId, acc)

    const after = store.readAccountConfig(botId)
    const botAgent = store.readConfig().botAgent
    // Do not block the confirmed callback on the remote notifyStart handshake:
    // polling can begin immediately while this settles in the background.
    void notifyStart({ baseUrl: after.baseUrl, token: after.botToken, botAgent: botAgent || undefined }).catch((e) => {
      warn(`notifyStart failed: ${e instanceof Error ? e.message : String(e)}`)
    })
    await startPolling(botId)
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
