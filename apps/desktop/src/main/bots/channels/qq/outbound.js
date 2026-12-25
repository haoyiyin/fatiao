// outbound.js — stateless outbound sender for the QQ channel.
//
// No module-level mutable state except one monotonic `msg_seq` counter (see
// below). Everything a send needs is passed in: the bot credentials, the chat
// scope, the peer and — when this send may ride a passive reply — the inbound
// message id.
//
// The single `sendText`/`sendMediaFile` pair is used by BOTH seats (the backend
// drains its outbox with it, the extension flushes the final reply with it),
// so the retry lanes live here once.
//
// Error lanes (protocol.classifyError):
//   auth            → drop the cached token, retry once
//   rate-limit      → bounded backoff, then ERR_RATE_LIMIT (outbox parks it)
//   transient       → bounded backoff, then a transient error
//   duplicate      → success (the same msg_id+msg_seq already landed)
//   passive-expired → downgrade this chunk to an active message, retry once
//   terminal       → throw at once (no friend relation / muted / too long / …)

import { realpathSync, statSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'

import { clearTokenCache, getAccessToken, postMessage, sendInputNotify, uploadFile, qqError } from './openapi.js'
import {
  DEFAULT_CHUNK_CHARS,
  DEFAULT_CHUNK_DELAY_MS,
  ERR_AUTH,
  ERR_DUPLICATE,
  ERR_INVALID,
  ERR_MEDIA_NOT_FILE,
  ERR_PASSIVE_EXPIRED,
  ERR_RATE_LIMIT,
  ERR_TOO_LONG,
  ERR_TRANSIENT,
  classifyError,
  mediaFileTypeForPath,
  MSG_MARKDOWN,
  MSG_MEDIA,
  MSG_TEXT,
  PASSIVE_WINDOW_MS,
  TERMINAL_REASONS,
  planChunks,
} from './protocol.js'

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const AUTH_RETRIES = 1
const RATE_LIMIT_RETRIES = 3
const RATE_LIMIT_STEP_MS = 3000
const RATE_LIMIT_MAX_MS = 15_000
const TRANSIENT_RETRIES = 2
const TRANSIENT_STEP_MS = 1500

/**
 * Monotonic `msg_seq` for passive replies.
 *
 * The platform rejects a repeated `msg_id + msg_seq` pair (40054005) and
 * treats a new seq as the next reply, so the counter must advance across the
 * chunks of one reply AND across retries of a chunk whose first attempt may
 * have landed. Tencent's client generates a random seq per attempt; a counter
 * is equivalent here because this pack serialises sends per room, and it keeps
 * the selfcheck deterministic. A random start keeps two seats (main-process
 * backend and the sandbox worker running the extension) from colliding.
 */
let seqCounter = Math.floor(Math.random() * 4096)
export function nextMsgSeq() {
  seqCounter = seqCounter >= 65535 || seqCounter < 0 ? 1 : seqCounter + 1
  return seqCounter
}

/** Test seam: resets the shared seq counter. */
export function resetMsgSeqForTest(value = 0) {
  seqCounter = Math.trunc(Number(value) || 0)
}

/**
 * True when a local path must never leave the machine: anything under
 * `<dataRoot>/agent`, `<dataRoot>/bots/channels` or
 * `<dataRoot>/bots/credentials` (credentials/bindings and channel stores — this
 * pack's bot list with the AppSecrets included). Symlinks are resolved first.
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

function credsOf(creds) {
  const c = creds || {}
  return {
    baseUrl: String(c.baseUrl || '').trim(),
    appId: String(c.appId || '').trim(),
    appSecret: String(c.appSecret || ''),
    botAgent: String(c.botAgent || '').trim(),
  }
}

/** True when this inbound message is still inside the passive reply window. */
export function passiveUsable(ev, now = Date.now()) {
  if (!ev || !ev.msgId) return false
  const scope = ev.scope === 'group' ? 'group' : 'c2c'
  const t0 = Number(ev.receivedAt) || Number(ev.timestamp) || 0
  if (!t0) return true
  return now - t0 < (PASSIVE_WINDOW_MS[scope] ?? PASSIVE_WINDOW_MS.c2c)
}

/** Best-effort human text for a failed send, used in the UI and the logs. */
export function describeSendError(e) {
  const lane = classifyError(e)
  const raw = e instanceof Error ? e.message : String(e ?? 'unknown error')
  if (lane === ERR_RATE_LIMIT) return `QQ 发送频率受限，稍后自动重试（${raw}）`
  if (lane === ERR_TOO_LONG) return `消息过长被 QQ 拒绝（${raw}）`
  if (lane === ERR_INVALID && TERMINAL_REASONS.has(ERR_INVALID)) return `QQ 拒绝了这条消息（${raw}）`
  if (TERMINAL_REASONS.has(lane)) return `QQ 拒绝了这条消息（${lane}：${raw}）`
  return raw
}

async function tokenFor(creds) {
  return getAccessToken({ baseUrl: creds.baseUrl, appId: creds.appId, appSecret: creds.appSecret, botAgent: creds.botAgent })
}

/**
 * Sends one already-built body with the shared retry lanes.
 * Throws when the lane is terminal or the retries are exhausted.
 */
async function sendBody({ creds, scope, peer, body, sleep, signal, log }) {
  const wait = typeof sleep === 'function' ? sleep : defaultSleep
  let authAttempt = 0
  let rateAttempt = 0
  let transientAttempt = 0
  for (;;) {
    try {
      const token = await tokenFor(creds)
      return await postMessage({ baseUrl: creds.baseUrl, token, scope, peer, body, botAgent: creds.botAgent, signal })
    } catch (e) {
      const lane = classifyError(e)
      if (lane === ERR_DUPLICATE) return { duplicate: true }
      if (lane === ERR_AUTH && authAttempt < AUTH_RETRIES) {
        authAttempt++
        clearTokenCache(creds.appId)
        log?.(`auth error, refreshing the access token (retry ${authAttempt}/${AUTH_RETRIES})`)
        continue
      }
      if (lane === ERR_RATE_LIMIT && rateAttempt < RATE_LIMIT_RETRIES) {
        rateAttempt++
        const backoff = Math.min(RATE_LIMIT_MAX_MS, RATE_LIMIT_STEP_MS * rateAttempt)
        log?.(`rate limited, retry ${rateAttempt}/${RATE_LIMIT_RETRIES} in ${backoff}ms`)
        await wait(backoff)
        continue
      }
      if (lane === ERR_TRANSIENT && transientAttempt < TRANSIENT_RETRIES) {
        transientAttempt++
        await wait(TRANSIENT_STEP_MS * transientAttempt)
        continue
      }
      if (lane === ERR_RATE_LIMIT) {
        const err = qqError(describeSendError(e))
        err.code = ERR_RATE_LIMIT
        err.lane = lane
        err.cause = e
        throw err
      }
      if (e && typeof e === 'object' && e.lane === undefined) e.lane = lane
      throw e
    }
  }
}

/**
 * Sends text, split into `chunkChars` pieces `chunkDelayMs` apart.
 *
 * Returns `{ chunks, sent, passiveSent, activeSent }`. On failure the error
 * carries `remaining` (the chunk texts that still need to go out) and `sent`
 * (how many landed) so the outbox retries only the tail.
 */
export async function sendText({
  creds,
  scope = 'c2c',
  peer,
  text,
  msgId,
  passive = true,
  chunkChars,
  chunkDelayMs,
  sleep,
  signal,
  log,
}) {
  const c = credsOf(creds)
  const wait = typeof sleep === 'function' ? sleep : defaultSleep
  const planned = planChunks(text, { chars: chunkChars ?? DEFAULT_CHUNK_CHARS, scope })
  if (planned.length === 0) return { chunks: [], sent: 0, passiveSent: 0, activeSent: 0 }
  const gap = Number.isFinite(Number(chunkDelayMs)) ? Number(chunkDelayMs) : DEFAULT_CHUNK_DELAY_MS

  let passiveSent = 0
  let activeSent = 0
  if (passive && msgId && planned.some((p) => !p.passive)) {
    const passiveCount = planned.filter((p) => p.passive).length
    log?.(`被动回复额度 ${passiveCount}/${planned.length} 片；其余 ${planned.length - passiveCount} 片作为主动消息发送`)
  }
  for (let i = 0; i < planned.length; i++) {
    if (i > 0) await wait(gap)
    let usePassive = Boolean(passive && msgId && planned[i].passive)
    for (let attempt = 0; ; attempt++) {
      const body = {
        content: planned[i].text,
        msg_type: MSG_TEXT,
        ...(usePassive ? { msg_id: msgId, msg_seq: nextMsgSeq() } : {}),
      }
      try {
        await sendBody({ creds: c, scope, peer, body, sleep: wait, signal, log })
        if (usePassive) passiveSent++
        else activeSent++
        break
      } catch (e) {
        const lane = e?.lane ?? classifyError(e)
        if (lane === ERR_PASSIVE_EXPIRED && usePassive && attempt === 0) {
          // The msg_id went stale between receipt and reply: resend this chunk as
          // an active message (subject to the active-message quota) instead of
          // losing it.
          log?.(`passive reply refused (${describeSendError(e)}); resending as an active message`)
          usePassive = false
          continue
        }
        if (e && typeof e === 'object' && !e.remaining) {
          e.remaining = planned.slice(i).map((p) => p.text)
          e.sent = passiveSent + activeSent
        }
        throw e
      }
    }
  }
  return { chunks: planned.map((p) => p.text), sent: passiveSent + activeSent, passiveSent, activeSent }
}

/**
 * Sends a QQ Markdown message (msg_type 2) with an optional command keyboard.
 * The body carries `markdown.content` (never a top-level `content`). Passive
 * replies that have gone stale downgrade to an active message once, matching
 * `sendText`.
 */
export async function sendMarkdownWithKeyboard({
  creds,
  scope = 'c2c',
  peer,
  markdown,
  keyboard,
  msgId,
  passive = true,
  sleep,
  signal,
  log,
}) {
  const c = credsOf(creds)
  const wait = typeof sleep === 'function' ? sleep : defaultSleep
  let usePassive = Boolean(passive && msgId)
  for (let attempt = 0; ; attempt++) {
    const body = {
      msg_type: MSG_MARKDOWN,
      markdown: { content: String(markdown || '') },
      ...(keyboard ? { keyboard } : {}),
      ...(usePassive ? { msg_id: msgId, msg_seq: nextMsgSeq() } : {}),
    }
    try {
      await sendBody({ creds: c, scope, peer, body, sleep: wait, signal, log })
      return {
        msg_type: MSG_MARKDOWN,
        sent: 1,
        passiveSent: usePassive ? 1 : 0,
        activeSent: usePassive ? 0 : 1,
      }
    } catch (e) {
      const lane = e?.lane ?? classifyError(e)
      if (lane === ERR_PASSIVE_EXPIRED && usePassive && attempt === 0) {
        log?.(`passive markdown reply refused (${describeSendError(e)}); resending as an active message`)
        usePassive = false
        continue
      }
      throw e
    }
  }
}

/**
 * Uploads and sends one local file (image/video/file), optional caption.
 * `caption` rides in the SAME message as the media, so it costs one passive
 * reply slot instead of two.
 */
export async function sendMediaFile({
  creds,
  scope = 'c2c',
  peer,
  filePath,
  caption,
  maxFileMB,
  msgId,
  passive = true,
  sleep,
  signal,
  log,
}) {
  const c = credsOf(creds)
  const st = statSync(filePath)
  if (!st.isFile()) {
    const err = qqError(`media path is not a file: ${filePath}`)
    err.code = ERR_MEDIA_NOT_FILE
    throw err
  }
  const limit = Number(maxFileMB) > 0 ? Number(maxFileMB) : 20
  if (st.size > limit * 1024 * 1024) {
    const err = qqError(`文件超过 ${limit} MB 上限（${st.size} bytes）`)
    err.code = 'E_MEDIA_TOO_LARGE'
    throw err
  }

  const token = await tokenFor(c)
  const upload = await uploadFile({
    baseUrl: c.baseUrl,
    token,
    scope,
    peer,
    filePath,
    fileName: basename(filePath),
    fileType: mediaFileTypeForPath(filePath),
    botAgent: c.botAgent,
    signal,
    log,
  })
  if (!upload.fileInfo) throw qqError('上传没有返回 file_info（无法发送）')

  const usePassive = Boolean(passive && msgId)
  const body = {
    msg_type: MSG_MEDIA,
    media: { file_info: upload.fileInfo },
    ...(caption ? { content: String(caption) } : {}),
    ...(usePassive ? { msg_id: msgId, msg_seq: nextMsgSeq() } : {}),
  }
  try {
    await sendBody({ creds: c, scope, peer, body, sleep, signal, log })
  } catch (e) {
    const lane = e?.lane ?? classifyError(e)
    if (lane === ERR_PASSIVE_EXPIRED && usePassive) {
      log?.(`passive media reply refused (${describeSendError(e)}); resending as an active message`)
      const active = { ...body }
      delete active.msg_id
      delete active.msg_seq
      await sendBody({ creds: c, scope, peer, body: active, sleep, signal, log })
      return { kind: 'media', fileInfo: upload.fileInfo, via: upload.via, passive: false }
    }
    throw e
  }
  return { kind: 'media', fileInfo: upload.fileInfo, via: upload.via, passive: usePassive }
}

/** Shows "typing…" in the QQ client (C2C only; groups have no input_notify). */
export async function sendTyping({ creds, peer, scope = 'c2c', seconds, signal, log }) {
  const c = credsOf(creds)
  if (scope !== 'c2c') return { skipped: 'group' }
  try {
    const token = await tokenFor(c)
    await sendInputNotify({ baseUrl: c.baseUrl, token, peer, seconds, botAgent: c.botAgent, signal })
    return { ok: true }
  } catch (e) {
    // Typing is decoration: never let it break or delay a dispatch.
    log?.(`typing indicator failed: ${e instanceof Error ? e.message : String(e)}`)
    return { ok: false }
  }
}
