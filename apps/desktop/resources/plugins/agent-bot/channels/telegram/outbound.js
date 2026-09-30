// outbound.js — stateless outbound Telegram client.
//
// No module-level mutable state: the pi-extension imports this module in both
// the main process and the sandbox worker. Everything needed to send is passed
// in (bot credentials + destination); the shared http.js transport is the only
// network entry point and is injectable for tests.
//
// Callers get plain errors carrying:
//   err.code      — E_TG_RATE_LIMITED / E_TG_PERMANENT / E_TG_TRANSIENT /
//                   E_MEDIA_TOO_LARGE
//   err.op        — the Bot API method that failed
//   err.retryAfter— seconds the API asked us to wait (429)
//   err.remaining — for sendText: the chunks that still need to go out

import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, resolve, sep } from 'node:path'

import {
  API_TIMEOUT_MS,
  DEFAULT_CHUNK_CHARS,
  DEFAULT_CHUNK_DELAY_MS,
  DOWNLOAD_MAX_MB,
  E_MEDIA_TOO_LARGE,
  E_PERMANENT,
  E_RATE_LIMITED,
  E_TRANSIENT,
  LONGPOLL_CLIENT_TIMEOUT_MS,
  PHOTO_MAX_MB,
  UPLOAD_MAX_MB,
  ALLOWED_UPDATES,
  LONGPOLL_TIMEOUT_S,
  apiUrl,
  buildMultipart,
  chunkText,
  classifyTelegramFailure,
  clipCaption,
  fileDownloadUrl,
  isAbortLike,
  randomBoundary,
  unwrapApiResponse,
} from './protocol.js'
import { getBytes, postBytes, postJson } from './http.js'

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Backoff steps for transient failures (ms) — three retries, then give up. */
const TRANSIENT_BACKOFF_MS = [1000, 2000, 4000]
/** A 429 is retried once, after the API's own `retry_after` (or 5s). */
const RATE_LIMIT_RETRIES = 1
const RATE_LIMIT_FALLBACK_MS = 5000

function sleepFor(sleep) {
  return typeof sleep === 'function' ? sleep : defaultSleep
}

function symbolicCode(kind) {
  return kind === 'rate-limit' ? E_RATE_LIMITED : kind === 'permanent' ? E_PERMANENT : E_TRANSIENT
}

function stamp(err, op) {
  if (err && typeof err === 'object') {
    if (op && !err.op) err.op = op
    if (!err.code) err.code = symbolicCode(classifyTelegramFailure(err).kind)
  }
  return err
}

/**
 * Runs `fn` with the retry policy verified from the Bot API reference
 * (https://core.telegram.org/bots/api#making-requests + #responseparameters):
 *   429          → wait `parameters.retry_after` seconds, retry ONCE
 *   5xx / socket → exponential backoff, retry up to three times
 *   4xx          → permanent (bad token, bot kicked, chat not found): no retry
 * Client aborts (stopping the channel) are never retried.
 */
export async function withRetry(fn, { op, sleep, signal } = {}) {
  const wait = sleepFor(sleep)
  let transient = 0
  let rateLimited = 0
  for (;;) {
    if (signal?.aborted) throw stamp(Object.assign(new Error(`${op || 'request'} aborted`), { name: 'AbortError' }), op)
    try {
      return await fn()
    } catch (err) {
      stamp(err, op)
      if (isAbortLike(err)) throw err
      const { kind, retryAfterMs } = classifyTelegramFailure(err)
      if (kind === 'permanent') throw err
      if (kind === 'rate-limit') {
        if (rateLimited >= RATE_LIMIT_RETRIES) throw err
        rateLimited++
        const backoff = retryAfterMs > 0 ? retryAfterMs : RATE_LIMIT_FALLBACK_MS
        console.warn(`[telegram] ${op} rate limited (429); retry in ${backoff}ms`)
        await wait(backoff)
        continue
      }
      if (transient >= TRANSIENT_BACKOFF_MS.length) throw err
      const backoff = TRANSIENT_BACKOFF_MS[transient]
      transient++
      console.warn(`[telegram] ${op} transient failure (${err.message}); retry ${transient} in ${backoff}ms`)
      await wait(backoff)
    }
  }
}

function splitBase(baseUrl, token, method) {
  return { url: apiUrl(baseUrl, token, method), op: method }
}

/** One JSON Bot API call. Throws the classified Telegram error on failure. */
export async function callApi({ baseUrl, token, method, payload, signal, timeoutMs, sleep, retry = true }) {
  const { url, op } = splitBase(baseUrl, token, method)
  const run = async () => {
    const res = await postJson({
      url,
      headers: { 'content-type': 'application/json' },
      body: payload ?? {},
      signal,
      timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : API_TIMEOUT_MS,
    })
    return unwrapApiResponse(res, op)
  }
  return retry ? withRetry(run, { op, sleep, signal }) : run()
}

// ── Bot API methods used by this pack ──

/**
 * https://core.telegram.org/bots/api#getme — returns {id, is_bot, username}.
 * Verifies a token and yields the identity that group @-mention matching needs.
 */
export function getMe({ baseUrl, token, signal, sleep }) {
  return callApi({ baseUrl, token, method: 'getMe', signal, sleep })
}

/**
 * https://core.telegram.org/bots/api#deletewebhook — REQUIRED before getUpdates:
 * a webhook left over from earlier experiments makes getUpdates answer 409
 * "Conflict: can't use getUpdates method while webhook is active".
 */
export function deleteWebhook({ baseUrl, token, signal, sleep }) {
  return callApi({ baseUrl, token, method: 'deleteWebhook', payload: {}, signal, sleep })
}

/**
 * https://core.telegram.org/bots/api#getupdates — long polling. `offset` must be
 * `lastUpdateId + 1`; confirmed updates are forgotten by the server, which is why
 * the caller persists the offset only after a batch is fully handled.
 */
export function getUpdates({ baseUrl, token, offset, signal, limit = 100, sleep }) {
  const payload = {
    timeout: LONGPOLL_TIMEOUT_S,
    limit,
    allowed_updates: [...ALLOWED_UPDATES],
  }
  if (Number.isFinite(Number(offset)) && Number(offset) > 0) payload.offset = Number(offset)
  return callApi({
    baseUrl,
    token,
    method: 'getUpdates',
    payload,
    signal,
    timeoutMs: LONGPOLL_CLIENT_TIMEOUT_MS,
    sleep,
  })
}

/** https://core.telegram.org/bots/api#sendmessage — link previews stay off. */
export function sendMessage({ baseUrl, token, chatId, messageThreadId, text, replyToMessageId, signal, sleep }) {
  const payload = {
    chat_id: String(chatId),
    text: String(text ?? ''),
    // Verified field (https://core.telegram.org/bots/api#linkpreviewoptions):
    // `{is_disabled:true}` keeps a reply's URLs from expanding into previews.
    link_preview_options: { is_disabled: true },
  }
  const thread = Number(messageThreadId)
  if (Number.isFinite(thread) && thread > 0) payload.message_thread_id = thread
  const reply = Number(replyToMessageId)
  if (Number.isFinite(reply) && reply > 0) {
    // https://core.telegram.org/bots/api#sendmessage → reply_parameters
    payload.reply_parameters = { message_id: reply, allow_sending_without_reply: true }
  }
  // retry:false — sendText owns the retry policy (a nested withRetry would give a
  // single 429 four requests and burn the flood-control budget twice).
  return callApi({ baseUrl, token, method: 'sendMessage', payload, signal, sleep, retry: false })
}

/**
 * https://core.telegram.org/bots/api#sendchataction — the "typing…" indicator.
 * `action: 'typing'`; the status expires after 5s, so callers re-send on a ticker.
 * `message_thread_id` is accepted here (verified in the method's parameter list).
 */
export function sendChatAction({ baseUrl, token, chatId, messageThreadId, action = 'typing', signal, sleep }) {
  const payload = { chat_id: String(chatId), action }
  const thread = Number(messageThreadId)
  if (Number.isFinite(thread) && thread > 0) payload.message_thread_id = thread
  return callApi({ baseUrl, token, method: 'sendChatAction', payload, signal, sleep, retry: false })
}

/** https://core.telegram.org/bots/api#getfile — yields file_path for the download URL. */
export function getFile({ baseUrl, token, fileId, signal, sleep }) {
  return callApi({ baseUrl, token, method: 'getFile', payload: { file_id: String(fileId) }, signal, sleep })
}

/**
 * Downloads an inbound file. Bounded read: a peer must not be able to OOM the
 * host with a giant attachment, and Telegram itself refuses getFile above 20MB
 * (https://core.telegram.org/bots/api#getfile).
 */
export async function downloadFile({ baseUrl, token, filePath, maxBytes, signal }) {
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : DOWNLOAD_MAX_MB * 1024 * 1024
  const res = await getBytes({
    url: fileDownloadUrl(baseUrl, token, filePath),
    signal,
    timeoutMs: 120_000,
    maxBytes: limit,
  })
  if (!res.ok || res.status >= 400) {
    const err = new Error(`telegram file download failed: http ${res.status}`)
    err.op = 'file'
    err.httpStatus = res.status
    err.code = symbolicCode(classifyTelegramFailure(err).kind)
    throw err
  }
  return res.body
}

// ── Text sending (chunked) ──

/**
 * Sends text in `chunkChars` pieces with `chunkDelayMs` between them (plan §2:
 * default 3500 chars / 1200 ms under the 4096 API limit).
 * On failure `err.remaining` lists exactly the chunks that never went out, so a
 * retry can resume instead of duplicating what the user already saw.
 */
export async function sendText({
  baseUrl,
  token,
  chatId,
  messageThreadId,
  text,
  replyToMessageId,
  chunkChars,
  chunkDelayMs,
  sleep,
  signal,
}) {
  const chunks = chunkText(text, chunkChars ?? DEFAULT_CHUNK_CHARS)
  if (chunks.length === 0) return { chunks, sent: 0 }
  const wait = sleepFor(sleep)
  const gap = Number.isFinite(Number(chunkDelayMs)) ? Number(chunkDelayMs) : DEFAULT_CHUNK_DELAY_MS
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0 && gap > 0) await wait(gap)
    try {
      await withRetry(
        () => sendMessage({ baseUrl, token, chatId, messageThreadId, text: chunks[i], replyToMessageId, signal }),
        { op: 'sendMessage', sleep: wait, signal },
      )
    } catch (e) {
      if (e && typeof e === 'object' && !e.remaining) e.remaining = chunks.slice(i)
      throw e
    }
  }
  return { chunks, sent: chunks.length }
}

// ── File sending ──

/** Bounded upload timeout: a 50 MB file must not die to a flat client deadline. */
export function mediaUploadTimeoutMs(bytes) {
  const n = Number(bytes) > 0 ? Number(bytes) : 0
  const atFloor = Math.ceil((n / (60 * 1024)) * 1000) + 60_000
  return Math.min(900_000, Math.max(120_000, atFloor))
}

/**
 * True when a local path must never leave the machine: anything under
 * `<dataRoot>/agent` (auth.json / models.json / plugins/<slug>/config.json and
 * every other pack's config — including this pack's bot tokens). Deliberately
 * narrow: project deliverables outside dataRoot stay sendable. Symlinks are
 * resolved before the check.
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

/**
 * Formats Telegram renders as an inline photo. Deliberately jpg/png only: the
 * Bot API documents no format list for sendPhoto, and a `.gif`/`.webp`/`.bmp`
 * sent as a document is delivered losslessly, while a rejected photo upload
 * loses the file entirely. Everything else goes out as a document.
 */
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png'])
const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.html': 'text/html',
}

function mimeForPath(filePath) {
  return MIME_BY_EXT[extname(String(filePath)).toLowerCase()] || 'application/octet-stream'
}

function tooLargeError(size, limitMB, detail) {
  const err = new Error(
    `telegram file too large: ${size} bytes exceeds ${limitMB} MB${detail ? ` (${detail})` : ''}`,
  )
  err.code = E_MEDIA_TOO_LARGE
  err.size = size
  err.limitMB = limitMB
  return err
}

/**
 * Uploads one local file, as a photo when it is a small image and as a document
 * otherwise.
 *   sendPhoto    — https://core.telegram.org/bots/api#sendphoto ("at most 10 MB")
 *   sendDocument — https://core.telegram.org/bots/api#senddocument ("up to 50 MB")
 * Multipart is required for uploads ("application/json (except for uploading
 * files)"); the body is built by protocol.buildMultipart so it stays compatible
 * with the shared injectable transport.
 */
export async function sendMediaFile({
  baseUrl,
  token,
  chatId,
  messageThreadId,
  filePath,
  caption,
  maxFileMB = 25,
  signal,
  sleep,
}) {
  const st = statSync(filePath)
  if (!st.isFile()) {
    const err = new Error(`media path is not a file: ${filePath}`)
    err.code = 'E_MEDIA_NOT_FILE'
    throw err
  }
  const cap = Number(maxFileMB) > 0 ? Math.min(Number(maxFileMB), UPLOAD_MAX_MB) : 25
  if (st.size > cap * 1024 * 1024) throw tooLargeError(st.size, cap)
  if (st.size > UPLOAD_MAX_MB * 1024 * 1024) throw tooLargeError(st.size, UPLOAD_MAX_MB, 'Bot API limit')

  const ext = extname(String(filePath)).toLowerCase()
  const asPhoto = IMAGE_EXTS.has(ext) && st.size <= PHOTO_MAX_MB * 1024 * 1024
  const method = asPhoto ? 'sendPhoto' : 'sendDocument'
  const field = asPhoto ? 'photo' : 'document'
  const buf = readFileSync(filePath)

  const parts = [
    { name: 'chat_id', value: String(chatId) },
    { name: field, filename: basename(filePath), contentType: mimeForPath(filePath), value: buf },
  ]
  const thread = Number(messageThreadId)
  if (Number.isFinite(thread) && thread > 0) parts.push({ name: 'message_thread_id', value: String(thread) })
  const text = clipCaption(caption)
  if (text) parts.push({ name: 'caption', value: text })

  const boundary = randomBoundary()
  const body = buildMultipart(parts, boundary)
  let digest = ''
  try {
    digest = createHash('sha1').update(buf).digest('hex').slice(0, 8)
  } catch {
    /* hashing is best-effort; never blocks a send */
  }
  const url = apiUrl(baseUrl, token, method)
  const run = async () => {
    const res = await postBytes({
      url,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
      signal,
      timeoutMs: mediaUploadTimeoutMs(buf.length),
      maxBytes: 1024 * 1024,
    })
    // postBytes answers raw bytes (it also serves file downloads), so parse the
    // Bot API envelope here instead of expecting `res.json`.
    const text = Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body ?? '')
    let parsed = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    return unwrapApiResponse({ status: res.status, json: parsed, text }, method)
  }
  await withRetry(run, { op: method, sleep, signal })
  return { kind: asPhoto ? 'photo' : 'document', size: st.size, name: basename(filePath), digest }
}
