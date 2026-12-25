// openapi.js — QQ OpenAPI client: access token, messages, media upload, download.
//
// Stateless except for ONE rebuildable cache: the per-appId access token (pure
// memoization of a documented 7200s credential — the module is imported by both
// the backend and the extension, and each instance may keep its own copy).
//
// Every request goes through http.js, which owns the injectable transport, so
// the selfchecks replace the network with a fake and nothing here ever touches
// the real API. `setFetchForTest` is re-exported from http.js to keep a single
// seam (the plan names it after this module).
//
// Sources:
//   https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/api-use.html
//   https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_files.post.html
//   https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_id_upload_prepare.post.html
//   https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_id_upload_part_finish.post.html

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

import { getBytes, getJson, postJson, putBytes, setTransportForTest } from './http.js'
import {
  BASE64_UPLOAD_MAX_BYTES,
  CHUNKED_THRESHOLD_BYTES,
  DEFAULT_BLOCK_SIZE,
  EP_GATEWAY,
  EP_TOKEN,
  ERR_MEDIA_TOO_LARGE,
  FILE_TYPE_FILE,
  INPUT_NOTIFY_SECONDS,
  MD5_10M_BYTES,
  MSG_INPUT_NOTIFY,
  QQ_DEFAULT_BASE_URL,
  UPLOAD_HARD_MAX_BYTES,
  mediaPath,
  messagePath,
  uploadPartFinishPath,
  uploadPreparePath,
} from './protocol.js'

export { setTransportForTest as setFetchForTest } from './http.js'

export const USER_AGENT_DEFAULT = 'Fatiao-QQ-Channel/0.1.0'

// ── errors ──

/** Builds the single error shape every caller classifies with protocol.classifyError. */
export function qqError(message, { status, bizCode, path } = {}) {
  const err = new Error(message)
  if (Number.isFinite(Number(status))) err.status = Number(status)
  if (Number.isFinite(Number(bizCode))) err.bizCode = Number(bizCode)
  if (path) err.path = String(path)
  return err
}

/** ApiError text with the failing endpoint appended (logs must be actionable). */
export function describeApiError(e) {
  const base = e instanceof Error ? e.message : String(e)
  const path = e && typeof e === 'object' ? e.path : undefined
  return path && !base.includes(String(path)) ? `${base} (${path})` : base
}

function baseOf(baseUrl) {
  const s = String(baseUrl || '').trim()
  if (!s) return QQ_DEFAULT_BASE_URL
  return /^https?:\/\//i.test(s) ? s.replace(/\/+$/, '') : `https://${s.replace(/\/+$/, '')}`
}

function authHeaders(token, botAgent) {
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': String(botAgent || '').trim() || USER_AGENT_DEFAULT,
  }
  // The access-token request carries NO Authorization header (docs show only
  // Content-Type; Tencent's own client does not send one either) — an empty
  // `QQBot ` value is not ours to send.
  const bearer = String(token || '').trim()
  if (bearer) headers.Authorization = `QQBot ${bearer}`
  return headers
}

/**
 * One JSON request. Success bodies have no `code` (or `code: 0`); failures come
 * back as `{code, message}` — sometimes with HTTP 200 — so the business code is
 * checked on every response, not just on !ok.
 */
async function requestJson({ baseUrl, token, botAgent, method = 'POST', path, body, timeoutMs, signal, upload = false }) {
  const url = `${baseOf(baseUrl)}${path}`
  const opts = {
    url,
    headers: authHeaders(token, botAgent),
    signal,
    timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : upload ? 120_000 : 30_000,
  }
  const res = method === 'GET'
    ? await getJson(opts)
    : await postJson({ ...opts, body: body ?? {} })
  const json = res.json
  if (res.ok === false || (json && typeof json.code === 'number' && json.code !== 0)) {
    const bizCode = json && typeof json.code === 'number' ? json.code : undefined
    const message = (json && (json.message || json.msg)) || res.text || `HTTP ${res.status}`
    throw qqError(`QQ API error${bizCode !== undefined ? ` [${bizCode}]` : ''}: ${String(message).slice(0, 300)}`, {
      status: res.status,
      bizCode,
      path,
    })
  }
  if (!json || typeof json !== 'object') {
    throw qqError(`QQ API returned a non-JSON body (${path})`, { status: res.status, path })
  }
  return json
}

// ── access token ──

const tokenCache = new Map() // `${appId}:${secretHash}` → { token, expiresAt }
const tokenInflight = new Map() // `${appId}:${secretHash}` → Promise<string>
/** Refresh this long before expiry, capped at a third of the remaining life. */
const REFRESH_AHEAD_MS = 5 * 60 * 1000

function secretHashOf(appSecret) {
  return createHash('sha256').update(String(appSecret || '')).digest('hex').slice(0, 12)
}

function tokenCacheKey(appId, appSecret) {
  return `${String(appId || '').trim()}:${secretHashOf(appSecret)}`
}

/**
 * Drops cached tokens for one appId (ALL secrets: keys are `appId:secretHash`,
 * and a legacy bare `appId` key is matched too), or the whole cache when no
 * appId is given. An old secret can never serve or share a token with a new one.
 */
export function clearTokenCache(appId) {
  const id = String(appId || '').trim()
  if (!id) {
    tokenCache.clear()
    tokenInflight.clear()
    return
  }
  for (const key of [...tokenCache.keys()]) {
    if (key === id || key.startsWith(`${id}:`)) tokenCache.delete(key)
  }
  for (const key of [...tokenInflight.keys()]) {
    if (key === id || key.startsWith(`${id}:`)) tokenInflight.delete(key)
  }
}

/** Current cache entry, for status display only — never log the token itself. */
export function tokenStatus(appId) {
  const id = String(appId || '').trim()
  for (const [key, entry] of tokenCache) {
    if (key === id || key.startsWith(`${id}:`)) return { cached: true, expiresAt: entry.expiresAt }
  }
  return { cached: false, expiresAt: 0 }
}

/**
 * Returns a usable access token, refreshing it when it is within 5 minutes of
 * expiry. Concurrent callers share one in-flight request (single-flight).
 */
export async function getAccessToken({ baseUrl, appId, appSecret, botAgent, signal, timeoutMs } = {}) {
  const id = String(appId || '').trim()
  if (!id) throw qqError('缺少 AppID')
  const secret = String(appSecret || '')
  if (!secret) throw qqError('缺少 AppSecret')
  const key = tokenCacheKey(id, secret)
  const cached = tokenCache.get(key)
  if (cached) {
    const remaining = cached.expiresAt - Date.now()
    if (remaining > Math.min(REFRESH_AHEAD_MS, Math.floor(remaining / 3))) return cached.token
  }
  const pending = tokenInflight.get(key)
  if (pending) return pending
  const p = (async () => {
    try {
      const json = await requestJson({
        baseUrl,
        token: '',
        botAgent,
        method: 'POST',
        path: EP_TOKEN,
        body: { appId: id, clientSecret: secret },
        timeoutMs,
        signal,
      })
      const token = String(json.access_token || '')
      if (!token) throw qqError('token 接口没有返回 access_token')
      const expiresIn = Number(json.expires_in)
      const ttl = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 7200
      tokenCache.set(key, { token, expiresAt: Date.now() + ttl * 1000 })
      return token
    } finally {
      tokenInflight.delete(key)
    }
  })()
  tokenInflight.set(key, p)
  return p
}

/** GET /gateway → the WSS url. Rate-limited to 2 QPM: callers must cache it. */
export async function getGatewayUrl({ baseUrl, token, botAgent, signal }) {
  const json = await requestJson({ baseUrl, token, botAgent, method: 'GET', path: EP_GATEWAY, signal })
  return String(json.url || '')
}

// ── messages ──

/** POSTs one message body to the c2c or group endpoint. */
export async function postMessage({ baseUrl, token, scope, peer, body, botAgent, signal }) {
  return requestJson({ baseUrl, token, botAgent, method: 'POST', path: messagePath(scope, peer), body, signal })
}

/** "typing…" in the QQ client. C2C only — groups have no input_notify. */
export async function sendInputNotify({ baseUrl, token, peer, seconds, botAgent, signal }) {
  return requestJson({
    baseUrl,
    token,
    botAgent,
    method: 'POST',
    path: messagePath('c2c', peer),
    body: {
      msg_type: MSG_INPUT_NOTIFY,
      input_notify: { input_type: 1, input_second: clampInputSeconds(seconds) },
      msg_seq: 1,
    },
    signal,
  })
}

function clampInputSeconds(seconds) {
  const n = Number(seconds)
  if (!Number.isFinite(n) || n <= 0) return INPUT_NOTIFY_SECONDS
  return Math.min(INPUT_NOTIFY_SECONDS, Math.max(1, Math.trunc(n)))
}

// ── media ──

/** md5 / sha1 of the whole file plus md5 of the first 10_002_432 bytes. */
export function mediaHashes(buffer) {
  const md5 = createHash('md5').update(buffer).digest('hex')
  const sha1 = createHash('sha1').update(buffer).digest('hex')
  const md5_10m = buffer.length > MD5_10M_BYTES
    ? createHash('md5').update(buffer.subarray(0, MD5_10M_BYTES)).digest('hex')
    : md5
  return { md5, sha1, md5_10m }
}

/**
 * Splits a buffer into upload parts. The server sends `parts[]` with indexes;
 * the docs show them 0-based while Tencent's client computes each offset as
 * `(index - 1) * block_size`. This implementation is indifferent: parts are
 * sorted by index and laid out sequentially from 0, and the server's own index
 * is echoed back in `upload_part_finish`.
 * TODO(verify): confirm on a live bot that the parts arrive unwrapped (a wrong
 * offset would corrupt only files above the 5 MB threshold, so the selfcheck
 * pins the byte layout it computes).
 */
export function planParts(parts, fallbackBlockSize) {
  const list = Array.isArray(parts) ? parts.filter((p) => p && Number.isFinite(Number(p.index))) : []
  const sorted = list.slice().sort((a, b) => Number(a.index) - Number(b.index))
  let offset = 0
  const out = []
  for (const p of sorted) {
    const size = Number(p.block_size) > 0 ? Number(p.block_size) : Number(fallbackBlockSize) || DEFAULT_BLOCK_SIZE
    out.push({ index: Number(p.index), presignedUrl: String(p.presigned_url || ''), size, offset })
    offset += size
  }
  return out
}

/**
 * Uploads a local file for a c2c/group target and returns `{ fileInfo, ttl }`.
 *
 * Two paths, both documented:
 *   • ≤ 5 MB (Tencent's LARGE_FILE_THRESHOLD) → one-shot `file_data` base64.
 *   • larger → chunked: upload_prepare → PUT each part → upload_part_finish →
 *     POST /files with `upload_id`.
 * TODO(verify): the docs' complete-upload example also sends file_type /
 * file_name (Tencent's client sends only `upload_id`) — confirm on a live bot
 * with a >5 MB file that the extra fields are accepted, and drop them here if
 * the platform refuses them.
 * `file_info` expires (ttl, typically 300s), so the caller must send the media
 * message right after uploading.
 */
export async function uploadFile({
  baseUrl,
  token,
  scope,
  peer,
  filePath,
  buffer,
  fileName,
  fileType,
  maxBytes,
  botAgent,
  signal,
  log,
}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : filePath ? readFileSync(filePath) : null
  if (!buf) throw qqError('uploadFile: filePath or buffer is required')
  const name = String(fileName || (filePath ? basename(filePath) : 'file'))
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : UPLOAD_HARD_MAX_BYTES
  if (buf.length > limit) {
    const err = qqError(`文件超过上限（${buf.length} bytes > ${limit} bytes）`)
    err.code = ERR_MEDIA_TOO_LARGE
    throw err
  }
  if (buf.length > UPLOAD_HARD_MAX_BYTES) {
    const err = qqError(`文件超过 QQ 平台单文件上限（${UPLOAD_HARD_MAX_BYTES} bytes）`)
    err.code = ERR_MEDIA_TOO_LARGE
    throw err
  }
  const type = Number(fileType) || FILE_TYPE_FILE
  if (buf.length <= CHUNKED_THRESHOLD_BYTES) {
    return uploadOneShot({ baseUrl, token, scope, peer, buf, name, fileType: type, botAgent, signal, log })
  }
  return uploadChunked({ baseUrl, token, scope, peer, buf, name, fileType: type, botAgent, signal, log })
}

async function uploadOneShot({ baseUrl, token, scope, peer, buf, name, fileType, botAgent, signal }) {
  const body = {
    file_type: fileType,
    srv_send_msg: false,
    file_data: buf.toString('base64'),
    ...(name ? { file_name: name } : {}),
  }
  const json = await requestJson({
    baseUrl,
    token,
    botAgent,
    method: 'POST',
    path: mediaPath(scope, peer),
    body,
    upload: true,
    signal,
  })
  return { fileInfo: String(json.file_info || ''), fileUuid: String(json.file_uuid || ''), ttl: Number(json.ttl) || 0, via: 'base64' }
}

async function uploadChunked({ baseUrl, token, scope, peer, buf, name, fileType, botAgent, signal, log }) {
  const hashes = mediaHashes(buf)
  const prep = await requestJson({
    baseUrl,
    token,
    botAgent,
    method: 'POST',
    path: uploadPreparePath(scope, peer),
    body: {
      file_type: fileType,
      file_name: name,
      // The docs show file_size as a string, Tencent's client sends a number —
      // both are accepted; a number keeps the payload honest.
      file_size: buf.length,
      md5: hashes.md5,
      sha1: hashes.sha1,
      md5_10m: hashes.md5_10m,
    },
    upload: true,
    signal,
  })
  const uploadId = String(prep.upload_id || '')
  if (!uploadId) throw qqError('upload_prepare 没有返回 upload_id')
  const parts = planParts(prep.parts, prep.block_size)
  if (parts.length === 0) throw qqError('upload_prepare 没有返回分片列表')
  const config = prep.upload_config && typeof prep.upload_config === 'object' ? prep.upload_config : {}
  const concurrency = Math.min(10, Math.max(1, Number(config.concurrency) || 1))
  log?.(`chunked upload: ${buf.length} bytes / ${parts.length} parts / concurrency ${concurrency}`)

  for (let i = 0; i < parts.length; i += concurrency) {
    const batch = parts.slice(i, i + concurrency)
    await Promise.all(batch.map((part) => uploadPart({ baseUrl, token, scope, peer, buf, uploadId, part, botAgent, signal, log })))
  }

  const done = await requestJson({
    baseUrl,
    token,
    botAgent,
    method: 'POST',
    path: mediaPath(scope, peer),
    body: { file_type: fileType, file_name: name, srv_send_msg: false, upload_id: uploadId },
    upload: true,
    signal,
  })
  return { fileInfo: String(done.file_info || ''), fileUuid: String(done.file_uuid || ''), ttl: Number(done.ttl) || 0, via: 'chunked' }
}

async function uploadPart({ baseUrl, token, scope, peer, buf, uploadId, part, botAgent, signal, log }) {
  const slice = buf.subarray(part.offset, part.offset + part.size)
  const md5 = createHash('md5').update(slice).digest('hex')
  let lastError = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await putBytes({
        url: part.presignedUrl,
        body: slice,
        timeoutMs: 300_000,
        signal,
      })
      if (res.ok === false) throw qqError(`part PUT failed: HTTP ${res.status}`, { status: res.status })
      await requestJson({
        baseUrl,
        token,
        botAgent,
        method: 'POST',
        path: uploadPartFinishPath(scope, peer),
        body: { upload_id: uploadId, part_index: part.index, block_size: slice.length, md5 },
        upload: true,
        signal,
      })
      return
    } catch (e) {
      lastError = e
      // 40093001 (upload channel hiccup) is retryable; anything else gets one
      // more shot too, because a lost PUT costs the whole file.
      if (attempt < 2) {
        log?.(`part ${part.index} attempt ${attempt + 1} failed: ${e instanceof Error ? e.message : String(e)}`)
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)))
      }
    }
  }
  throw lastError || qqError(`part ${part.index} upload failed`)
}

/** Downloads an inbound attachment with a hard byte cap. */
export async function downloadAttachment({ url, maxBytes, signal, timeoutMs }) {
  const res = await getBytes({
    url: String(url),
    timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : 120_000,
    signal,
    ...(Number(maxBytes) > 0 ? { maxBytes: Number(maxBytes) } : {}),
  })
  if (res.ok === false) throw qqError(`附件下载失败：HTTP ${res.status}`, { status: res.status })
  return Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || [])
}

/** Size gate shared by the native tool and the extension before uploading. */
export const UPLOAD_LIMITS = Object.freeze({
  oneShotMax: BASE64_UPLOAD_MAX_BYTES,
  chunkedThreshold: CHUNKED_THRESHOLD_BYTES,
  hardMax: UPLOAD_HARD_MAX_BYTES,
})
