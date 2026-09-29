// telegram/backend.js — Telegram channel pack backend (main process).
//
// Pure ESM, node builtins only, no top-level await, no npm dependencies.
// Loaded by the host's pluginRuntime.loadPackBackend via pathToFileURL, which
// calls register(bridge) once per (re)load. The host re-applies setDataRoot
// after every reload — this module state is therefore rebuilt per load.
//
// Responsibilities (the ONLY long-poller for these bots):
//   1. setDataRoot service            — module state + start every enabled bot
//   2. PORT A services                — bot CRUD (bots.js), global config, status
//   3. one getUpdates long-poll LOOP per enabled bot (multi-bot, cap 5)
//   4. inbound pipeline               — dedupe → policy → room → session →
//                                       media landing → host.call('agentRun')
//   5. outbox drain + typing ticker
//   6. lifecycle                      — app-ready start, before-quit /
//                                       plugin-disabled stop
//   7. send-file native tool          — outbound media for the current chat
//
// Outbound replies during a run are NOT sent here: the pi-extension observes
// message_end / agent_settled and sends through the same stateless outbound.js.
// This backend only writes the room mapping the extension reads.

import { join } from 'node:path'

import { DedupeWindow, DOWNLOAD_MAX_MB, E_RATE_LIMITED, TELEGRAM_BASE_URL, TYPING_TICK_MS, isAbortLike } from './protocol.js'
import { deleteWebhook, getMe, getUpdates, sendChatAction, sendText } from './outbound.js'
import { DeliveredStore, createInboundPipeline } from './inbound.js'
import { createCommands } from './commands.js'
import { createDrainer } from './drain.js'
import { createSendFileTool } from './sendfile.js'
import { createStore, idStr, str } from './store.js'
import {
  MAX_BOTS,
  addBot,
  allowedUser,
  botsForUi,
  getBot,
  listBots as listBotsOnDisk,
  patchBotRuntime,
  removeBot,
  setBotEnabled,
  updateBot,
} from './bots.js'
import { clearAllSessions, listSessions, readSession } from './sessionmap.js'
const SLUG = 'telegram-channel'

const GLOBAL_DEFAULTS = {
  enabled: false,
  baseUrl: TELEGRAM_BASE_URL,
  replyProgress: 'verbose',
}
/** Keys this backend may write through host.call('setPluginConfig'). */
const GLOBAL_KEYS = new Set(['enabled', 'baseUrl', 'replyProgress'])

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

const sleep = (ms) => new Promise((resolveWhat) => setTimeout(resolveWhat, ms))

// ── module state ──
// Every mutation is guarded by a runner generation: a reload / bot toggle bumps
// the generation and the old async loop exits instead of leaving a second poller
// alive against the same bot token.

let BRIDGE = null
let DATA_ROOT = ''

/** botId -> runner { botId, gen, abort, running, connected, failures, … } */
const runners = new Map()
const dedupe = new DedupeWindow()
let delivered = null // DeliveredStore, created once DATA_ROOT is known
const deniedLogged = new Set()
const warnedKeys = new Set()
const inFlight = new Set()

function warnOnce(key, message) {
  if (warnedKeys.has(key)) return
  warnedKeys.add(key)
  console.warn(`[telegram] ${message}`)
}

/** `message (op)` — the failing Bot API method, so logs are actionable. */
function describeError(e) {
  const base = e instanceof Error ? e.message : String(e)
  const op = e && typeof e === 'object' ? e.op : undefined
  return op && !base.includes(String(op)) ? `${base} (${op})` : base
}

function hostCall(name, args) {
  if (!BRIDGE || !BRIDGE.host || typeof BRIDGE.host.call !== 'function') {
    return Promise.reject(new Error('telegram: host bridge unavailable'))
  }
  return Promise.resolve(BRIDGE.host.call(name, args))
}

function requireRoot() {
  if (!DATA_ROOT) throw new Error('telegram: dataRoot not initialized')
  return DATA_ROOT
}

// ── storage binding ──
// Every byte this pack owns lives under <dataRoot>/agent/plugins/telegram-channel
// (config.json) and its data/ dir; store.js owns the shapes, these bindings keep
// the call sites readable. bindRoot() is the only place that decides where the
// pack reads and writes, so a reload simply rebinds.

let store = null

function bindRoot(root) {
  const dir = join(String(root), 'agent', 'plugins', SLUG)
  store = createStore({
    slugDir: dir,
    dataDir: join(dir, 'data'),
    defaults: { baseUrl: TELEGRAM_BASE_URL },
  })
  return store
}

function requireStore() {
  if (!store) throw new Error('telegram: dataRoot not initialized')
  return store
}

const readConfig = () => requireStore().readConfig()
const dataDir = () => requireStore().dataDir
const readBotStates = () => requireStore().readBotStates()
const readBotState = (botId) => requireStore().readBotState(botId)
const writeBotState = (botId, patch) => requireStore().writeBotState(botId, patch)
const readOffsets = () => requireStore().readOffsets()
const writeOffset = (botId, lastUpdateId) => requireStore().writeOffset(botId, lastUpdateId)
const listBots = () => (DATA_ROOT ? listBotsOnDisk(dataDir()) : [])

/** Persists ONLY the declared keys present in `patch` (the host merges). */
async function persistConfig(patch) {
  const clean = {}
  for (const [k, v] of Object.entries(patch || {})) {
    if (GLOBAL_KEYS.has(k)) clean[k] = v
  }
  if (Object.keys(clean).length === 0) return readConfig()
  await hostCall('setPluginConfig', { patch: clean })
  return readConfig()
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
}

/** Called after a healthy cycle: drop a stale error once it has lingered. */
function clearStaleError(botId) {
  const runner = runners.get(botId)
  if (runner && runner.lastError && Date.now() - Number(runner.lastErrorAt || 0) > ERROR_LINGER_MS) {
    runner.lastError = ''
    runner.lastErrorAt = 0
    void patchBotRuntime(dataDir(), botId, { lastError: '', lastErrorAt: 0 })
  }
}

/** One console line per (bot, sender) so a denied stranger cannot spam the log. */
function noteDenied(botId, who) {
  const key = `${botId}:${who}`
  if (deniedLogged.has(key)) return
  deniedLogged.add(key)
  console.warn(`[telegram] bot ${botId}: sender not in allowlist — ignored`)
}

/** Binds the room store view the inbound pipeline works with. */
const roomStore = {
  get dataDir() {
    return requireStore().dataDir
  },
  activeSessionId: (botId, peerKey) => requireStore().activeSessionId(botId, peerKey),
  rememberSessionId: (botId, peerKey, sessionId) => requireStore().rememberSessionId(botId, peerKey, sessionId),
}

const inboundPipeline = createInboundPipeline({
  readConfig,
  hostCall,
  store: roomStore,
  listBots,
  allowedUser,
  patchBotRuntime: (botId, patch) => patchBotRuntime(dataDir(), botId, patch),
  startTyping: (bot, room) => startTyping(bot, room),
  runSerialized,
  sendText,
  chainPerPeer,
  handleCommand: (bot, room, parsed, msg) => handleCommand(bot, room, parsed, msg),
  denied: noteDenied,
  downloadMaxMB: DOWNLOAD_MAX_MB,
  warn: (message) => console.warn(`[telegram] ${message}`),
})

const dispatchUpdate = (runner, bot, update) => inboundPipeline.dispatchUpdate(runner, bot, update)

/** Creates the delivered-key store for the currently bound dataRoot. */
function loadDelivered() {
  delivered = new DeliveredStore(dataDir()).load()
  return delivered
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

// ── runner lifecycle ──

function currentBot(botId) {
  if (!DATA_ROOT) return null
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

/** Starts (or restarts) the poll loop of one bot. Idempotent while running. */
function startBot(botId) {
  if (!DATA_ROOT) return null
  const bot = currentBot(botId)
  if (!bot) return null
  const global = readConfig()
  const runner = runnerOf(botId)
  if (runner.running) return runner
  if (!global.enabled || !bot.enabled || !bot.secret.token) return runner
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
  if (!DATA_ROOT) return
  const global = readConfig()
  const bots = listBots(dataDir())
  const wanted = new Set()
  for (const bot of bots) {
    if (global.enabled && bot.enabled && bot.secret.token) {
      wanted.add(bot.id)
      startBot(bot.id)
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
  try {
    // https://core.telegram.org/bots/api#deletewebhook — a leftover webhook makes
    // getUpdates answer 409 "can't use getUpdates method while webhook is active".
    await deleteWebhook({ baseUrl: cfg.baseUrl, token: bot.secret.token, signal })
  } catch (e) {
    // Not fatal: if a webhook really is set, getUpdates will say 409 loudly and
    // the user sees it in the status card.
    warnOnce(`webhook:${bot.id}`, `deleteWebhook failed: ${describeError(e)}`)
  }
  const me = await getMe({ baseUrl: cfg.baseUrl, token: bot.secret.token, signal })
  const userId = idStr(me?.id)
  const username = str(me?.username)
  if (bot.botUserId !== userId || bot.botUsername !== username) {
    patchBotRuntime(dataDir(), bot.id, { botUserId: userId, botUsername: username })
  }
  runner.connected = true
  runner.failures = 0
  runner.lastError = ''
  runner.lastErrorAt = 0
  patchBotRuntime(dataDir(), bot.id, { lastError: '', lastErrorAt: 0 })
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
    if (!bot || !bot.enabled || !cfg.enabled || !bot.secret.token) break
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
      runner.connected = false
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

    runner.connected = true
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
      // (The trade-off, as in the WeChat pack: a crash between this write and the
      // cursor flush loses that one message instead of running it twice.)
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
    // Retry anything the extension could not send, on the poll cadence.
    void drainOutbox(bot).catch(() => {})
    const elapsed = Date.now() - startedAt
    if (elapsed < POLL_GAP_MS) await sleep(POLL_GAP_MS - elapsed)
  }
  if (gen === runner.gen) runner.running = false
}

// ── pack-answered commands + typing (commands.js) ──

const commands = createCommands({
  readConfig,
  hostCall,
  activeSessionId: (botId, peerKey) => requireStore().activeSessionId(botId, peerKey),
  rotateRoom: (botId, peerKey) => requireStore().rotateRoom(botId, peerKey),
  botState: (bot) => botStatus(bot).state,
  sendText,
  sendChatAction,
  warn: (message) => console.warn(`[telegram] ${message}`),
})

const handleCommand = (bot, room, parsed, msg) => commands.handleCommand(bot, room, parsed, msg)
const startTyping = (bot, room) => commands.startTyping(bot, room, TYPING_TICK_MS)

// ── outbox drain (drain.js) ──

const drainer = createDrainer({
  dataDir,
  readConfig,
  readBotState,
  writeBotState,
  listBots,
  rateLimitCooldownMs: RATE_LIMIT_COOLDOWN_MS,
  log: (message) => console.log(`[telegram] ${message}`),
  warn: (message) => console.warn(`[telegram] ${message}`),
  describe: describeError,
})

const drainOutbox = (bot) => drainer.drain(bot)
const queueDepth = (botId) => drainer.queueDepth(botId)

// ── status ──

function peerCount(botId) {
  if (!DATA_ROOT) return 0
  try {
    return listSessions(dataDir()).filter((s) => str(s.botId) === str(botId)).length
  } catch {
    return 0
  }
}

function botStatus(bot) {
  const global = readConfig()
  const runner = runners.get(bot.id)
  const lastError = runner?.lastError || bot.lastError
  const lastErrorAt = runner?.lastErrorAt || bot.lastErrorAt
  let state = 'connected'
  if (!global.enabled) state = 'channel-off'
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
    state,
    running: Boolean(runner?.running),
    connected: Boolean(runner?.connected),
    queue: queueDepth(bot.id),
    peerCount: peerCount(bot.id),
    lastError,
    lastErrorAt: Number(lastErrorAt) || 0,
    lastInboundAt: runner?.lastInboundAt || bot.lastInboundAt || 0,
    failures: Number(runner?.failures) || 0,
  }
}

function status() {
  const cfg = readConfig()
  const bots = DATA_ROOT ? listBots(dataDir()) : []
  const botStates = readBotStates()
  return {
    slug: SLUG,
    enabled: cfg.enabled,
    baseUrl: cfg.baseUrl,
    replyProgress: cfg.replyProgress,
    config: { ...cfg },
    bots: bots.map((bot) => ({ ...botStatus(bot), rateLimitedUntil: Number(botStates[bot.id]?.rateLimitedUntil) || 0 })),
    botCount: bots.length,
    maxBots: MAX_BOTS,
    // Summary only (the per-bot field above is what the page shows); a rate limit
    // on one bot no longer parks the others (shared plan §3.5).
    rateLimitedUntil: bots.reduce((n, bot) => Math.max(n, Number(botStates[bot.id]?.rateLimitedUntil) || 0), 0),
    totalPeers: bots.reduce((n, b) => n + peerCount(b.id), 0),
  }
}

// ── send-file native tool (sendfile.js) ──

const sendFileTool = createSendFileTool({
  dataRoot: requireRoot,
  dataDir,
  readConfig,
  listBots,
})

// ── register ──

export function register(bridge) {
  BRIDGE = bridge
  const envRoot = str(process.env['FATIAO_DATA_ROOT']).trim()
  if (envRoot) DATA_ROOT = envRoot
  if (!DATA_ROOT && bridge && typeof bridge.dataRoot === 'string') DATA_ROOT = bridge.dataRoot
  if (DATA_ROOT) bindRoot(DATA_ROOT)

  bridge.registerService('status', () => status())
  bridge.registerService('globalGet', () => ({ ...readConfig() }))
  bridge.registerService('globalSet', async (args) => {
    await persistConfig(args && typeof args === 'object' ? args.patch || args : {})
    await syncRunners()
    return status()
  })
  bridge.registerService('botsList', () => (DATA_ROOT ? botsForUi(listBots(dataDir())) : { max: MAX_BOTS, bots: [] }))
  bridge.registerService('botsAdd', async (args) => {
    const bot = addBot(dataDir(), args && typeof args === 'object' ? args.bot || args : {})
    await syncRunners()
    return botsForUi(listBots(dataDir()))
  })
  bridge.registerService('botsUpdate', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    updateBot(dataDir(), a.botId, a.patch || {})
    await restartBot(str(a.botId))
    return botsForUi(listBots(dataDir()))
  })
  bridge.registerService('botsRemove', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    const removed = removeBot(dataDir(), a.botId)
    await stopBot(removed.id)
    // The peer map belonged to a credential that no longer exists.
    try {
      clearAllSessions(dataDir(), removed.id)
    } catch (e) {
      warnOnce('clear-sessions', `clearAllSessions failed: ${describeError(e)}`)
    }
    return botsForUi(listBots(dataDir()))
  })
  bridge.registerService('botsSetEnabled', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    setBotEnabled(dataDir(), a.botId, a.enabled === true)
    await restartBot(str(a.botId))
    return botsForUi(listBots(dataDir()))
  })
  bridge.registerService('botsReconnect', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    await restartBot(str(a.botId))
    return status()
  })
  bridge.registerService('botsVerify', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    const bot = currentBot(str(a.botId))
    if (!bot || !bot.secret.token) throw new Error('这个机器人还没有令牌')
    const cfg = readConfig()
    const me = await getMe({ baseUrl: cfg.baseUrl, token: bot.secret.token })
    const patch = {
      ...(idStr(me?.id) !== bot.botUserId ? { botUserId: idStr(me?.id) } : {}),
      ...(str(me?.username) !== bot.botUsername ? { botUsername: str(me?.username) } : {}),
    }
    if (Object.keys(patch).length > 0) patchBotRuntime(dataDir(), bot.id, patch)
    return { ok: true, username: str(me?.username), botUserId: idStr(me?.id), name: str(me?.first_name) }
  })
  bridge.registerService('openBotFather', async () => {
    // Honest pairing note: Telegram has no QR flow for bots; the token comes from
    // @BotFather and stays valid until it is revoked there.
    const electron = await bridge.require('electron')
    const shell = electron?.shell
    if (!shell || typeof shell.openExternal !== 'function') throw new Error('无法打开浏览器')
    await shell.openExternal('https://t.me/BotFather')
    return { ok: true }
  })
  bridge.registerService('sync', async () => {
    await syncRunners()
    return status()
  })
  bridge.registerService('setDataRoot', async (args) => {
    const root = args && typeof args.root === 'string' ? args.root.trim() : ''
    if (root) DATA_ROOT = root
    if (DATA_ROOT) {
      bindRoot(DATA_ROOT)
      loadDelivered()
      await syncRunners().catch((e) => recordError('', e))
    }
    return { ok: true }
  })

  bridge.registerTool('send-file', sendFileTool)

  if (typeof bridge.onAgentSettled === 'function') {
    bridge.onAgentSettled((info) => {
      const sessionId = str(info?.sessionId)
      if (!sessionId) return
      const room = readSession(dataDir(), sessionId)
      const botId = str(room?.botId)
      if (!botId) return
      const bot = currentBot(botId)
      if (bot) void drainOutbox(bot).catch(() => {})
    })
  }

  if (typeof bridge.onLifecycle === 'function') {
    bridge.onLifecycle((event) => {
      const type = event && typeof event.type === 'string' ? event.type : ''
      if (type === 'app-ready' || type === 'plugin-enabled') {
        return syncRunners().catch((e) => recordError('', e))
      }
      if (type === 'before-quit' || type === 'plugin-disabled') {
        return stopAll().catch((e) => recordError('', e))
      }
      return undefined
    })
  }

  return () => {
    void stopAll()
  }
}
