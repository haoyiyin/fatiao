// feishu/outbound.js — stateless REST sender for the Feishu channel.
//
// No module-level mutable state except the tenant-token cache, which is a pure
// rebuildable cache: the pi-extension imports this module in both the main
// process and the sandbox worker, and each instance keeps its own copy.
//
// Errors carry a `code` the outbox drain branches on:
//   E_FEISHU_TOKEN       tenant_access_token invalid/expired (99991663/99991664) — refreshed + retried once
//   E_FEISHU_PERMISSION  missing capability / bot not in chat / target gone — never retried
//   E_FEISHU_BAD_REQUEST malformed request — never retried
//   E_FEISHU_RATE_LIMIT  HTTP 429 — retried with backoff, and the drain must NOT count it as an attempt
//   E_FEISHU_SERVER      network / 5xx — bounded retries, then outbox
//   E_MEDIA_TOO_LARGE    over `maxFileMB`
//
// Endpoints & payload field names verified against the official Go SDK (MIT):
//   service/im/v1/resource.go, service/im/v1/model.go (CreateMessageReqBody /
//   CreateFileReqBody / CreateImageReqBody / GetMessageResourceReq),
//   service/auth/v3/resource.go, service/bot/v3 (python SDK model.py)
//   https://github.com/larksuite/oapi-sdk-go/tree/v3_main/service/im/v1

import { randomBytes } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'

import { getBytes, getJson, postBytes, postJson } from './http.js'
import {
  DEFAULT_CHUNK_CHARS,
  DEFAULT_CHUNK_DELAY_MS,
  EP_BOT_INFO,
  EP_SEND_MESSAGE,
  EP_TENANT_TOKEN,
  EP_UPLOAD_FILE,
  EP_UPLOAD_IMAGE,
  MAX_FILE_MB,
  MAX_IMAGE_MB,
  chunkText,
} from './protocol.js'

export const ERR_TOKEN = 'E_FEISHU_TOKEN'
export const ERR_PERMISSION = 'E_FEISHU_PERMISSION'
export const ERR_BAD_REQUEST = 'E_FEISHU_BAD_REQUEST'
export const ERR_RATE_LIMIT = 'E_FEISHU_RATE_LIMIT'
export const ERR_SERVER = 'E_FEISHU_SERVER'

/**
 * Codes treated as "the tenant_access_token went stale, refresh and retry once".
 * TODO(verify): the 99991663/99991664 family is the documented token pair, but
 * it could not be confirmed against a live server from this environment (the
 * public SDKs do not carry the constant and the docs site is a JS app). The
 * behaviour is safe either way: an unknown code is NOT retried, the raw
 * code/message is surfaced to the user, and tokens are also refreshed 5 minutes
 * before `expire`, so an early expiry never depends on this table.
 */
const TOKEN_CODES = new Set([99991663, 99991664, 99991668])
/**
 * Permission-ish codes. Source: the official Go SDK's channel error classifier
 * (channel/types/errors.go) — 230020/230017/230011/230040 = target revoked,
 * 99991400/99991401/230002 = permission denied, 230001 = format error.
 * https://github.com/larksuite/oapi-sdk-go/blob/v3_main/channel/types/errors.go
 */
const PERMISSION_CODES = new Set([230002, 230013, 230020, 99991400, 99991401, 99991672])
/** Flow/format codes: retrying the identical request cannot help. */
const BAD_REQUEST_CODES = new Set([230001, 230025, 230098])

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Bounded retries for rate limits / 5xx (matches the SDK's MaxAttempts=3). */
const RETRIES = 3
const RETRY_STEP_MS = 700

const trimBase = (baseUrl) => String(baseUrl || '').replace(/\/+$/, '')

function str(v) {
  return typeof v === 'string' ? v : ''
}

function errText(e) {
  const msg = e instanceof Error ? e.message : String(e ?? 'unknown error')
  const op = e && typeof e === 'object' ? e.op : undefined
  return op && !msg.includes(String(op)) ? `${msg} (${op})` : msg
}

/**
 * Builds the classified Error for a non-zero platform response.
 * The raw `code`/`msg` are attached so the config page can show the platform's
 * own wording instead of a generic failure.
 */
export function apiError(code, msg, { op, status } = {}) {
  const numeric = Number(code)
  const text = `接口报错：code=${Number.isFinite(numeric) ? numeric : '?'} ${str(msg) || 'no message'}${op ? ` (${op})` : ''}`
  const err = new Error(text)
  err.op = op
  err.feishuCode = Number.isFinite(numeric) ? numeric : undefined
  err.feishuMsg = str(msg)
  err.status = status
  if (TOKEN_CODES.has(numeric)) err.code = ERR_TOKEN
  else if (PERMISSION_CODES.has(numeric)) err.code = ERR_PERMISSION
  else if (BAD_REQUEST_CODES.has(numeric)) err.code = ERR_BAD_REQUEST
  else err.code = ERR_BAD_REQUEST
  return err
}

/** Classifies a transport-level failure (no response / HTTP status only). */
function transportError(e, status, op) {
  const err = new Error(errText(e))
  err.op = op
  if (e?.name === 'AbortError' || e?.code === 'ABORT_ERR') err.code = 'E_ABORT'
  else if (status === 429) err.code = ERR_RATE_LIMIT
  else err.code = ERR_SERVER
  err.status = status
  return err
}

/**
 * Splits one platform response into `{ok, json}` or throws a classified error.
 * Feishu answers HTTP 200 with `{code:-1}` for most failures, so the body's
 * `code` is the real status and HTTP 429 is the only status-level signal.
 */
function unwrapJson(res, op) {
  const json = res.json
  if (res.status === 429) {
    const err = new Error(`限流（HTTP 429）${op ? ` (${op})` : ''}`)
    err.op = op
    err.code = ERR_RATE_LIMIT
    err.status = 429
    throw err
  }
  if (res.status >= 500) {
    const err = new Error(`服务端错误（HTTP ${res.status}）${op ? ` (${op})` : ''}`)
    err.op = op
    err.code = ERR_SERVER
    err.status = res.status
    throw err
  }
  if (!json || typeof json !== 'object') {
    const err = new Error(`接口返回了非 JSON 响应${op ? ` (${op})` : ''}`)
    err.op = op
    err.code = res.status >= 400 ? ERR_BAD_REQUEST : ERR_SERVER
    err.status = res.status
    throw err
  }
  if (Number(json.code) !== 0) throw apiError(json.code, json.msg, { op, status: res.status })
  return json
}

// ── tenant_access_token ──

const tokenCache = new Map() // `${baseUrl}|${appId}` → {token, expiresAt, inflight}

/** Test seam: forget every cached token. */
export function resetTokenCacheForTest() {
  tokenCache.clear()
}

const cacheKey = (baseUrl, appId) => `${trimBase(baseUrl)}|${str(appId)}`

/**
 * Returns a tenant_access_token, cached until `expire - 300` seconds
 * (auth/v3/tenant_access_token/internal docs: `expire` is the TTL in seconds).
 * Concurrent callers share ONE refresh — the endpoint is rate-limited and the
 * token is process-wide.
 */
export async function getTenantToken({ baseUrl, appId, appSecret, timeoutMs = 15_000, signal, force = false, now } = {}) {
  // An explicit clock makes the expiry testable; a missing/foreign value must
  // never shadow Date.now (the previous default called Date.now too early).
  const clock = typeof now === 'function' ? now : () => Date.now()
  const key = cacheKey(baseUrl, appId)
  const cached = tokenCache.get(key)
  if (!force && cached?.token && cached.expiresAt > clock()) return cached.token
  if (cached?.inflight) return cached.inflight
  const entry = cached || {}
  const inflight = (async () => {
    const res = await postJson({
      url: `${trimBase(baseUrl)}${EP_TENANT_TOKEN}`,
      headers: { 'Content-Type': 'application/json' },
      body: { app_id: str(appId), app_secret: str(appSecret) },
      timeoutMs,
      signal,
    }).catch((e) => {
      throw transportError(e, 0, 'tenant_access_token')
    })
    const json = unwrapJson(res, 'tenant_access_token')
    const token = str(json.tenant_access_token)
    if (!token) {
      const err = new Error('没有返回 tenant_access_token（检查 appId / appSecret）')
      err.code = ERR_PERMISSION
      err.op = 'tenant_access_token'
      throw err
    }
    const expire = Number(json.expire)
    // Refresh 5 minutes early; never trust an `expire` shorter than 60s.
    const ttlMs = Math.max(60, Number.isFinite(expire) && expire > 0 ? expire - 300 : 1800) * 1000
    tokenCache.set(key, { token, expiresAt: clock() + ttlMs, inflight: null })
    return token
  })().catch((e) => {
    // A failed refresh must not poison the cache.
    if (tokenCache.get(key)?.inflight) tokenCache.delete(key)
    throw e
  })
  tokenCache.set(key, { ...entry, inflight })
  return inflight
}

/** Bot identity for the config page: app name + the bot's own open_id. */
export async function getBotInfo({ baseUrl, appId, appSecret, timeoutMs = 15_000, signal } = {}) {
  const token = await getTenantToken({ baseUrl, appId, appSecret, timeoutMs, signal })
  const res = await getJson({
    url: `${trimBase(baseUrl)}${EP_BOT_INFO}`,
    headers: { Authorization: `Bearer ${token}` },
    timeoutMs,
    signal,
  }).catch((e) => {
    throw transportError(e, 0, 'bot_info')
  })
  const json = unwrapJson(res, 'bot_info')
  const bot = json.bot && typeof json.bot === 'object' ? json.bot : {}
  return {
    appName: str(bot.app_name),
    openId: str(bot.open_id),
    avatarUrl: str(bot.avatar_url),
    activateStatus: Number(bot.activate_status) || 0,
  }
}

/** One round trip the config page's "测试连接" button runs (never returns secrets). */
export async function verifyBot({ baseUrl, appId, appSecret, timeoutMs } = {}) {
  await getTenantToken({ baseUrl, appId, appSecret, timeoutMs, force: true })
  return getBotInfo({ baseUrl, appId, appSecret, timeoutMs })
}

// ── sending ──

async function sendRaw({ baseUrl, chatId, msgType, content, token, timeoutMs = 30_000, signal }) {
  const url = `${trimBase(baseUrl)}${EP_SEND_MESSAGE}?receive_id_type=chat_id`
  const res = await postJson({
    url,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: { receive_id: str(chatId), msg_type: msgType, content: JSON.stringify(content) },
    timeoutMs,
    signal,
  }).catch((e) => {
    throw transportError(e, 0, 'send_message')
  })
  const json = unwrapJson(res, 'send_message')
  return str(json?.data?.message_id)
}

/**
 * Sends one message with token refresh + bounded retries.
 * `getToken(force)` is supplied by the caller so a refresh applies to the whole
 * call chain (the token is cached per app).
 */
async function sendWithRetry({ baseUrl, chatId, msgType, content, getToken, sleep, timeoutMs, signal }) {
  let retried = 0
  let tokenRetried = false
  for (;;) {
    let token
    try {
      token = await getToken(tokenRetried)
    } catch (e) {
      if (e?.code === ERR_TOKEN && !tokenRetried) {
        tokenRetried = true
        continue
      }
      throw e
    }
    try {
      return await sendRaw({ baseUrl, chatId, msgType, content, token, timeoutMs, signal })
    } catch (e) {
      if (e?.code === ERR_TOKEN && !tokenRetried) {
        tokenRetried = true
        continue
      }
      const retryable = e?.code === ERR_RATE_LIMIT || e?.code === ERR_SERVER
      if (retryable && retried < RETRIES) {
        retried++
        await sleep(RETRY_STEP_MS * retried)
        continue
      }
      throw e
    }
  }
}

/**
 * Sends text split into `chunkChars` pieces with `chunkDelayMs` between them
 * (the platform rate-limits per app/chat, so the gap is never below 1s).
 * Resolves with the sent chunks; on failure the error carries `remaining` —
 * the chunks that still need to go out, so a retry never duplicates a chunk
 * that already landed.
 */
export async function sendText({
  baseUrl,
  appId,
  appSecret,
  chatId,
  text,
  chunkChars,
  chunkDelayMs,
  sleep,
  timeoutMs,
  signal,
  now,
} = {}) {
  const chunks = chunkText(text, chunkChars ?? DEFAULT_CHUNK_CHARS)
  if (chunks.length === 0) return { chunks: [] }
  const wait = typeof sleep === 'function' ? sleep : defaultSleep
  const gap = Math.max(1000, Number.isFinite(Number(chunkDelayMs)) ? Number(chunkDelayMs) : DEFAULT_CHUNK_DELAY_MS)
  const getToken = (force) => getTenantToken({ baseUrl, appId, appSecret, timeoutMs, signal, force, now })
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) await wait(gap)
    try {
      await sendWithRetry({
        baseUrl,
        chatId,
        msgType: 'text',
        // `MEDIA:` directives are stripped from every chunk: they are an
        // instruction to this pack, never something the user should read.
        content: { text: stripMediaLines(chunks[i]) },
        getToken,
        sleep: wait,
        timeoutMs,
        signal,
      })
    } catch (e) {
      if (e && typeof e === 'object' && !e.remaining) e.remaining = chunks.slice(i)
      throw e
    }
  }
  return { chunks }
}

/** Removes `MEDIA:` directive lines (belt and braces: the extension strips them). */
export function stripMediaLines(text) {
  return String(text ?? '')
    .split('\n')
    .filter((line) => !/^\s*MEDIA:\s*\S/.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ── uploads ──

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'tiff', 'ico'])

/** `image` → the im/v1/images route (10 MB cap, shows inline), else a file. */
export function mediaKindForPath(filePath) {
  const name = String(filePath ?? '')
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  return IMAGE_EXT.has(ext) ? 'image' : 'file'
}

/** Upload timeout from the file size: ~1 MB/s floor plus handshake slack. */
export function mediaUploadTimeoutMs(bytes) {
  const n = Number(bytes) > 0 ? Number(bytes) : 0
  const atFloor = Math.ceil((n / (1024 * 1024)) * 1000) + 60_000
  return Math.min(600_000, Math.max(120_000, atFloor))
}

/**
 * Builds a multipart/form-data body by hand.
 *
 * Undici's FormData would work, but a hand-built body makes the exact field
 * names assertable offline (the platform rejects a wrong part name with an
 * opaque error) and behaves identically in the main process and the sandbox
 * worker, where `Blob` semantics differ from the host.
 */
export function multipartBody(parts, boundary) {
  const chunks = []
  for (const part of parts) {
    const head = [`--${boundary}`, `Content-Disposition: form-data; name="${part.name}"`]
    if (part.filename !== undefined) {
      // RFC 5987: ASCII fallback + UTF-8 form, so a Chinese file name survives
      // the multipart round trip.
      const raw = String(part.filename)
      const ascii = raw.replace(/[^\x20-\x7e]/g, '_').replace(/["\\\r\n]/g, '_')
      head[head.length - 1] += `; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(raw)}`
    }
    head.push(`Content-Type: ${part.contentType || 'application/octet-stream'}`)
    chunks.push(Buffer.from(`${head.join('\r\n')}\r\n\r\n`, 'utf8'))
    chunks.push(Buffer.isBuffer(part.content) ? part.content : Buffer.from(String(part.value ?? ''), 'utf8'))
    chunks.push(Buffer.from('\r\n', 'utf8'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return Buffer.concat(chunks)
}

async function uploadForm({ baseUrl, token, url, parts, timeoutMs, signal, op }) {
  const boundary = `----fatiao-${randomBytes(12).toString('hex')}`
  const body = multipartBody(parts, boundary)
  const res = await postBytes({
    url,
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      Authorization: `Bearer ${token}`,
    },
    body,
    timeoutMs,
    signal,
  }).catch((e) => {
    throw transportError(e, 0, op)
  })
  const json = (() => {
    try {
      return JSON.parse(Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body ?? ''))
    } catch {
      return null
    }
  })()
  if (res.status === 429) {
    const err = new Error(`限流（HTTP 429）(${op})`)
    err.code = ERR_RATE_LIMIT
    err.op = op
    throw err
  }
  if (!json) {
    const err = new Error(`上传返回了非 JSON 响应（HTTP ${res.status}）(${op})`)
    err.code = res.status >= 500 ? ERR_SERVER : ERR_BAD_REQUEST
    err.op = op
    throw err
  }
  if (Number(json.code) !== 0) throw apiError(json.code, json.msg, { op, status: res.status })
  return json.data && typeof json.data === 'object' ? json.data : {}
}

function tooLargeError(size, maxFileMB) {
  const err = new Error(`文件超过 ${maxFileMB} MB 上限（${size} bytes）`)
  err.code = 'E_MEDIA_TOO_LARGE'
  err.size = size
  err.maxFileMB = maxFileMB
  return err
}

/** Uploads a local file and sends it (image route for pictures, file route otherwise). */
export async function sendFile({
  baseUrl,
  appId,
  appSecret,
  chatId,
  filePath,
  caption,
  maxFileMB = MAX_FILE_MB,
  sleep,
  timeoutMs,
  signal,
} = {}) {
  const path = str(filePath)
  const st = statSync(path)
  if (!st.isFile()) {
    const err = new Error(`不是文件：${path}`)
    err.code = 'E_MEDIA_NOT_FILE'
    throw err
  }
  const limit = Math.min(MAX_FILE_MB, Number(maxFileMB) > 0 ? Number(maxFileMB) : MAX_FILE_MB)
  if (st.size > limit * 1024 * 1024) throw tooLargeError(st.size, limit)
  const name = basename(path)
  const buf = readFileSync(path)
  const kind = mediaKindForPath(path)
  // Pictures over the 10 MB image cap still go out — as a downloadable file
  // (the file route accepts 30 MB).
  const asImage = kind === 'image' && st.size <= MAX_IMAGE_MB * 1024 * 1024
  const wait = typeof sleep === 'function' ? sleep : defaultSleep
  const getToken = (force) => getTenantToken({ baseUrl, appId, appSecret, timeoutMs, signal, force })
  const uploadTimeout = mediaUploadTimeoutMs(buf.length)
  let attempt = 0
  let tokenRetried = false
  for (;;) {
    let token
    try {
      token = await getToken(tokenRetried)
    } catch (e) {
      if (e?.code === ERR_TOKEN && !tokenRetried) {
        tokenRetried = true
        continue
      }
      throw e
    }
    try {
      let data
      if (asImage) {
        data = await uploadForm({
          baseUrl,
          token,
          url: `${trimBase(baseUrl)}${EP_UPLOAD_IMAGE}`,
          parts: [
            { name: 'image_type', value: 'message' },
            { name: 'image', filename: name, content: buf, contentType: 'application/octet-stream' },
          ],
          timeoutMs: uploadTimeout,
          signal,
          op: 'upload_image',
        })
        const imageKey = str(data.image_key)
        if (!imageKey) {
          const err = new Error('没有返回 image_key')
          err.code = ERR_SERVER
          err.op = 'upload_image'
          throw err
        }
        await sendWithRetry({
          baseUrl,
          chatId,
          msgType: 'image',
          content: { image_key: imageKey },
          getToken,
          sleep: wait,
          timeoutMs,
          signal,
        })
        break
      }
      data = await uploadForm({
        baseUrl,
        token,
        url: `${trimBase(baseUrl)}${EP_UPLOAD_FILE}`,
        parts: [
          // `stream` covers documents and media we cannot measure (the opus/mp4
          // file types expect a duration field we do not produce).
          { name: 'file_type', value: 'stream' },
          { name: 'file_name', value: name },
          { name: 'file', filename: name, content: buf, contentType: 'application/octet-stream' },
        ],
        timeoutMs: uploadTimeout,
        signal,
        op: 'upload_file',
      })
      const fileKey = str(data.file_key)
      if (!fileKey) {
        const err = new Error('没有返回 file_key')
        err.code = ERR_SERVER
        err.op = 'upload_file'
        throw err
      }
      await sendWithRetry({
        baseUrl,
        chatId,
        msgType: 'file',
        content: { file_key: fileKey },
        getToken,
        sleep: wait,
        timeoutMs,
        signal,
      })
      break
    } catch (e) {
      if (e?.code === ERR_TOKEN && !tokenRetried) {
        tokenRetried = true
        continue
      }
      const retryable = e?.code === ERR_RATE_LIMIT || e?.code === ERR_SERVER
      if (retryable && attempt < RETRIES) {
        attempt++
        await wait(RETRY_STEP_MS * attempt)
        continue
      }
      throw e
    }
  }
  if (str(caption)) {
    // Caption first, file second would be nicer, but the upload happens before
    // we know the key; sending it afterwards keeps failures independent.
    await sendText({ baseUrl, appId, appSecret, chatId, text: caption, sleep: wait, timeoutMs, signal })
  }
  return { kind: asImage ? 'image' : 'file', name, size: st.size }
}

// ── inbound resource download ──

/**
 * Downloads one message resource (the only way to read a file a user sent).
 * `type` must be `image` or `file` and must match the file_key's origin —
 * a wrong pair answers 234043 (message-resource docs).
 */
export async function downloadResource({
  baseUrl,
  appId,
  appSecret,
  messageId,
  fileKey,
  type = 'file',
  maxBytes = MAX_FILE_MB * 1024 * 1024,
  timeoutMs = 120_000,
  signal,
} = {}) {
  const token = await getTenantToken({ baseUrl, appId, appSecret, timeoutMs, signal })
  const url = `${trimBase(baseUrl)}/open-apis/im/v1/messages/${encodeURIComponent(str(messageId))}/resources/${encodeURIComponent(str(fileKey))}?type=${type === 'image' ? 'image' : 'file'}`
  const res = await getBytes({ url, headers: { Authorization: `Bearer ${token}` }, timeoutMs, signal, maxBytes })
  if (res.status >= 400) {
    const json = (() => {
      try {
        return JSON.parse(Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body ?? ''))
      } catch {
        return null
      }
    })()
    if (json && Number(json.code) !== 0) throw apiError(json.code, json.msg, { op: 'message_resource', status: res.status })
    const err = new Error(`资源下载失败（HTTP ${res.status}）`)
    err.code = res.status === 429 ? ERR_RATE_LIMIT : ERR_SERVER
    err.op = 'message_resource'
    throw err
  }
  const body = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body ?? [])
  if (body.length === 0) {
    const err = new Error('资源下载返回了空内容')
    err.code = ERR_SERVER
    err.op = 'message_resource'
    throw err
  }
  if (body.length > maxBytes) {
    const err = new Error(`资源超过 ${Math.floor(maxBytes / 1024 / 1024)} MB 上限`)
    err.code = 'E_MEDIA_TOO_LARGE'
    err.op = 'message_resource'
    throw err
  }
  return body
}

/**
 * True when a local path must never leave the machine: anything under
 * `<dataRoot>/agent` (auth.json / models.json / this pack's bots.json, which
 * holds every appSecret). Symlinks are resolved before the check.
 */
export function isDeniedSendPath(filePath, dataRoot) {
  if (!filePath || !dataRoot) return false
  try {
    const real = realpathSync(String(filePath))
    let root = resolve(String(dataRoot), 'agent')
    try {
      root = realpathSync(root)
    } catch {
      /* root may not exist yet */
    }
    const prefix = root.endsWith(sep) ? root : root + sep
    return real === root || real.startsWith(prefix)
  } catch {
    return false
  }
}
