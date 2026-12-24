// pair.js — 扫码绑定 (scan-to-bind) protocol for the QQ open platform.
//
// Instead of hand-copying AppID/AppSecret, the user scans a QR code with phone
// QQ; Tencent's bind service hands back the brand-new bot's credentials.
//
// Source (re-verified 2026-09-29 against Tencent's own published client, not a
// blog post): package `@tencent-connect/qqbot-connector@1.2.0`
//   https://www.npmjs.com/package/@tencent-connect/qqbot-connector
//   https://registry.npmjs.org/@tencent-connect/qqbot-connector/-/qqbot-connector-1.2.0.tgz
//   (file `package/dist/esm/qqbot-session.js` — `generateBindKey`,
//    `createBindTask`, `pollBindResult`, `buildConnectUrl`, `decryptSecret`)
//   sha1 feb8552d028193cb73608b19cd63a26f954356a1
// Protocol summary implemented below:
//   1. key = randomBytes(32).toString("base64")
//   2. POST https://q.qq.com/lite/create_bind_task   {key}      → {retcode, data:{task_id}}
//   3. QR  = https://q.qq.com/qqbot/openclaw/connect.html?task_id=<id>&source=fatiao&_wv=2
//   4. POST https://q.qq.com/lite/poll_bind_result   {task_id}  → {retcode,
//        data:{status, bot_appid, bot_encrypt_secret, user_openid}}
//        status: 0 NONE · 1 PENDING · 2 COMPLETED · 3 EXPIRED
//   5. AppSecret = AES-256-GCM decrypt of base64(bot_encrypt_secret) with
//        key = base64(key); blob layout = [12-byte IV][ciphertext][16-byte tag]
//
// No module-level mutable state (this file may be imported by the backend and,
// through the extension, in a sandbox worker). The network goes through
// http.js, so `setFetchForTest` (below) is the only seam a selfcheck needs.

import { createDecipheriv, randomBytes } from 'node:crypto'

import { postJson, setTransportForTest } from './http.js'

/** One transport for the whole pack: the selfcheck seam lives in http.js. */
export { setTransportForTest as setFetchForTest } from './http.js'

export const PAIR_HOST = 'https://q.qq.com'
export const EP_CREATE_BIND_TASK = '/lite/create_bind_task'
export const EP_POLL_BIND_RESULT = '/lite/poll_bind_result'
export const CONNECT_URL_BASE = 'https://q.qq.com/qqbot/openclaw/connect.html'

/** Shown on the QQ connect page as the requesting client. */
export const PAIR_SOURCE = 'fatiao'

/** Fast poll cadence so scan completion is detected promptly. */
export const PAIR_POLL_MS = 1000
/** Network hiccups must not invalidate a scanned QR: back off, capped. */
export const PAIR_BACKOFF_MAX_MS = 30_000
/** Local safety cap; the server also expires tasks on its own. */
export const PAIR_TTL_MS = 5 * 60 * 1000
export const PAIR_TIMEOUT_MS = 10_000

export const BindStatus = Object.freeze({ NONE: 0, PENDING: 1, COMPLETED: 2, EXPIRED: 3 })
const STATUS_NAME = Object.freeze(['NONE', 'PENDING', 'COMPLETED', 'EXPIRED'])

function pairError(message) {
  return new Error(`QQ 扫码绑定失败：${message}`)
}

function abortError() {
  const err = new Error('已取消扫码绑定')
  err.name = 'AbortError'
  return err
}

function isAbort(e) {
  return e?.name === 'AbortError'
}

/** A protocol error carries the platform retcode; the poll loop must NOT retry it. */
function isProtocolError(e) {
  return Number.isFinite(Number(e?.retcode))
}

/** Rejects with an AbortError as soon as `signal` aborts (or immediately if already aborted). */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** 32 random bytes, base64 — the AES-256 key for this bind task. */
export function generateBindKey() {
  return randomBytes(32).toString('base64')
}

/** The QR payload. Same shape (and param order) as Tencent's buildConnectUrl. */
export function buildConnectUrl(taskId, source = PAIR_SOURCE) {
  const id = encodeURIComponent(String(taskId ?? ''))
  const src = encodeURIComponent(String(source ?? ''))
  return `${CONNECT_URL_BASE}?task_id=${id}&source=${src}&_wv=2`
}

/**
 * Decrypts `bot_encrypt_secret` with the bind key.
 * Layout (Tencent's decryptSecret): base64 blob = [12-byte IV][ciphertext][16-byte GCM tag].
 */
export function decryptSecret(encryptSecret, key) {
  const keyBytes = Buffer.from(String(key ?? ''), 'base64')
  if (keyBytes.length !== 32) throw pairError('绑定密钥不是 32 字节')
  const blob = Buffer.from(String(encryptSecret ?? ''), 'base64')
  if (blob.length <= 12 + 16) throw pairError('加密凭据长度不合法')
  const iv = blob.subarray(0, 12)
  const tag = blob.subarray(blob.length - 16)
  const data = blob.subarray(12, blob.length - 16)
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyBytes, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    // Never echo the ciphertext: it is a credential.
    throw pairError('凭据解密失败（扫码数据已损坏，请重新扫码）')
  }
}

function retcodeError(json, what) {
  const retcode = Number(json?.retcode)
  const msg = String(json?.msg ?? json?.message ?? '').trim()
  const err = pairError(`${what} [retcode ${retcode}]${msg ? `：${msg}` : ''}`)
  err.retcode = retcode
  return err
}

function jsonHeaders() {
  return { 'Content-Type': 'application/json', Accept: 'application/json' }
}

/** Step 2: asks the platform for a bind task; returns its id. */
export async function createBindTask({ key, host = PAIR_HOST, signal, timeoutMs = PAIR_TIMEOUT_MS } = {}) {
  const res = await postJson({
    url: `${host}${EP_CREATE_BIND_TASK}`,
    headers: jsonHeaders(),
    body: { key },
    timeoutMs,
    signal,
  })
  if (res.ok === false || !res.json) throw pairError(`创建绑定任务请求失败（HTTP ${res.status}）`)
  if (Number(res.json.retcode) !== 0) throw retcodeError(res.json, '创建绑定任务失败')
  const taskId = String(res.json?.data?.task_id ?? '')
  if (!taskId) throw pairError('绑定接口没有返回 task_id')
  return { taskId }
}

/** Step 4 (one round): reads the current bind status. */
export async function pollBindResult({ taskId, host = PAIR_HOST, signal, timeoutMs = PAIR_TIMEOUT_MS } = {}) {
  const res = await postJson({
    url: `${host}${EP_POLL_BIND_RESULT}`,
    headers: jsonHeaders(),
    body: { task_id: taskId },
    timeoutMs,
    signal,
  })
  if (res.ok === false || !res.json) throw pairError(`查询绑定结果请求失败（HTTP ${res.status}）`)
  if (Number(res.json.retcode) !== 0) throw retcodeError(res.json, '查询绑定结果失败')
  const data = res.json.data && typeof res.json.data === 'object' ? res.json.data : {}
  const status = STATUS_NAME[Number(data.status)] || 'NONE'
  return {
    status,
    appId: String(data.bot_appid ?? ''),
    encryptSecret: String(data.bot_encrypt_secret ?? ''),
    userOpenid: String(data.user_openid ?? ''),
  }
}

export function nextBackoff(ms, cap = PAIR_BACKOFF_MAX_MS) {
  const base = Number.isFinite(ms) && ms > 0 ? ms : PAIR_POLL_MS
  return Math.min(base * 2, cap)
}

/**
 * Polls until the QR is scanned, expires or the caller aborts.
 *
 * Real statuses are reported through `onStatus` ('NONE' | 'PENDING'). Transport
 * failures (timeout / socket / HTTP) back off and retry — the phone may already
 * be scanning, so a hiccup must not kill the flow. A platform retcode is fatal
 * (bad task id / revoked key) and is thrown.
 *
 * Resolves `{outcome:'scanned', appId, appSecret, userOpenid}` or
 * `{outcome:'expired'}`; rejects with an AbortError when cancelled.
 */
export async function waitForBind({
  taskId,
  key,
  signal,
  pollMs = PAIR_POLL_MS,
  maxWaitMs = PAIR_TTL_MS,
  onStatus,
  host = PAIR_HOST,
  timeoutMs = PAIR_TIMEOUT_MS,
} = {}) {
  const baseWait = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : PAIR_POLL_MS
  const deadline = Date.now() + (Number.isFinite(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : PAIR_TTL_MS)
  let backoff = baseWait
  for (;;) {
    if (signal?.aborted) throw abortError()
    let result
    try {
      result = await pollBindResult({ taskId, host, signal, timeoutMs })
    } catch (e) {
      if (isAbort(e) || signal?.aborted) throw abortError()
      if (isProtocolError(e)) throw e
      await sleep(backoff, signal)
      backoff = nextBackoff(backoff)
      continue
    }
    backoff = baseWait
    if (result.status === 'COMPLETED') {
      const appSecret = decryptSecret(result.encryptSecret, key)
      return { outcome: 'scanned', appId: result.appId, appSecret, userOpenid: result.userOpenid }
    }
    if (result.status === 'EXPIRED') return { outcome: 'expired' }
    onStatus?.(result.status)
    if (Date.now() >= deadline) return { outcome: 'expired' }
    await sleep(baseWait, signal)
  }
}
