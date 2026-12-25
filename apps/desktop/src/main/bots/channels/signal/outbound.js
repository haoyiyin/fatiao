// outbound.js — stateless senders for the Signal channel.
//
// Everything here talks to a *live* signal-cli JSON-RPC session, so the only
// caller is backend.js (the single owner of the daemon process). The
// extension runs in a different seat and cannot hold the account lock —
// signal-cli locks the account directory — so it hands its reply to the outbox
// instead (see extension.js).
//
// Errors carry a `code` so callers can route them:
//   E_RATE_LIMIT   server throttled us (-5) → retry later, do NOT age the entry
//   E_UNTRUSTED    the peer's safety number changed (-4) → never auto-retry
//   E_SIGNAL_DOWN  daemon gone / request timed out → retry later, do NOT age
//   E_MEDIA_TOO_LARGE / E_MEDIA_NOT_FILE → permanent, tell the user

import { accessSync, realpathSync, statSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'

import {
  DEFAULT_CHUNK_CHARS,
  DEFAULT_CHUNK_DELAY_MS,
  ERR_MEDIA_TOO_LARGE,
  ERR_NO_ACCOUNT,
  ERR_RATE_LIMIT,
  ERR_SIGNAL_DOWN,
  ERR_UNTRUSTED,
  RPC_ERR_RATE_LIMIT,
  RPC_ERR_UNTRUSTED,
  buildSendParams,
  buildTypingParams,
  chunkText,
  retryAfterMs,
} from './protocol.js'

const defaultSleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

/** Rework of a `-5`: bounded in-band backoff before giving the outbox a chance. */
const RATE_LIMIT_RETRIES = 2
const RATE_LIMIT_STEP_MS = 5000
const RATE_LIMIT_MAX_MS = 20_000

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

/** Maps a JSON-RPC failure onto the pack's error taxonomy. */
export function classifySendError(e) {
  if (!e || typeof e !== 'object') {
    return { code: ERR_SIGNAL_DOWN, retryable: true, agesEntry: false }
  }
  if (e.code === ERR_SIGNAL_DOWN) return { code: ERR_SIGNAL_DOWN, retryable: true, agesEntry: false }
  const rpcCode = Number(e.rpcCode)
  if (rpcCode === RPC_ERR_RATE_LIMIT) {
    // `sendOnce` re-throws its own rate-limit error (already carrying the hint);
    // the raw JSON-RPC error carries it inside `rpcData`.
    const hinted = Number(e.retryAfterMs) > 0 ? Number(e.retryAfterMs) : retryAfterMs(e.rpcData)
    return { code: ERR_RATE_LIMIT, retryable: true, agesEntry: false, retryAfterMs: hinted }
  }
  if (rpcCode === RPC_ERR_UNTRUSTED) return { code: ERR_UNTRUSTED, retryable: false, agesEntry: true }
  // Everything else is a real failure (unknown recipient, malformed request):
  // age the entry so a permanently broken message cannot loop forever.
  return { code: e.code || 'E_RPC', retryable: false, agesEntry: true }
}

function rateLimitError(e) {
  const err = new Error(`signal rate limited: ${e?.message || 'send failed'}`)
  err.code = ERR_RATE_LIMIT
  err.rpcCode = RPC_ERR_RATE_LIMIT
  err.retryAfterMs = retryAfterMs(e?.rpcData)
  return err
}

function untrustedError(e) {
  const err = new Error(`signal: 对方的安全号码已变更，消息未发送（${e?.message || ''}）`)
  err.code = ERR_UNTRUSTED
  err.rpcCode = RPC_ERR_UNTRUSTED
  return err
}

/**
 * Sends one `send` request, retrying a rate limit a bounded number of times
 * (`rateLimitRetries: 0` hands the decision to the caller's retry lane).
 * A dead daemon is never retried here: the caller parks the entry in the outbox
 * and tries again later.
 */
async function sendOnce({ rpc, params, timeoutMs, sleep, rateLimitRetries }) {
  const wait = typeof sleep === 'function' ? sleep : defaultSleep
  const maxRetries = Number.isFinite(Number(rateLimitRetries)) ? Number(rateLimitRetries) : RATE_LIMIT_RETRIES
  let attempt = 0
  for (;;) {
    try {
      return await rpc.request('send', params, { timeoutMs })
    } catch (e) {
      if (e?.code === ERR_SIGNAL_DOWN) throw e
      if (Number(e?.rpcCode) === RPC_ERR_RATE_LIMIT && attempt < maxRetries) {
        attempt++
        const hinted = retryAfterMs(e?.rpcData)
        const backoff = Math.min(RATE_LIMIT_MAX_MS, hinted || RATE_LIMIT_STEP_MS * attempt)
        console.warn(`[signal] send rate limited (-5), retry ${attempt}/${maxRetries} in ${backoff}ms`)
        await wait(backoff)
        continue
      }
      if (Number(e?.rpcCode) === RPC_ERR_RATE_LIMIT) throw rateLimitError(e)
      if (Number(e?.rpcCode) === RPC_ERR_UNTRUSTED) throw untrustedError(e)
      throw e
    }
  }
}

function noAccountError() {
  const err = new Error('signal: 缺少发送账号（多账号模式下必须指定 account）')
  err.code = ERR_NO_ACCOUNT
  return err
}

/**
 * Sends text, split into `chunkChars` pieces with `chunkDelayMs` between them.
 * Resolves with the chunk list that was sent. On failure the thrown error
 * carries `remaining` (the chunks that were NOT delivered) so the outbox can
 * queue only those — re-sending the whole text would duplicate delivered parts.
 *
 * `account` is the sender identity: the shared daemon serves every account, so
 * a send without one is refused (never guess a sender).
 */
export async function sendText({ rpc, peer, account, text, chunkChars, chunkDelayMs, sleep, timeoutMs, rateLimitRetries }) {
  const acc = typeof account === 'string' ? account.trim() : ''
  if (!acc) throw noAccountError()
  const chunks = chunkText(text, chunkChars ?? DEFAULT_CHUNK_CHARS)
  if (chunks.length === 0) return { chunks }
  const wait = typeof sleep === 'function' ? sleep : defaultSleep
  const gap = Number.isFinite(Number(chunkDelayMs)) ? Number(chunkDelayMs) : DEFAULT_CHUNK_DELAY_MS
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) await wait(gap)
    try {
      await sendOnce({
        rpc,
        params: buildSendParams({ recipient: peer, message: chunks[i], account: acc }),
        timeoutMs,
        sleep: wait,
        rateLimitRetries,
      })
    } catch (e) {
      if (e && typeof e === 'object' && !e.remaining) e.remaining = chunks.slice(i)
      throw e
    }
  }
  return { chunks }
}

function tooLargeError(size, maxFileMB) {
  const limit = Math.floor(maxFileMB * 1024 * 1024)
  const err = new Error(`文件超过上限：${size} 字节 > ${limit} 字节（maxFileMB=${maxFileMB}）`)
  err.code = ERR_MEDIA_TOO_LARGE
  err.size = size
  err.maxFileMB = maxFileMB
  return err
}

/**
 * Sends one local file as an attachment. The caption (when present) rides in the
 * SAME message — signal-cli turns `message` + `attachments` into one outgoing
 * message, and a separate text send would arrive as a second bubble.
 */
export async function sendMediaFile({ rpc, peer, account, filePath, caption, maxFileMB = 25, sleep, timeoutMs, rateLimitRetries }) {
  const acc = typeof account === 'string' ? account.trim() : ''
  if (!acc) throw noAccountError()
  const st = statSync(filePath)
  if (!st.isFile()) {
    const err = new Error(`不是文件: ${filePath}`)
    err.code = 'E_MEDIA_NOT_FILE'
    throw err
  }
  const limit = Number(maxFileMB) > 0 ? Number(maxFileMB) : 25
  if (st.size > limit * 1024 * 1024) throw tooLargeError(st.size, limit)
  // Readability check up front: a file that vanished between stat and send would
  // otherwise surface as an opaque signal-cli error. (signal-cli reads the bytes
  // itself — never load a 25 MB attachment into our own memory just to test it.)
  accessSync(filePath)

  await sendOnce({
    rpc,
    params: buildSendParams({ recipient: peer, message: typeof caption === 'string' ? caption : '', attachments: [filePath], account: acc }),
    timeoutMs,
    sleep,
    rateLimitRetries,
  })
  return { name: basename(filePath), size: st.size }
}

/**
 * Sends a typing indicator. signal-cli shows it for 15 seconds unless a STOP is
 * sent (SendTypingCommand help), so this is fire-and-forget: started when the
 * run is dispatched and stopped when it settles. Multi-account mode needs the
 * sender `account` here too.
 */
export async function sendTyping({ rpc, peer, account, stop = false }) {
  const acc = typeof account === 'string' ? account.trim() : ''
  if (!acc) throw noAccountError()
  return rpc.request('sendTyping', buildTypingParams({ recipient: peer, stop, account: acc }), { timeoutMs: 10_000 })
}

export const OUTBOUND_LIMITS = { RATE_LIMIT_RETRIES, RATE_LIMIT_STEP_MS, RATE_LIMIT_MAX_MS }
