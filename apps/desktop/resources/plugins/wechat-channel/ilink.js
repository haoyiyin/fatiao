// ilink.js — stateless iLink (WeChat bot) client.
//
// No module-level mutable state: the pack is imported by both the main backend
// and the pi-extension worker; each process gets its own module instance and
// they must not share anything mutable. Everything here is a pure request
// builder plus the shared http.js transport.
//
// Every JSON response is decoded through parseWeixinJson (uint64 ids kept as
// strings). API-level failures (ret / errcode != 0) throw an Error whose
// `code` carries the numeric iLink code so callers can branch on -14 / -2.

import { randomBytes } from 'node:crypto'
import {
  APP_ID,
  APP_CLIENT_VERSION,
  CDN_BASE_URL,
  EP_GET_BOT_QRCODE,
  EP_GET_CONFIG,
  EP_GET_QRCODE_STATUS,
  EP_GET_UPLOAD_URL,
  EP_GET_UPDATES,
  EP_NOTIFY_START,
  EP_NOTIFY_STOP,
  EP_SEND_MESSAGE,
  EP_SEND_TYPING,
  buildBaseInfo,
  buildHeaders,
  parseWeixinJson,
} from './protocol.js'
import { getBytes, getJson, postBytes, postJson } from './http.js'
import { aesEcbDecrypt, aesKeyFromApi } from './crypto.js'

function trimBase(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '')
}

function joinUrl(baseUrl, path) {
  return `${trimBase(baseUrl)}${path}`
}

function baseInfo(opts) {
  return buildBaseInfo({ botAgent: opts?.botAgent, channelVersion: opts?.channelVersion })
}

/** Headers used on GET requests (Content-Type / UIN / auth-type are POST-only). */
function getHeaders({ token } = {}) {
  const h = {
    'iLink-App-Id': APP_ID,
    'iLink-App-ClientVersion': String(APP_CLIENT_VERSION),
  }
  if (token) h.Authorization = `Bearer ${token}`
  return h
}

function num(v) {
  if (v === undefined || v === null) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * Throws when the payload carries a non-zero ret/errcode. The thrown Error has
 * `code` (the offending number), plus ret/errcode/errmsg for callers and logs.
 */
export function assertApiOk(json) {
  const ret = num(json?.ret)
  const errcode = num(json?.errcode)
  const badRet = ret !== null && ret !== 0
  const badCode = errcode !== null && errcode !== 0
  if (!badRet && !badCode) return json
  const code = badRet ? ret : errcode
  const err = new Error(json?.errmsg || `iLink api error ${code}`)
  err.code = code
  err.ret = ret
  err.errcode = errcode
  err.errmsg = json?.errmsg
  throw err
}

function decodeJson(res, op) {
  const text = typeof res.text === 'string' ? res.text : ''
  if (res.status >= 400) {
    const err = new Error(`iLink http ${res.status} (${op || '?'})`)
    err.code = res.status
    err.httpStatus = res.status
    err.op = op
    throw err
  }
  try {
    return assertApiOk(text.trim() ? parseWeixinJson(text) : {})
  } catch (e) {
    if (e && typeof e === 'object' && !e.op) e.op = op
    throw e
  }
}

function decodeBytes(res, what) {
  if (!res.ok || res.status >= 400) {
    const err = new Error(`${what} failed with http ${res.status}`)
    err.code = res.status
    err.httpStatus = res.status
    throw err
  }
  return res
}

/** Fetch-level failures carry no endpoint: stamp it so logs can name the call. */
function annotateOp(err, op) {
  if (err && typeof err === 'object' && !err.op) err.op = op
  return err
}

async function post(baseUrl, path, { token, uin, body, signal, timeoutMs }) {
  try {
    const res = await postJson({
      url: joinUrl(baseUrl, path),
      headers: buildHeaders({ token, uin }),
      body,
      signal,
      timeoutMs,
    })
    return decodeJson(res, path)
  } catch (e) {
    throw annotateOp(e, path)
  }
}

function newClientId() {
  return `wx_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`
}

function isTimeoutError(e) {
  const name = e?.name || e?.constructor?.name
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    e?.code === 'ABORT_ERR' ||
    e?.code === 'ETIMEDOUT' ||
    e?.code === 'UND_ERR_CONNECT_TIMEOUT'
  )
}

// ── Login / session ──

/** Requests a bot login QR code. `qrcode_img_content` is the scannable payload. */
export async function getBotQrcode({ baseUrl, botType = 3, localTokenList = [], ...opts }) {
  return post(baseUrl, `${EP_GET_BOT_QRCODE}?bot_type=${encodeURIComponent(botType)}`, {
    body: { local_token_list: Array.isArray(localTokenList) ? localTokenList : [], base_info: baseInfo(opts) },
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    uin: opts.uin,
  })
}

/** Polls QR scan state. A `confirmed` status carries bot_token / baseurl / ids. */
export async function getQrcodeStatus({ baseUrl, qrcode, verifyCode, ...opts }) {
  const qs = new URLSearchParams({ qrcode: String(qrcode ?? '') })
  if (verifyCode) qs.set('verify_code', String(verifyCode))
  try {
    const res = await getJson({
      url: joinUrl(baseUrl, `${EP_GET_QRCODE_STATUS}?${qs.toString()}`),
      headers: getHeaders({ token: opts.token }),
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    })
    return decodeJson(res, EP_GET_QRCODE_STATUS)
  } catch (e) {
    throw annotateOp(e, EP_GET_QRCODE_STATUS)
  }
}

/** Normalizes a `confirmed` status payload into the fields we persist. */
export function parseAccount(confirmed) {
  const c = confirmed || {}
  return {
    accountId: c.ilink_bot_id || '',
    token: c.bot_token || '',
    baseUrl: c.baseurl || '',
    userId: c.ilink_user_id || '',
  }
}

// ── Long poll ──

/**
 * One long-poll round. A client-side timeout is NOT an error: iLink holds the
 * connection for ~35s, so resolving an empty batch is the normal path and the
 * caller simply re-polls with the same cursor.
 */
export async function getUpdates({ baseUrl, token, syncBuf, timeoutMs = 35_000, ...opts }) {
  try {
    return await post(baseUrl, EP_GET_UPDATES, {
      token,
      uin: opts.uin,
      signal: opts.signal,
      timeoutMs: timeoutMs + 5_000,
      body: { get_updates_buf: syncBuf ?? '', base_info: baseInfo(opts) },
    })
  } catch (e) {
    // A caller-initiated abort is not a long-poll timeout: only a transport
    // timeout resolves the empty batch (the caller re-polls with the cursor).
    if (isTimeoutError(e) && !opts.signal?.aborted) {
      return { ret: 0, msgs: [], get_updates_buf: syncBuf ?? '' }
    }
    throw e
  }
}

// ── Outbound primitives ──

/** Sends one message envelope (one item list). `contextToken` enables replies. */
export async function sendMessage({ baseUrl, token, to, itemList, contextToken, clientId, ...opts }) {
  const msg = {
    from_user_id: '',
    to_user_id: String(to ?? ''),
    client_id: clientId || newClientId(),
    message_type: 2,
    message_state: 2,
    item_list: Array.isArray(itemList) ? itemList : [],
  }
  if (contextToken) msg.context_token = contextToken
  return post(baseUrl, EP_SEND_MESSAGE, {
    token,
    uin: opts.uin,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    body: { msg, base_info: baseInfo(opts) },
  })
}

/** Fetches the typing ticket (TTL 600s) for a peer. */
export async function getConfig({ baseUrl, token, ilinkUserId, contextToken, ...opts }) {
  const body = { ilink_user_id: String(ilinkUserId ?? ''), base_info: baseInfo(opts) }
  if (contextToken) body.context_token = contextToken
  return post(baseUrl, EP_GET_CONFIG, {
    token,
    uin: opts.uin,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    body,
  })
}

/** Sends a typing indicator. Best-effort; callers may ignore failures. */
export async function sendTyping({ baseUrl, token, ilinkUserId, typingTicket, status, ...opts }) {
  return post(baseUrl, EP_SEND_TYPING, {
    token,
    uin: opts.uin,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    body: {
      ilink_user_id: String(ilinkUserId ?? ''),
      typing_ticket: String(typingTicket ?? ''),
      status: Number(status) || 0,
      base_info: baseInfo(opts),
    },
  })
}

/** Requests an upload slot. Response carries `upload_full_url` or `upload_param`. */
export async function getUploadUrl({
  baseUrl,
  token,
  toUserId,
  mediaType,
  filekey,
  rawsize,
  rawfilemd5,
  filesize,
  aeskeyHex,
  ...opts
}) {
  return post(baseUrl, EP_GET_UPLOAD_URL, {
    token,
    uin: opts.uin,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    body: {
      filekey: String(filekey ?? ''),
      media_type: Number(mediaType) || 0,
      to_user_id: String(toUserId ?? ''),
      rawsize: Number(rawsize) || 0,
      rawfilemd5: String(rawfilemd5 ?? ''),
      filesize: Number(filesize) || 0,
      no_need_thumb: true,
      aeskey: String(aeskeyHex ?? ''),
      base_info: baseInfo(opts),
    },
  })
}

export async function notifyStart({ baseUrl, token, ...opts }) {
  return post(baseUrl, EP_NOTIFY_START, {
    token,
    uin: opts.uin,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    body: { base_info: baseInfo(opts) },
  })
}

export async function notifyStop({ baseUrl, token, ...opts }) {
  return post(baseUrl, EP_NOTIFY_STOP, {
    token,
    uin: opts.uin,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    body: { base_info: baseInfo(opts) },
  })
}

// ── CDN (media) ──

function cdnUrl(base, path, params) {
  const root = String(base || CDN_BASE_URL).replace(/\/+$/, '')
  const qs = new URLSearchParams(params)
  return `${root}${path}?${qs.toString()}`
}

/**
 * Uploads AES ciphertext to the CDN. The server hands back the encrypted query
 * param in the `x-encrypted-param` response header; it is required.
 */
export async function cdnUpload({ cdnBaseUrl, uploadFullUrl, uploadParam, filekey, ciphertext, ...opts }) {
  const url =
    uploadFullUrl && String(uploadFullUrl).length
      ? String(uploadFullUrl)
      : cdnUrl(cdnBaseUrl, '/upload', { encrypted_query_param: String(uploadParam ?? ''), filekey: String(filekey ?? '') })
  const res = await postBytes({
    url,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: ciphertext,
    signal: opts.signal,
    // Media uploads are slow on purpose (a 25 MB file over a home uplink takes
    // minutes); the 30s JSON default would abort them mid-flight.
    timeoutMs: opts.timeoutMs ?? 300_000,
  })
  decodeBytes(res, 'cdn upload')
  const param = res.headers['x-encrypted-param']
  if (!param) {
    const err = new Error('cdn upload response missing x-encrypted-param header')
    err.code = 'E_CDN_UPLOAD_NO_PARAM'
    throw err
  }
  return param
}

/** Downloads encrypted CDN bytes. */
export async function cdnDownload({ cdnBaseUrl, encryptedQueryParam, fullUrl, ...opts }) {
  // `full_url` comes from the inbound message and is attacker-controlled: honor
  // it only when it points at the CDN we expect, otherwise rebuild from the
  // encrypted parameter (blind SSRF guard).
  let safeFullUrl = ''
  if (fullUrl && String(fullUrl).length) {
    try {
      const candidate = new URL(String(fullUrl))
      const expected = new URL(String(cdnBaseUrl))
      if (candidate.origin === expected.origin) safeFullUrl = candidate.toString()
      else console.warn('[wechat] ignoring media full_url outside the CDN origin')
    } catch {
      console.warn('[wechat] ignoring unparseable media full_url')
    }
  }
  const url =
    safeFullUrl || cdnUrl(cdnBaseUrl, '/download', { encrypted_query_param: String(encryptedQueryParam ?? '') })
  let res
  try {
    res = await getBytes({ url, signal: opts.signal, timeoutMs: opts.timeoutMs ?? 300_000, maxBytes: opts.maxBytes })
  } catch (e) {
    throw annotateOp(e, 'cdn download')
  }
  return decodeBytes(res, 'cdn download').body
}

function mediaKeyFrom(media) {
  if (media?.media?.aes_key) return aesKeyFromApi(media.media.aes_key)
  if (media?.aes_key) return aesKeyFromApi(media.aes_key)
  if (media?.aeskey) return Buffer.from(String(media.aeskey), 'hex')
  if (media?.media?.aeskey) return Buffer.from(String(media.media.aeskey), 'hex')
  const err = new Error('media payload has no aes key')
  err.code = 'E_MEDIA_NO_KEY'
  throw err
}

function mediaParamFrom(media) {
  return (
    media?.media?.encrypt_query_param ||
    media?.encrypt_query_param ||
    media?.encryptedQueryParam ||
    ''
  )
}

/** Downloads and decrypts an inbound media item. Handles both key encodings. */
export async function downloadAndDecryptMedia({ cdnBaseUrl, media, ...opts }) {
  const key = mediaKeyFrom(media)
  const raw = await cdnDownload({
    cdnBaseUrl,
    encryptedQueryParam: mediaParamFrom(media),
    fullUrl: media?.full_url || media?.media?.full_url || opts.fullUrl,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
  })
  return aesEcbDecrypt(raw, key)
}
