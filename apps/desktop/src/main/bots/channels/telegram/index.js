// channels/telegram/index.js — Telegram channel adapter (reference port).
//
// Ported verbatim from the standalone `telegram-channel` pack; the differences
// are exactly the ones the adapter contract requires:
//   * one runtime instance per load (no module-level mutable state) built by
//     createRuntime(deps) — start()/stop() own the poll loops;
//   * host calls go through deps (ensureSession / runAgent / cancelAgent);
//   * persona + 过程消息 come from the HOST bot record, not the channel;
//   * channel settings live in data/channels/telegram/config.json;
//   * session ids come from the pack's sticky map (core owns the roomKey).
//
// Responsibilities (the ONLY long-poller for these bots in the main seat):
//   1. start()/stop()           — bring up every enabled bot, tear them down
//   2. status() / service(…)    — PORT A surface for the pack UI
//   3. one getUpdates long-poll LOOP per enabled bot (multi-bot, cap 5)
//   4. inbound pipeline         — dedupe → policy → binding → session →
//                                 media landing → deps.runAgent
//   5. outbox drain + typing ticker
//   6. send-file tool           — outbound media for the current chat
//
// Outbound replies during a run are NOT sent here: hooks.js observes the run in
// the pi seat and sends through the same stateless outbound.js. This runtime only
// writes the room mapping the hooks read.

import { DedupeWindow, DOWNLOAD_MAX_MB, E_RATE_LIMITED, TELEGRAM_BASE_URL, TYPING_TICK_MS, isAbortLike, maskToken } from './protocol.js'
import { deleteWebhook, getMe, getUpdates, sendChatAction, sendText } from './outbound.js'
import { DeliveredStore, createInboundPipeline } from './inbound.js'
import { createCommands } from './commands.js'
import { createDrainer } from './drain.js'
import { createSendFileTool } from './sendfile.js'
import { createStore, idStr, str } from './store.js'
import {
  addBot,
  allowPeer,
  allowedUser,
  botForUi,
  botsForUi,
  getBot,
  listBots as listBotsOnDisk,
  nextBotId,
  patchBotRuntime,
  readBots,
  removeBot,
  setBotEnabled,
  updateBot,
} from './bots.js'
import { CHANNEL_APPENDIX, createHooks } from './hooks.js'

export const id = 'telegram'
export const label = { zh: 'Telegram', en: 'Telegram' }
export const caps = { bots: true, pair: false, brands: false, multiAccount: true }
export const promptAppendix = CHANNEL_APPENDIX

const POLL_GAP_MS = 250
const ERROR_BACKOFF_MS = 2_000
const MAX_BACKOFF_MS = 30_000
/** No successful poll for this long ⇒ tear the connection down and re-handshake. */
const WATCHDOG_MS = 90_000
/** A wedged agent run must not block the peer's next message forever. */
const RUN_STALE_MS = 5 * 60 * 1000
/** Keep a stale error visible for a moment even after a good cycle. */
const ERROR_LINGER_MS = 60_000
/** After a 429 on send, pause the drain (Telegram flood control is minutes-scale). */
const RATE_LIMIT_COOLDOWN_MS = 60_000
const MAX_INFLIGHT_DISPATCH = 8
/** deleteWebhook is best-effort: a slow call must never delay getMe/connected. */
const WEBHOOK_TIMEOUT_MS = 8_000

const sleep = (ms) => new Promise((resolveWhat) => setTimeout(resolveWhat, ms))

/** `message (op)` — the failing Bot API method, so logs are actionable. */
function describeError(e) {
  const base = e instanceof Error ? e.message : String(e)
  const op = e && typeof e === 'object' ? e.op : undefined
  return op && !base.includes(String(op)) ? `${base} (${op})` : base
}

export function createRuntime(deps) {
  const channel = id
  const store = createStore({ dataDir: deps.dataDir(channel), defaults: { baseUrl: TELEGRAM_BASE_URL } })

  // ── per-runtime state ──
  // Every mutation is guarded by a runner generation: a reload / bot toggle bumps
  // the generation and the old async loop exits instead of leaving a second
  // poller alive against the same bot token.

  /** botId -> runner { botId, gen, abort, running, connected, failures, … } */
  const runners = new Map()
  const dedupe = new DedupeWindow()
  let delivered = null // DeliveredStore, created once the data dir is bound
  const deniedLogged = new Set()
  const warnedKeys = new Set()
  const inFlight = new Set()

  function warnOnce(key, message) {
    if (warnedKeys.has(key)) return
    warnedKeys.add(key)
    deps.warn(message)
  }

  const readConfig = () => store.readConfig()
  const dataDir = () => store.dataDir
  const readBotStates = () => store.readBotStates()
  const readBotState = (botId) => store.readBotState(botId)
  const writeBotState = (botId, patch) => store.writeBotState(botId, patch)
  const readOffsets = () => store.readOffsets()
  const writeOffset = (botId, lastUpdateId) => store.writeOffset(botId, lastUpdateId)
  const listBots = () => listBotsOnDisk(dataDir())

  function notifyConnection(botId) {
    deps.notifyChange?.({ channel, kind: 'connection', botId })
  }

  function setConnected(runner, next) {
    if (!runner || runner.connected === next) return false
    runner.connected = next
    notifyConnection(runner.botId)
    return true
  }

  function recordError(botId, err) {
    // A long poll's client-side timeout is normal control flow, not a failure:
    // recording it would show "最近错误: This operation was aborted" on an idle bot.
    if (isAbortLike(err)) return
    const runner = runners.get(botId)
    if (runner) {
      runner.lastError = describeError(err)
      runner.lastErrorAt = Date.now()
    }
    notifyConnection(botId)
  }

  /** Called after a healthy cycle: drop a stale error once it has lingered. */
  function clearStaleError(botId) {
    const runner = runners.get(botId)
    if (runner && runner.lastError && Date.now() - Number(runner.lastErrorAt || 0) > ERROR_LINGER_MS) {
      runner.lastError = ''
      runner.lastErrorAt = 0
      void patchBotRuntime(dataDir(), botId, { lastError: '', lastErrorAt: 0 })
      notifyConnection(botId)
    }
  }

  /**
   * A DM the allowlist turned away. The sender is remembered on the bot record
   * so the page can offer 「允许 TA」 — an empty allowlist is fail-closed, and a
   * silent drop leaves the user staring at a mute bot. One console line per
   * (bot, sender); the ring entry is what the status page reads.
   */
  function noteDenied(botId, who) {
    const id = String(who || '').trim() || 'unknown'
    try {
      updateBot(dataDir(), botId, { lastDenied: { id, at: Date.now() } })
    } catch (e) {
      deps.warn(`bot ${botId}: could not record the denied sender: ${e instanceof Error ? e.message : String(e)}`)
    }
    deps.onInbound?.({ channel, kind: 'dropped', reason: 'not-allowed', detail: `sender ${id} is not in the allowlist`, botId, at: Date.now() })
    deps.notifyChange?.({ channel, kind: 'denied', botId })
    const key = `${botId}:${id}`
    if (deniedLogged.has(key)) return
    deniedLogged.add(key)
    deps.warn(`bot ${botId}: sender not in allowlist — ignored`)
  }

  /**
   * One Telegram bot credential may only live on one record. Moving a token (or
   * discovering the same botUserId) onto another host bot removes the previous
   * record, stops its runner, clears its sessions and releases its binding, so
   * two pollers never fight over the same token (HTTP 409).
   */
  async function takeoverDuplicateCredential(targetId, { token, botUserId, targetLabel } = {}) {
    const target = str(targetId)
    const tok = str(token).trim()
    const uid = idStr(botUserId)
    if (!tok && !uid) return []
    const toName = String(targetLabel || target || '其他 Bot')
    const taken = []
    for (const other of listBots()) {
      if (!other || other.id === target) continue
      const sameToken = tok !== '' && str(other.secret?.token).trim() === tok
      const sameUser = uid !== '' && str(other.botUserId) === uid
      if (!sameToken && !sameUser) continue
      const fromName = String(other.label || other.id)
      taken.push(other.id)
      await stopBot(other.id)
      try {
        removeBot(dataDir(), other.id)
      } catch (e) {
        if (e?.code !== 'E_BOT_NOT_FOUND') {
          warnOnce(`takeover-remove:${other.id}`, `could not remove duplicate Telegram bot '${other.id}': ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      try {
        deps.clearSessionContexts?.({ channel, botId: other.id })
      } catch (e) {
        warnOnce(`takeover-sessions:${other.id}`, `clearSessionContexts failed: ${describeError(e)}`)
      }
      try {
        deps.releaseBindingForAccount?.(channel, other.id, {
          toAccountId: target,
          detail: `Telegram ${sameToken ? '令牌' : 'Bot'} 已改由「${toName}」使用，原账号「${fromName}」已解绑`,
        })
      } catch (e) {
        warnOnce(`takeover-binding:${other.id}`, `releaseBindingForAccount failed: ${describeError(e)}`)
      }
    }
    return taken
  }

  /** Startup self-heal: one Telegram token may only live on one bot record.
   *  Keeps the newest record (createdAt, later row on tie) and takes over the duplicates. */
  async function dedupeExistingTokens() {
    const groups = new Map()
    for (const bot of listBots()) {
      const token = str(bot?.secret?.token).trim()
      if (!token) continue
      const list = groups.get(token) || []
      list.push(bot)
      groups.set(token, list)
    }
    for (const [token, bots] of groups) {
      if (bots.length <= 1) continue
      let winner = null
      let winnerCreatedAt = -Infinity
      for (const bot of bots) {
        const createdAt = Number(bot.createdAt) || 0
        if (!winner || createdAt >= winnerCreatedAt) {
          winner = bot
          winnerCreatedAt = createdAt
        }
      }
      if (!winner) continue
      await takeoverDuplicateCredential(winner.id, { token, targetLabel: winner.label })
    }
  }

  function requestedToken(input) {
    if (!input || typeof input !== 'object') return ''
    const raw = input.token !== undefined ? input.token : input.secret && typeof input.secret === 'object' ? input.secret.token : undefined
    if (typeof raw !== 'string') return ''
    const value = raw.trim()
    if (!value || /^[*•·]+$/.test(value)) return ''
    return value
  }

  /** Combined signal + short timeout so best-effort calls stay bounded. */
  function boundedSignal(signal, timeoutMs) {
    const ctrl = new AbortController()
    const onAbort = () => {
      try {
        ctrl.abort(signal?.reason)
      } catch {
        ctrl.abort()
      }
    }
    const timer = setTimeout(() => {
      try {
        ctrl.abort()
      } catch {
        /* already aborted */
      }
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    return {
      signal: ctrl.signal,
      cleanup: () => {
        clearTimeout(timer)
        if (signal) signal.removeEventListener?.('abort', onAbort)
      },
    }
  }

  // ── per-conversation serialization ──
  // Messages of one chat run in order, one at a time: the agent's own queue would
  // otherwise swallow the second message into the first run. Media download is
  // inside the chain, so a file never overtakes the message that came before it.

  const peerChains = new Map()
  const runChains = new Map()
  const runStartedAt = new Map()

  function chainPerPeer(key, fn) {
    const prev = peerChains.get(key) || Promise.resolve()
    const run = prev.then(fn, fn)
    const guard = run.catch(() => {})
    peerChains.set(key, guard)
    void guard.then(() => {
      if (peerChains.get(key) === guard) peerChains.delete(key)
    })
    return run
  }

  async function runSerialized(sessionId, fn) {
    const prev = runChains.get(sessionId)
    if (prev) {
      const startedAt = Number(runStartedAt.get(sessionId)) || 0
      if (Date.now() - startedAt < RUN_STALE_MS) {
        await prev.catch(() => {})
      } else {
        warnOnce(`stale:${sessionId}`, 'previous run still in flight after 5min; dispatching anyway')
      }
    }
    const p = fn()
    runStartedAt.set(sessionId, Date.now())
    const guard = p.catch(() => {})
    runChains.set(sessionId, guard)
    void guard.then(() => {
      if (runChains.get(sessionId) === guard) runChains.delete(sessionId)
      runStartedAt.delete(sessionId)
    })
    return p
  }

  function trackInFlight(promise) {
    if (inFlight.size >= MAX_INFLIGHT_DISPATCH) {
      warnOnce('inflight', `too many in-flight dispatches (${inFlight.size}); the run chain still serialises per chat`)
    }
    const p = promise.finally(() => inFlight.delete(p))
    inFlight.add(p)
  }

  // ── inbound pipeline (built once per runtime) ──

  const inboundPipeline = createInboundPipeline({
    channel,
    readConfig,
    dataDir: dataDir(),
    resolveAgentForBot: (ch, botId) => deps.resolveAgentForBot(ch, botId),
    roomKeyFor: (agentId, ch, botId, peerKey) => deps.roomKeyFor(agentId, ch, botId, peerKey),
    sessionIdFor: (roomKey, ch) => deps.sessionIdFor(roomKey, ch),
    rememberSessionId: (roomKey, sessionId, ch) => deps.rememberSessionId(roomKey, sessionId, ch),
    rememberSession: (record) => deps.rememberSession(record),
    sessionContext: (sessionId) => deps.sessionContext(sessionId),
    ensureSession: (sessionId, firstMessage, target) => deps.ensureSession(sessionId, firstMessage, target),
    runAgent: (args) => deps.runAgent(args),
    patchBotRuntime: (botId, patch) => patchBotRuntime(dataDir(), botId, patch),
    allowedUser: (bot, who) => allowedUser(bot, who),
    startTyping: (bot, room) => startTyping(bot, room),
    runSerialized,
    chainPerPeer,
    sendText,
    handleCommand: (bot, room, parsed, msg, agent, roomKey) => handleCommand(bot, room, parsed, msg, agent, roomKey),
    handleApprovalReply: (args) => deps.handleApprovalReply?.(args) ?? { handled: false },
    handleApprovalAction: (args) => deps.handleApprovalAction?.(args) ?? { handled: false },
    denied: noteDenied,
    downloadMaxMB: DOWNLOAD_MAX_MB,
    onInbound: (event) => deps.onInbound(event),
    warn: (message) => deps.warn(message),
  })

  const dispatchUpdate = (runner, bot, update) => inboundPipeline.dispatchUpdate(runner, bot, update)

  /** Creates the delivered-key store for the bound data dir. */
  function loadDelivered() {
    delivered = new DeliveredStore(dataDir()).load()
    return delivered
  }

  // ── runner lifecycle ──

  function currentBot(botId) {
    return getBot(dataDir(), botId)
  }

  function runnerOf(botId) {
    let runner = runners.get(botId)
    if (!runner) {
      runner = {
        botId,
        gen: 0,
        abort: null,
        running: false,
        connected: false,
        failures: 0,
        lastError: '',
        lastErrorAt: 0,
        lastPollOkAt: 0,
        lastInboundAt: 0,
      }
      runners.set(botId, runner)
    }
    return runner
  }

  function alive(runner) {
    return runner.running && runner.gen === runners.get(runner.botId)?.gen
  }

  /** Gateway + channel must be ON for any poller to exist. */
  function active() {
    const pack = deps.readConfig()
    const cfg = readConfig()
    return pack?.enabled !== false && cfg.enabled === true
  }

  /** Starts (or restarts) the poll loop of one bot. Idempotent while running. */
  function startBot(botId) {
    const bot = currentBot(botId)
    if (!bot) return null
    const runner = runnerOf(botId)
    if (runner.running) return runner
    if (!active() || !bot.enabled || !bot.secret.token) return runner
    runner.gen++
    runner.running = true
    runner.failures = 0
    runner.connected = false
    runner.abort = new AbortController()
    runner.lastPollOkAt = Date.now()
    const gen = runner.gen
    void botLoop(runner, gen).catch((e) => {
      if (gen === runner.gen) {
        runner.running = false
        recordError(botId, e)
      }
    })
    return runner
  }

  async function stopBot(botId) {
    const runner = runners.get(botId)
    if (!runner) return
    const wasActive = Boolean(runner.running || runner.connected)
    runner.gen++
    runner.running = false
    runner.connected = false
    if (runner.abort) {
      try {
        runner.abort.abort()
      } catch {
        /* already aborted */
      }
      runner.abort = null
    }
    if (wasActive) notifyConnection(botId)
    await sleep(0)
  }

  async function stopAll() {
    await Promise.all([...runners.keys()].map((botId) => stopBot(botId)))
  }

  /** Restarts a bot's loop so a settings change (token/policy) takes effect now. */
  async function restartBot(botId) {
    await stopBot(botId)
    const runner = runnerOf(botId)
    runner.lastError = ''
    runner.lastErrorAt = 0
    runner.failures = 0
    return startBot(botId)
  }

  /** Starts every enabled bot; stops loops whose bot disappeared or was disabled. */
  async function syncRunners() {
    const bots = listBots()
    const wanted = new Set()
    if (active()) {
      for (const bot of bots) {
        if (bot.enabled && bot.secret.token) {
          wanted.add(bot.id)
          startBot(bot.id)
        }
      }
    }
    for (const botId of [...runners.keys()]) {
      if (!wanted.has(botId)) await stopBot(botId)
    }
    // The dedupe store is loaded lazily; make sure it exists for dispatch.
    if (!delivered) delivered = new DeliveredStore(dataDir()).load()
  }

  // ── the long poll ──

  async function handshake(runner, bot) {
    const cfg = readConfig()
    const signal = runner.abort?.signal
    // A duplicate record with the same token must be gone before this runner can
    // poll/deleteWebhook on it; getMe later resolves same-botUserId collisions.
    await takeoverDuplicateCredential(bot.id, { token: bot.secret.token, botUserId: bot.botUserId, targetLabel: bot.label })
    const webhook = boundedSignal(signal, WEBHOOK_TIMEOUT_MS)
    try {
      // https://core.telegram.org/bots/api#deletewebhook — a leftover webhook makes
      // getUpdates answer 409 "can't use getUpdates method while webhook is active".
      await deleteWebhook({ baseUrl: cfg.baseUrl, token: bot.secret.token, signal: webhook.signal })
    } catch (e) {
      // Not fatal: if a webhook really is set, getUpdates will say 409 loudly and
      // the user sees it in the status card.
      warnOnce(`webhook:${bot.id}`, `deleteWebhook failed: ${describeError(e)}`)
    } finally {
      webhook.cleanup()
    }
    const me = await getMe({ baseUrl: cfg.baseUrl, token: bot.secret.token, signal })
    const userId = idStr(me?.id)
    const username = str(me?.username)
    await takeoverDuplicateCredential(bot.id, { token: bot.secret.token, botUserId: userId, targetLabel: bot.label })
    if (bot.botUserId !== userId || bot.botUsername !== username) {
      patchBotRuntime(dataDir(), bot.id, { botUserId: userId, botUsername: username })
    }
    runner.connected = true
    runner.failures = 0
    runner.lastError = ''
    runner.lastErrorAt = 0
    patchBotRuntime(dataDir(), bot.id, { lastError: '', lastErrorAt: 0 })
    notifyConnection(bot.id)
    return { userId, username }
  }

  async function botLoop(runner, gen) {
    // Offset is read from disk once: from then on the runner owns the cursor and
    // advances it after every handled batch.
    runner.offset = Number(readOffsets()[runner.botId]) || 0
    const signal = runner.abort?.signal
    let bot = currentBot(runner.botId)
    if (!bot) return
    try {
      await handshake(runner, bot)
    } catch (e) {
      if (isAbortLike(e)) return
      recordError(runner.botId, e)
    }

    while (alive(runner) && gen === runner.gen && !signal.aborted) {
      bot = currentBot(runner.botId)
      const cfg = readConfig()
      if (!bot || !bot.enabled || !cfg.enabled || !bot.secret.token || deps.readConfig()?.enabled === false) break
      const startedAt = Date.now()
      // Watchdog: the client deadline already bounds each call, but a transport that
      // keeps dying silently would leave the bot "connected" and mute — force a
      // fresh handshake once nothing has succeeded for the whole window.
      if (runner.lastPollOkAt && startedAt - runner.lastPollOkAt > WATCHDOG_MS) {
        warnOnce(`watchdog:${runner.botId}`, 'no successful poll within the watchdog window — reconnecting')
        runner.lastPollOkAt = startedAt
        try {
          await handshake(runner, bot)
        } catch (e) {
          recordError(runner.botId, e)
        }
      }
      let updates = null
      try {
        updates = await getUpdates({
          baseUrl: cfg.baseUrl,
          token: bot.secret.token,
          offset: Number(runner.offset) + 1,
          signal,
        })
      } catch (e) {
        if (!alive(runner) || gen !== runner.gen) break
        if (isAbortLike(e)) continue
        runner.failures++
        setConnected(runner, false)
        recordError(runner.botId, e)
        const rateLimited = e?.code === E_RATE_LIMITED
        const retryAfter = Number(e?.retryAfter) || 0
        const backoff = rateLimited
          ? Math.max(RATE_LIMIT_COOLDOWN_MS, retryAfter * 1000)
          : Math.min(MAX_BACKOFF_MS, ERROR_BACKOFF_MS * 2 ** Math.min(runner.failures - 1, 4))
        warnOnce(
          `poll:${runner.botId}:${e?.tgCode || e?.httpStatus || 'net'}`,
          `getUpdates failed (${describeError(e)}); backing off ${backoff}ms`,
        )
        await sleep(backoff)
        continue
      }
      if (!alive(runner) || gen !== runner.gen) break

      if (!runner.connected) setConnected(runner, true)
      runner.failures = 0
      runner.lastPollOkAt = Date.now()
      clearStaleError(runner.botId)

      // getUpdates answers an ARRAY (https://core.telegram.org/bots/api#getupdates);
      // anything else means the endpoint (or a proxy in front of it) is broken, and
      // silently treating it as "no updates" would leave the bot mute and healthy.
      if (!Array.isArray(updates)) {
        recordError(runner.botId, new Error(`getUpdates returned ${typeof updates} instead of an array`))
        await sleep(ERROR_BACKOFF_MS)
        continue
      }
      const list = updates
      let highest = Number(runner.offset) || 0
      for (const update of list) {
        const id = Number(update?.update_id)
        if (!Number.isFinite(id)) continue
        if (id > highest) highest = id
        const key = `${runner.botId}:${id}`
        // Identity dedupe is primary: Telegram always sends update_id, and it is
        // the only safe key (two identical "ok" messages are both legitimate).
        if (dedupe.isDuplicate(key) || delivered?.has(key)) continue
        // Persist BEFORE the (long) dispatch: a crash mid-run must not replay it.
        delivered?.remember(key)
        trackInFlight(
          dispatchUpdate(runner, bot, update).catch((e) => {
            recordError(runner.botId, e)
            // A broken dispatch must be visible: the update is already consumed.
            warnOnce(`dispatch:${runner.botId}:${describeError(e)}`, `dispatch failed: ${describeError(e)}`)
          }),
        )
      }
      // Cursor persists ONLY after the batch has been handed off.
      if (highest > (Number(runner.offset) || 0)) {
        runner.offset = highest
        writeOffset(runner.botId, highest)
      }
      // Retry anything the hooks could not send, on the poll cadence.
      void drainOutbox(bot).catch(() => {})
      const elapsed = Date.now() - startedAt
      if (elapsed < POLL_GAP_MS) await sleep(POLL_GAP_MS - elapsed)
    }
    if (gen === runner.gen) runner.running = false
  }

  // ── pack-answered commands + typing (commands.js) ──

  const commands = createCommands({
    channel,
    readConfig,
    sessionIdFor: (roomKey, ch) => deps.sessionIdFor(roomKey, ch),
    rotateRoom: (roomKey, ch) => deps.rotateRoom(roomKey, ch),
    botState: (bot) => botStatus(bot).state,
    progressLevelFor: (agent) => deps.progressLevelFor(agent),
    cancelAgent: (sessionId) => deps.cancelAgent(sessionId),
    sendText,
    sendChatAction,
    warn: (message) => deps.warn(message),
  })

  const handleCommand = (bot, room, parsed, msg, agent, roomKey) =>
    commands.handleCommand(bot, room, parsed, msg, agent, roomKey)
  const startTyping = (bot, room) => commands.startTyping(bot, room, TYPING_TICK_MS)

  // ── outbox drain (drain.js) ──

  const drainer = createDrainer({
    dataDir,
    readConfig,
    readBotState,
    writeBotState,
    listBots,
    rateLimitCooldownMs: RATE_LIMIT_COOLDOWN_MS,
    log: (message) => deps.log(message),
    warn: (message) => deps.warn(message),
    describe: describeError,
  })

  const drainOutbox = (bot) => drainer.drain(bot)
  const queueDepth = (botId) => drainer.queueDepth(botId)

  // ── status ──

  function peerCount(botId) {
    try {
      return deps.sessionCount(channel, botId)
    } catch {
      return 0
    }
  }

  function maskPeer(peer) {
    const s = String(peer || '')
    if (s.length <= 6) return s
    return `${s.slice(0, 3)}***${s.slice(-3)}`
  }

  function botStatus(bot) {
    const cfg = readConfig()
    const runner = runners.get(bot.id)
    const lastError = runner?.lastError || bot.lastError
    const lastErrorAt = runner?.lastErrorAt || bot.lastErrorAt
    let state = 'connected'
    if (!cfg.enabled || deps.readConfig()?.enabled === false) state = 'channel-off'
    else if (!bot.enabled) state = 'disabled'
    else if (!bot.secret.token) state = 'no-token'
    else if (!runner?.running) state = 'connecting'
    else if (!runner.connected) state = lastError ? 'error' : 'connecting'
    return {
      id: bot.id,
      label: bot.label,
      enabled: bot.enabled,
      username: bot.botUsername,
      botUserId: bot.botUserId,
      agentId: deps.resolveAgentForBot(channel, bot.id)?.id || null,
      state,
      running: Boolean(runner?.running),
      connected: Boolean(runner?.connected),
      queue: queueDepth(bot.id),
      peerCount: peerCount(bot.id),
      lastError,
      lastErrorAt: Number(lastErrorAt) || 0,
      lastInboundAt: runner?.lastInboundAt || bot.lastInboundAt || 0,
      failures: Number(runner?.failures) || 0,
      denied: bot.lastDenied || null,
      deniedPreview: bot.lastDenied ? maskPeer(bot.lastDenied.id) : '',
      hasToken: Boolean(bot.secret.token),
      tokenHint: maskToken(bot.secret.token),
      dmPolicy: bot.dmPolicy,
      allowedUserIds: [...bot.allowedUserIds],
    }
  }

  function status() {
    const cfg = readConfig()
    const bots = listBots()
    const botStates = readBotStates()
    return {
      slug: channel,
      enabled: cfg.enabled && deps.readConfig()?.enabled !== false,
      baseUrl: cfg.baseUrl,
      config: { ...cfg },
      bots: bots.map((bot) => ({ ...botStatus(bot), rateLimitedUntil: Number(botStates[bot.id]?.rateLimitedUntil) || 0 })),
      botCount: bots.length,
      // 0 = no cap: a channel may host an unbounded number of accounts (D1).
      maxBots: 0,
      // Summary only (the per-bot field above is what the page shows); a rate limit
      // on one bot does not park the others.
      rateLimitedUntil: bots.reduce((n, bot) => Math.max(n, Number(botStates[bot.id]?.rateLimitedUntil) || 0), 0),
      totalPeers: bots.reduce((n, bot) => n + peerCount(bot.id), 0),
    }
  }

  // ── send-file tool (sendfile.js) ──

  const sendFileTool = createSendFileTool({
    dataRoot: () => deps.dataRoot,
    listBots,
    sessionContext: (sessionId) => deps.sessionContext(sessionId),
    readConfig,
  })

  // ── PORT A services ──

  const services = {
    status: () => status(),
    globalGet: () => ({ ...readConfig() }),
    globalSet: async (args) => {
      const patch = args && typeof args === 'object' ? args.patch || args : {}
      const clean = {}
      if ('enabled' in patch) clean.enabled = patch.enabled === true
      if ('baseUrl' in patch) clean.baseUrl = str(patch.baseUrl).trim()
      store.writeConfig(clean)
      await syncRunners()
      return status()
    },
    botsList: () => botsForUi(listBots()),
    botsAdd: async (args) => {
      const rawInput = args && typeof args === 'object' ? args.bot || args : {}
      const input = rawInput && typeof rawInput === 'object' ? { ...rawInput } : {}
      if (
        input.token !== undefined &&
        (!input.secret || typeof input.secret !== 'object' || input.secret.token === undefined)
      ) {
        const flat = requestedToken(input)
        if (flat) input.secret = { token: flat }
      }
      const doc = readBots(dataDir())
      const predictedId = nextBotId(doc.bots, doc.nextNum)
      await takeoverDuplicateCredential(predictedId, {
        token: requestedToken(input),
        botUserId: str(input?.botUserId),
        targetLabel: str(input?.label),
      })
      const added = addBot(dataDir(), input)
      await takeoverDuplicateCredential(added.id, { token: added.secret.token, botUserId: added.botUserId, targetLabel: added.label })
      await syncRunners()
      return botsForUi(listBots())
    },
    botsUpdate: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const patch = a.patch && typeof a.patch === 'object' ? a.patch : a
      const botId = str(a.botId) || str(a.id)
      const current = getBot(dataDir(), botId)
      const candidateToken = requestedToken(patch) || str(current?.secret?.token)
      const candidateUserId =
        patch && typeof patch === 'object' && Object.prototype.hasOwnProperty.call(patch, 'botUserId')
          ? str(patch.botUserId)
          : str(current?.botUserId)
      await takeoverDuplicateCredential(botId, {
        token: candidateToken,
        botUserId: candidateUserId,
        targetLabel: str(patch?.label) || str(current?.label),
      })
      const bot = updateBot(dataDir(), botId, patch)
      await takeoverDuplicateCredential(bot.id, { token: bot.secret.token, botUserId: bot.botUserId, targetLabel: bot.label })
      if (bot.enabled === true && bot.secret.token && !readConfig().enabled) store.writeConfig({ enabled: true })
      await restartBot(str(botId))
      return botsForUi(listBots())
    },
    botsRemove: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const removed = removeBot(dataDir(), a.botId)
      await stopBot(removed.id)
      // The peer map belonged to a credential that no longer exists.
      try {
        deps.clearSessionContexts({ channel, botId: removed.id })
      } catch (e) {
        warnOnce('clear-sessions', `clearSessionContexts failed: ${describeError(e)}`)
      }
      return botsForUi(listBots())
    },
    botsSetEnabled: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      setBotEnabled(dataDir(), a.botId, a.enabled === true)
      await restartBot(str(a.botId))
      return botsForUi(listBots())
    },
    botsAllowPeer: async (args) => {
      const id = str(args?.botId) || (listBots()[0] && listBots()[0].id) || ''
      const peer = str(args?.peer)
      const bot = peer ? allowPeer(dataDir(), id, peer) : allowPeer(dataDir(), id, (getBot(dataDir(), id)?.lastDenied || {}).id)
      return { ok: true, bot: botForUi(bot), bots: botsForUi(listBots()) }
    },
    botsReconnect: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      await restartBot(str(a.botId))
      return status()
    },
    botsVerify: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const bot = currentBot(str(a.botId))
      if (!bot || !bot.secret.token) throw new Error('这个 Bot 还没有令牌')
      const cfg = readConfig()
      const me = await getMe({ baseUrl: cfg.baseUrl, token: bot.secret.token })
      const patch = {
        ...(idStr(me?.id) !== bot.botUserId ? { botUserId: idStr(me?.id) } : {}),
        ...(str(me?.username) !== bot.botUsername ? { botUsername: str(me?.username) } : {}),
      }
      if (Object.keys(patch).length > 0) patchBotRuntime(dataDir(), bot.id, patch)
      return { ok: true, username: str(me?.username), botUserId: idStr(me?.id), name: str(me?.first_name) }
    },
    openBotFather: async () => {
      // Honest pairing note: Telegram has no QR flow for bots; the token comes from
      // @BotFather and stays valid until it is revoked there.
      const electron = await deps.hostRequire('electron')
      const shell = electron?.shell
      if (!shell || typeof shell.openExternal !== 'function') throw new Error('无法打开浏览器')
      await shell.openExternal('https://t.me/BotFather')
      return { ok: true }
    },
    sync: async () => {
      await syncRunners()
      return status()
    },
    // On-demand flush of this channel's own outbox (replies the hooks could
    // not deliver are retried by the poll cadence anyway).
    drainOutbox: async () => {
      for (const bot of listBots()) {
        try {
          await drainOutbox(bot)
        } catch (e) {
          warnOnce('drain-on-demand', `drainOutbox failed: ${describeError(e)}`)
        }
      }
      return status()
    },
  }

  function service(method, args) {
    const fn = services[str(method)]
    if (typeof fn !== 'function') throw new Error(`telegram: unknown channel method: ${String(method)}`)
    return fn(args)
  }

  async function start() {
    await dedupeExistingTokens()
    return syncRunners()
  }

  return {
    start,
    stop: () => stopAll(),
    status,
    service,
    agentIdForBot: (botId) => deps.resolveAgentForBot(channel, botId)?.id || null,
    hooks: createHooks({
      dataRoot: deps.dataRoot,
      dataDir: store.dataDir,
      readPackConfig: () => deps.readConfig(),
      readChannelConfig: () => store.readConfig(),
      setApprovalMessageMeta: (requestId, meta) => deps.setApprovalMessageMeta?.(requestId, meta),
      log: (message) => deps.log(message),
    }),
    tools: {
      'send-file': (args, ctx) => sendFileTool(args, ctx),
    },
  }
}
