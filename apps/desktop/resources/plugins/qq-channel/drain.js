// qq/drain.js — the outbox drain.
//
// Split out of backend.js (which was drifting past the file-size ceiling) but
// still owned by the backend: the drain is the retry half of the same send path
// the pi-extension writes to. It runs on a timer, after every run (`agentSettled`)
// and after each inbound message.
//
// Rules that matter:
//   • nothing is dropped on a throttled/session-not-ready failure — those are
//     not attempts, the platform will accept the message later;
//   • a rate limit only parks the bot that hit it (the cooldown lives in
//     `state.bots[id].rateLimitedUntil`), so a throttled bot cannot stall
//     another bot's queued replies (shared plan §3.5: bots are independent);
//   • a reply that failed mid-way is re-queued as its REMAINING chunks only, so
//     the delivered part is never sent twice;
//   • the file is re-read before writing, because the extension may have
//     appended a new entry while we were sending;
//   • an entry whose bot was deleted or disabled can never be delivered →
//     consumed, with one log line (it must not block the queue forever).

import { isRetryWithoutAttempt } from './protocol.js'
import { describeSendError, passiveUsable, sendMediaFile, sendText } from './outbound.js'

/** After a rate limit the drain waits this long before trying again. */
export const RATE_LIMIT_COOLDOWN_MS = 3 * 60 * 1000
/** Attempts (real failures only) before an entry is abandoned. */
export const OUTBOX_MAX_ATTEMPTS = 20

/** Identity of one queue entry (stable while the drain rewrites the file). */
export function outboxKey(e) {
  return `${String(e?.kind)}|${String(e?.botId)}|${String(e?.peer)}|${Number(e?.ts) || 0}|${String(e?.text ?? e?.path)}`
}

/**
 * @param deps.dataDir      pack data dir
 * @param deps.config       () => { enabled, baseUrl }
 * @param deps.bots         { list, find, ready, creds }
 * @param deps.sessions     { active(baseRoomKey), read(sessionId) } — the
 *                          backend applies the `/new` rotation inside `active`
 * @param deps.state        { read(), patchBot(id, patch) }
 * @param deps.outbox       { read(), write(entries) }
 * @param deps.sleep        optional (ms) => Promise — test seam for backoff waits;
 *                          undefined keeps the real timers
 * @param deps.log          (...args) => void
 */
export function createDrainer(deps) {
  let inFlight = null

  async function drain() {
    if (inFlight) return inFlight
    inFlight = drainInner().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  async function drainInner() {
    const cfg = deps.config()
    if (!cfg.enabled) return 0
    const st = deps.state.read()
    const entries = deps.outbox.read()
    if (entries.length === 0) return 0
    const bots = deps.bots.list()
    const deliveredKeys = new Set()
    const consumedKeys = new Set()
    const upserts = new Map()
    /** botId → cooldown from a rate limit hit during THIS drain. */
    const cooled = new Map()
    let delivered = 0

    for (const e of entries) {
      const key = outboxKey(e)
      const bot = deps.bots.find(bots, e.botId)
      const peer = String(e.peer || '')
      if (!bot || !deps.bots.ready(bot) || !peer) {
        consumedKeys.add(key)
        deps.log(`outbox entry dropped (bot ${String(e.botId) || 'unknown'} unavailable)`)
        continue
      }
      // Throttling is not the entry's fault, and it is per bot: skip only the
      // entries of the bot that is cooling down.
      const until = Math.max(Number(st.bots?.[bot.id]?.rateLimitedUntil) || 0, cooled.get(bot.id) || 0)
      if (until > Date.now()) continue
      const session = deps.sessions.read(deps.sessions.active(`${bot.id}|${peer}`))
      const passive = passiveUsable({
        msgId: session?.lastMsgId,
        scope: session?.scope || 'c2c',
        receivedAt: session?.lastInboundAt,
      })
      const ctx = {
        creds: deps.bots.creds(bot, cfg.baseUrl),
        scope: session?.scope || (peer.startsWith('g:') ? 'group' : 'c2c'),
        peer: peer.replace(/^[ug]:/, ''),
        msgId: passive ? session?.lastMsgId : '',
        passive,
        chunkChars: bot.chunkChars,
        chunkDelayMs: bot.chunkDelayMs,
        sleep: deps.sleep,
        log: () => {},
      }
      try {
        if (e.kind === 'file') {
          await sendMediaFile({ ...ctx, filePath: String(e.path || ''), caption: String(e.caption || ''), maxFileMB: bot.maxFileMB })
        } else {
          await sendText({ ...ctx, text: String(e.text || '') })
        }
        delivered++
        deliveredKeys.add(key)
      } catch (err) {
        const noAttempt = isRetryWithoutAttempt(err)
        if (noAttempt) {
          cooled.set(bot.id, Date.now() + RATE_LIMIT_COOLDOWN_MS)
          deps.state.patchBot(bot.id, { rateLimitedUntil: cooled.get(bot.id) })
        }
        const attempts = noAttempt ? Number(e.attempts) || 0 : (Number(e.attempts) || 0) + 1
        if (attempts > OUTBOX_MAX_ATTEMPTS) {
          deps.log(`outbox entry dropped after ${attempts} attempts: ${describeSendError(err)}`)
          consumedKeys.add(key)
          continue
        }
        const rest = Array.isArray(err?.remaining) ? err.remaining : null
        if (e.kind === 'text' && rest && rest.length > 0) {
          // Only the undelivered tail goes back: the earlier chunks landed. It
          // goes back as ONE entry, because the entry key is derived from the
          // text: a repeated reply splits into identically-sized chunks, and
          // separate entries for equal chunks collapse onto one key — losing
          // every chunk but one. The retry re-splits the joined tail the same
          // way (chunkText is deterministic), so nothing is lost or reordered.
          upserts.set(key, { ...e, text: rest.join(''), attempts, lastError: describeSendError(err) })
        } else {
          upserts.set(key, { ...e, attempts, lastError: describeSendError(err) })
        }
        if (!noAttempt) deps.state.patchBot(bot.id, { lastError: describeSendError(err), lastErrorAt: Date.now() })
      }
    }

    const merged = []
    const seen = new Set()
    for (const e of deps.outbox.read()) {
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
    for (const [key, entry] of upserts) if (!seen.has(key)) merged.push(entry)
    deps.outbox.write(merged)
    if (delivered > 0 || merged.length !== entries.length) {
      deps.log(`outbox: delivered ${delivered}, pending ${merged.length}`)
    }
    return delivered
  }

  return { drain }
}
