// outbound.js — stateless outbound sender for the WeChat (iLink) channel.
//
// No module-level mutable state: the extension imports this module in both
// the main process and the sandbox worker. Everything needed to send is passed
// in (config + the per-session context token read from sessionmap.js).
//
// Callers get plain errors with a `code`:
//   -14 token expired, -2 rate limited, 'E_MEDIA_TOO_LARGE' over maxFileMB.

import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'

import {
  DEFAULT_CHUNK_CHARS,
  DEFAULT_CHUNK_DELAY_MS,
  ERR_RATE_LIMIT,
  ERR_SESSION_NOT_READY,
  ERR_TOKEN_EXPIRED,
  STALE_SESSION_ERRMSGS,
  MEDIA_IMAGE,
  MEDIA_VIDEO,
  chunkText,
  fileItem,
  imageItem,
  mediaTypeForPath,
  textItem,
  videoItem,
} from './protocol.js'
import { aesEcbEncrypt, aesKeyToApi, pkcs7PaddedSize, randomAesKeyHex } from './crypto.js'
import { getConfig, getUploadUrl, sendMessage, sendTyping as ilinkSendTyping, cdnUpload } from './ilink.js'

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Bounded -2 backoff: chunk N failing must not drop chunks N+1..end. */
const RATE_LIMIT_RETRIES = 3
const RATE_LIMIT_STEP_MS = 3000
const RATE_LIMIT_MAX_MS = 15_000

/**
 * True when a local path must never leave the machine: anything under
 * `<dataRoot>/agent`, `<dataRoot>/bots/channels` or
 * `<dataRoot>/bots/credentials` (credentials, bindings, channel stores). Project
 * deliverables and `<dataRoot>/sessions/<sid>/...` stay sendable. Symlinks are
 * resolved before the check.
 */
export function isDeniedSendPath(filePath, dataRoot) {
  if (!filePath || !dataRoot) return false
  try {
    const real = realpathSync(String(filePath))
    const base = String(dataRoot)
    const deniedRoots = [
      resolve(base, 'agent'),
      resolve(base, 'bots', 'channels'),
      resolve(base, 'bots', 'credentials'),
    ]
    for (let root of deniedRoots) {
      try {
        root = realpathSync(root)
      } catch {
        /* root may not exist yet */
      }
      const prefix = root.endsWith(sep) ? root : root + sep
      if (real === root || real.startsWith(prefix)) return true
    }
    return false
  } catch {
    return false
  }
}

/** `-2` + a stale-session errmsg = the server lost our context token. */
export function isStaleSessionError(e) {
  if (e?.code === ERR_TOKEN_EXPIRED) return true
  if (e?.code !== ERR_RATE_LIMIT) return false
  return STALE_SESSION_ERRMSGS.includes(String(e?.errmsg ?? '').trim().toLowerCase())
}

/**
 * Deterministic stale-session failure. The text must NOT mention "rate limit":
 * the outbox drain and the extension's failure lane branch on the code, and a
 * rate-limit label would park the message in the wrong lane.
 */
function sessionNotReadyError(cause) {
  const err = new Error(
    `weixin session not ready (ret=${cause?.ret ?? cause?.code} errmsg=${cause?.errmsg ?? 'prepare failed'})` +
      ' — 微信侧会话需要先收到你的消息（或重新扫码登录）',
  )
  err.code = ERR_SESSION_NOT_READY
  err.ret = cause?.ret
  err.errcode = cause?.errcode
  err.errmsg = cause?.errmsg
  return err
}

function rateLimitError(cause) {
  const err = new Error('wechat-channel rate limited (-2), back off and retry later')
  err.code = ERR_RATE_LIMIT
  err.errmsg = cause?.errmsg
  // Keep the wire codes: callers branch on `code`, but diagnostics need
  // ret/errcode to tell a frequency limit from a stale-session failure.
  err.ret = cause?.ret
  err.errcode = cause?.errcode
  return err
}

/**
 * Sends one message, retrying:
 *   -14, or -2 with a stale-session errmsg → exactly once without context_token
 *   -2  (real rate limit)  → bounded backoff, then a rate-limit error
 * Any other failure propagates.
 */
async function sendMessageWithRetry({ baseUrl, token, peer, itemList, contextToken, signal, botAgent, sleep }) {
  const wait = typeof sleep === 'function' ? sleep : defaultSleep
  let tokenlessRetry = false
  let rateLimitAttempt = 0
  for (;;) {
    try {
      return await sendMessage({ baseUrl, token, to: peer, itemList, contextToken, signal, botAgent })
    } catch (e) {
      if (isStaleSessionError(e)) {
        if (contextToken && !tokenlessRetry) {
          tokenlessRetry = true
          // iLink accepts tokenless sends as a degraded fallback — drop the stale
          // token or the retry repeats the same failing request verbatim.
          // ponytail: the caller's cached token stays until the next inbound
          // message refreshes it → one wasted request per send while degraded.
          contextToken = undefined
          console.warn(
            `[wechat] sendmessage stale session (ret=${e?.ret ?? e?.code} errmsg=${e?.errmsg ?? 'n/a'}), retrying once without context_token`,
          )
          continue
        }
        // Tokenless send also refused.
        // `-2` = the peer's session is gone (clears when they message us again).
        // `-14` keeps its code: the caller pauses polling and asks for a re-scan.
        if (e?.code === ERR_RATE_LIMIT) throw sessionNotReadyError(e)
        throw e
      }
      if (e?.code === ERR_RATE_LIMIT && rateLimitAttempt < RATE_LIMIT_RETRIES) {
        rateLimitAttempt++
        const backoff = Math.min(RATE_LIMIT_MAX_MS, RATE_LIMIT_STEP_MS * rateLimitAttempt)
        console.warn(
          `[wechat] sendmessage rate limited (-2), retry ${rateLimitAttempt}/${RATE_LIMIT_RETRIES} in ${backoff}ms`,
        )
        await wait(backoff)
        continue
      }
      if (e?.code === ERR_RATE_LIMIT) throw rateLimitError(e)
      throw e
    }
  }
}

/**
 * Sends text, split into `chunkChars` pieces with `chunkDelayMs` between them.
 * Resolves with the chunk list that was sent (useful for progress/logging).
 */
export async function sendText({
  baseUrl,
  token,
  peer,
  text,
  contextToken,
  chunkChars,
  chunkDelayMs,
  sleep,
  signal,
  botAgent,
}) {
  const chunks = chunkText(text, chunkChars ?? DEFAULT_CHUNK_CHARS)
  if (chunks.length === 0) return { chunks }
  const wait = typeof sleep === 'function' ? sleep : defaultSleep
  const gap = Number.isFinite(Number(chunkDelayMs)) ? Number(chunkDelayMs) : DEFAULT_CHUNK_DELAY_MS
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) await wait(gap)
    try {
      await sendMessageWithRetry({
        baseUrl,
        token,
        peer,
        itemList: [textItem(chunks[i])],
        contextToken,
        signal,
        botAgent,
        sleep: wait,
      })
    } catch (e) {
      // Tell the caller exactly what still needs to go out — the earlier chunks
      // were delivered, so a blanket retry of the whole text would duplicate them.
      if (e && typeof e === 'object' && !e.remaining) e.remaining = chunks.slice(i)
      throw e
    }
  }
  return { chunks }
}

/**
 * Upload timeout derived from the file size.
 *
 * Measured reality (2026-09-28): a typical home uplink delivered ~0.25 MB/s, so
 * the old flat 30s killed every file above ~7 MB and the flat 300s would kill
 * anything above ~75 MB. Budget instead from a pessimistic floor of 60 KB/s
 * (plus 60s of handshake/queue slack), clamped to [120s, 900s].
 *
 * 25 MB (the default cap) → ~490s at that floor; ~100s at the measured rate.
 */
export function mediaUploadTimeoutMs(bytes) {
  const n = Number(bytes) > 0 ? Number(bytes) : 0
  const atFloor = Math.ceil((n / (60 * 1024)) * 1000) + 60_000
  return Math.min(900_000, Math.max(120_000, atFloor))
}

function tooLargeError(size, maxFileMB) {
  const limit = maxFileMB * 1024 * 1024
  const err = new Error(
    `media file too large: ${size} bytes exceeds ${Math.floor(limit)} bytes (maxFileMB=${maxFileMB})`,
  )
  err.code = 'E_MEDIA_TOO_LARGE'
  err.size = size
  err.maxFileMB = maxFileMB
  return err
}

function newFilekey() {
  // iLink validates this field: plain 32-char hex (the official client uses
  // crypto.randomBytes(16).toString('hex')). A decorated key (e.g. 'wx_…')
  // makes getuploadurl answer "invalid request".
  return randomAesKeyHex()
}

/**
 * Uploads a local file and sends it as an image / video / file message.
 * Returns {kind}. Non-empty captions are sent as a text item in the same
 * message, ahead of the media item.
 */
export async function sendMediaFile({
  baseUrl,
  cdnBaseUrl,
  token,
  peer,
  filePath,
  caption,
  maxFileMB = 25,
  contextToken,
  signal,
  botAgent,
  sleep,
}) {
  const st = statSync(filePath)
  if (!st.isFile()) {
    const err = new Error(`media path is not a file: ${filePath}`)
    err.code = 'E_MEDIA_NOT_FILE'
    throw err
  }
  const limit = Number(maxFileMB) > 0 ? Number(maxFileMB) : 25
  if (st.size > limit * 1024 * 1024) throw tooLargeError(st.size, limit)

  const buf = readFileSync(filePath)
  const mediaType = mediaTypeForPath(filePath)
  const kind = mediaType === MEDIA_IMAGE ? 'image' : mediaType === MEDIA_VIDEO ? 'video' : 'file'
  const aeskeyHex = randomAesKeyHex()
  const filekey = newFilekey()
  const rawfilemd5 = createHash('md5').update(buf).digest('hex')
  const filesize = pkcs7PaddedSize(buf.length)

  const slot = await getUploadUrl({
    baseUrl,
    token,
    toUserId: peer,
    mediaType,
    filekey,
    rawsize: buf.length,
    rawfilemd5,
    filesize,
    aeskeyHex,
    signal,
    botAgent,
  })
  const ciphertext = aesEcbEncrypt(buf, Buffer.from(aeskeyHex, 'hex'))
  const encryptedQueryParam = await cdnUpload({
    cdnBaseUrl,
    uploadFullUrl: slot.upload_full_url,
    uploadParam: slot.upload_param,
    filekey,
    ciphertext,
    signal,
    // Size-aware: a 25 MB file must not die to a flat timeout on a slow link.
    timeoutMs: mediaUploadTimeoutMs(ciphertext.length),
  })

  const fields = {
    encryptedQueryParam,
    aesKeyForApi: aesKeyToApi(aeskeyHex),
    fileName: basename(filePath),
    plaintextSize: buf.length,
    // Per-type payloads need the CIPHERTEXT length (image mid_size / video
    // video_size) and the raw md5 (video_md5) — omit them and the server
    // answers "invalid request".
    ciphertextSize: ciphertext.length,
    rawMd5: rawfilemd5,
  }
  const mediaItem =
    kind === 'image' ? imageItem(fields) : kind === 'video' ? videoItem(fields) : fileItem(fields)
  // One item per request (the official client never batches caption + media) and
  // media FIRST: a retried entry must not re-send a caption that already went out.
  await sendMessageWithRetry({ baseUrl, token, peer, itemList: [mediaItem], contextToken, signal, botAgent, sleep })
  if (caption) {
    await sendMessageWithRetry({
      baseUrl,
      token,
      peer,
      itemList: [textItem(caption)],
      contextToken,
      signal,
      botAgent,
      sleep,
    })
  }
  return { kind }
}

/** Sends a typing indicator. Best-effort helper over ilink.sendTyping. */
export async function sendTyping({ baseUrl, token, peer, ticket, status, signal, botAgent }) {
  return ilinkSendTyping({
    baseUrl,
    token,
    ilinkUserId: peer,
    typingTicket: ticket,
    status,
    signal,
    botAgent,
  })
}

/** Fetches the typing ticket for a peer (needed before sendTyping). */
export async function fetchTypingTicket({ baseUrl, token, peer, contextToken, signal, botAgent }) {
  const cfg = await getConfig({ baseUrl, token, ilinkUserId: peer, contextToken, signal, botAgent })
  return cfg?.typing_ticket || ''
}
