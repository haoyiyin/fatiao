// drain.js — the outbox drain: re-sending what the extension could not.
//
// The pi-extension flushes the final reply, but it can lose a race with Telegram's
// flood control (HTTP 429) while the backend still has a live poll loop. Rather
// than dropping the message, the extension appends it to data/outbox.json and the
// backend drains the queue on every poll cycle, pacing itself and backing off.
//
// Rules that matter (contract §3.8):
//   * read-merge-write: entries the extension appended while we were sending must
//     survive (a blind snapshot write would clobber them)
//   * a rate limit is NOT an attempt: it parks only the bot that hit it (the
//     cooldown lives in `state.json` under `bots[id].rateLimitedUntil`) and leaves
//     that bot's entry attempt counters alone, so a slow bot never ages messages
//     out and cannot stall another bot's queue
//   * a text entry that only partly went out keeps exactly the unsent chunks
//     (`err.remaining`), so the user never sees a chunk twice

import { parsePeerKey } from './protocol.js'
import { E_RATE_LIMITED } from './protocol.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { sendMediaFile, sendText } from './outbound.js'

/** Entries give up after this many real failures (rate limits do not count). */
const MAX_ATTEMPTS = 20

export function outboxKey(e) {
  return `${String(e.kind)}|${String(e.botId)}|${String(e.peerKey)}|${Number(e.ts) || 0}|${String(e.text ?? e.path)}`
}

/**
 * @param deps {{
 *   dataDir: () => string,
 *   readConfig: () => object,
 *   readBotState: (botId: string) => { rateLimitedUntil?: number },
 *   writeBotState: (botId: string, patch: object) => void,
 *   listBots: () => object[],
 *   rateLimitCooldownMs: number,
 *   log?: (message: string) => void,
 *   warn?: (message: string) => void,
 *   describe?: (e: unknown) => string,
 * }}
 */
export function createDrainer(deps) {
  const {
    dataDir,
    readConfig,
    readBotState,
    writeBotState,
    listBots,
    rateLimitCooldownMs,
    log = () => {},
    warn = () => {},
    describe = (e) => (e instanceof Error ? e.message : String(e)),
  } = deps

  const inFlight = new Map() // botId -> promise (single flight per bot)

  /** Queue depth of one bot (shown in the status card). */
  function queueDepth(botId) {
    try {
      return readOutbox(dataDir()).filter((e) => String(e.botId) === String(botId)).length
    } catch {
      return 0
    }
  }

  async function drain(bot) {
    if (!bot || inFlight.has(bot.id)) return 0
    const p = drainInner(bot).finally(() => inFlight.delete(bot.id))
    inFlight.set(bot.id, p)
    return p
  }

  async function drainInner(bot) {
    const cfg = readConfig()
    if (!cfg.enabled || !bot.enabled || !bot.secret.token) return 0
    if ((Number(readBotState(bot.id).rateLimitedUntil) || 0) > Date.now()) return 0
    const entries = readOutbox(dataDir())
    if (entries.length === 0) return 0

    const known = new Set(listBots().map((b) => b.id))
    const deliveredKeys = new Set()
    const consumedKeys = new Set()
    const upserts = new Map()
    let delivered = 0
    let rateLimited = false

    for (const e of entries) {
      const key = outboxKey(e)
      const entryBotId = String(e.botId)
      if (!known.has(entryBotId)) {
        // The bot was deleted while the entry sat in the queue: nothing can ever
        // deliver it, so drop it instead of aging it out for a day.
        consumedKeys.add(key)
        continue
      }
      if (entryBotId !== bot.id) continue
      if (rateLimited) continue
      const target = parsePeerKey(String(e.peerKey))
      if (!target) {
        consumedKeys.add(key)
        continue
      }
      try {
        if (e.kind === 'file') {
          await sendMediaFile({
            baseUrl: cfg.baseUrl,
            token: bot.secret.token,
            chatId: target.chatId,
            messageThreadId: target.messageThreadId,
            filePath: String(e.path),
            caption: String(e.caption ?? ''),
            maxFileMB: bot.maxFileMB,
          })
        } else {
          await sendText({
            baseUrl: cfg.baseUrl,
            token: bot.secret.token,
            chatId: target.chatId,
            messageThreadId: target.messageThreadId,
            text: String(e.text),
            chunkChars: bot.chunkChars,
            chunkDelayMs: bot.chunkDelayMs,
          })
        }
        delivered++
        deliveredKeys.add(key)
      } catch (err) {
        const rateLimit = err?.code === E_RATE_LIMITED
        if (rateLimit) {
          rateLimited = true
          writeBotState(bot.id, { rateLimitedUntil: Date.now() + rateLimitCooldownMs })
        }
        const attempts = rateLimit ? Number(e.attempts) || 0 : (Number(e.attempts) || 0) + 1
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
      log(`bot ${bot.id} outbox: delivered ${delivered}, pending ${merged.length}`)
    }
    return delivered
  }

  return { drain, queueDepth, outboxKey, MAX_ATTEMPTS }
}
