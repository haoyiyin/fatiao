// drain.js — the outbox drain: re-sending what the pi-extension could not.
//
// The pi-extension flushes the final reply, but iLink can refuse it (`-2`
// rate limit / stale session) while the runtime still has a live poll loop.
// Rather than dropping the message, the extension appends it to
// data/channels/wechat/outbox.json and the runtime drains the queue on every
// poll cycle (and the extension kicks a drain once per run at agent_settled).
//
// Rules that matter (ported verbatim from the standalone pack):
//   * read-merge-write: entries the extension appended while we were sending
//     must survive (a blind snapshot write would clobber them)
//   * single flight: the poll tick and the settle hook both call this, and two
//     concurrent drains would send the same entry twice
//   * a rate limit / stale session is NOT an attempt: it parks the queue for a
//     cooldown and leaves the attempt counters alone
//   * a text entry that only partly went out keeps exactly the unsent chunks
//     (`err.remaining`), so the user never sees a chunk twice

import { ERR_RATE_LIMIT, ERR_SESSION_NOT_READY } from './protocol.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { sendMediaFile, sendText } from './outbound.js'

/** Entries give up after this many real failures (rate limits do not count). */
export const MAX_ATTEMPTS = 20
/** iLink send quota can stay exhausted for a long time; do not hammer it. */
export const RATE_LIMIT_COOLDOWN_MS = 3 * 60 * 1000
/** A stale session clears as soon as the peer messages the bot again. */
export const SESSION_NOT_READY_COOLDOWN_MS = 20_000

/** Identity of one queue entry (stable while the drain rewrites the file). */
export function outboxKey(e) {
  return `${String(e.kind)}|${String(e.peer)}|${Number(e.ts) || 0}|${String(e.text ?? e.path)}`
}

/**
 * @param deps {{
 *   readConfig: () => object,
 *   readState: () => object,
 *   writeState: (patch: object) => void,
 *   log?: (message: string) => void,
 *   warn?: (message: string) => void,
 *   describe?: (e: unknown) => string,
 * }}
 */
export function createDrainer(deps) {
  const {
    dataDir,
    readConfig,
    readState,
    writeState,
    log = () => {},
    warn = () => {},
    describe = (e) => (e instanceof Error ? e.message : String(e)),
  } = deps

  let inFlight = null

  /**
   * Process-wide single-flight keyed by the data dir. The poll loop's drainer and
   * the pack pi-extension's drainer are DIFFERENT module instances in the same
   * process for inproc sessions; without a shared lock they would send the same
   * queued entry twice. (The worker seat is a different process and is gated out
   * of draining altogether — hooks.js.)
   */
  function sharedLockKey() {
    return `__fatiaoWechatDrain:${dataDir()}`
  }

  /** Queue depth (shown in the status card). */
  function queueDepth() {
    try {
      return readOutbox(dataDir()).length
    } catch {
      return 0
    }
  }

  function drain() {
    if (inFlight) return inFlight
    const g = globalThis
    const key = sharedLockKey()
    if (g[key]) return g[key]
    const p = drainInner().finally(() => {
      if (g[key] === p) delete g[key]
      if (inFlight === p) inFlight = null
    })
    inFlight = p
    g[key] = p
    return p
  }

  async function drainInner() {
    const cfg = readConfig()
    if (!cfg.enabled || !cfg.botToken) return 0
    if ((Number(readState().rateLimitedUntil) || 0) > Date.now()) return 0
    const entries = readOutbox(dataDir())
    if (entries.length === 0) return 0

    const deliveredKeys = new Set()
    const consumedKeys = new Set()
    const upserts = new Map()
    let delivered = 0
    let rateLimited = false

    for (const e of entries) {
      const key = outboxKey(e)
      if (rateLimited) continue
      const peer = String(e.peer || '')
      if (!peer) {
        consumedKeys.add(key)
        continue
      }
      const ctx = { baseUrl: cfg.baseUrl, token: cfg.botToken, peer, botAgent: cfg.botAgent || undefined }
      try {
        if (e.kind === 'file') {
          await sendMediaFile({ ...ctx, filePath: String(e.path), caption: String(e.caption ?? ''), maxFileMB: cfg.maxFileMB })
        } else {
          await sendText({ ...ctx, text: String(e.text), chunkChars: cfg.chunkChars, chunkDelayMs: cfg.chunkDelayMs })
        }
        delivered++
        deliveredKeys.add(key)
      } catch (err) {
        const isRateLimit = err?.code === ERR_RATE_LIMIT
        const notReady = err?.code === ERR_SESSION_NOT_READY
        if (isRateLimit || notReady) {
          rateLimited = true
          writeState({ rateLimitedUntil: Date.now() + (notReady ? SESSION_NOT_READY_COOLDOWN_MS : RATE_LIMIT_COOLDOWN_MS) })
        }
        // Neither is an attempt: the account is throttled / the session is stale,
        // our entry is fine — only real failures may age an entry out.
        const attempts = isRateLimit || notReady ? Number(e.attempts) || 0 : (Number(e.attempts) || 0) + 1
        if (attempts > MAX_ATTEMPTS) {
          warn(`outbox entry dropped after ${attempts} attempts: ${describe(err)}`)
          consumedKeys.add(key)
          continue
        }
        if (e.kind === 'text') {
          const remaining = Array.isArray(err?.remaining) && err.remaining.length ? err.remaining : [String(e.text)]
          if (remaining.length === 1 && remaining[0] === String(e.text)) {
            upserts.set(key, { ...e, attempts, lastError: describe(err) })
          } else {
            consumedKeys.add(key)
            for (const chunk of remaining) {
              const next = { ...e, text: chunk, attempts, lastError: describe(err) }
              upserts.set(outboxKey(next), next)
            }
          }
        } else {
          upserts.set(key, { ...e, attempts, lastError: describe(err) })
        }
      }
    }

    // Re-read before writing: entries the extension appended while we were sending
    // must survive.
    const merged = []
    const seen = new Set()
    for (const e of readOutbox(dataDir())) {
      const key = outboxKey(e)
      if (deliveredKeys.has(key) || consumedKeys.has(key)) continue
      const updated = upserts.get(key)
      if (updated) {
        merged.push(updated)
        seen.add(key)
        continue
      }
      merged.push(e)
    }
    for (const [key, entry] of upserts) {
      if (!seen.has(key)) merged.push(entry)
    }
    writeOutbox(dataDir(), merged)
    if (delivered > 0 || merged.length !== entries.length) {
      log(`outbox: delivered ${delivered}, pending ${merged.length}`)
    }
    return delivered
  }

  return { drain, queueDepth, outboxKey, MAX_ATTEMPTS }
}
