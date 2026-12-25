// channels/qq/index.js — QQ channel adapter (official QQ Bot open platform, API v2).
//
// Ported verbatim from the standalone `qq-channel` pack; the differences are
// exactly the ones the adapter contract requires:
//   * one runtime instance per load (no module-level mutable state) built by
//     createRuntime(deps) — start()/stop() own the gateway connections, the
//     outbox drain timer and the scan-to-bind state machine;
//   * host calls go through deps (ensureSession / runAgent / cancelAgent), the
//     channel reaches the host bridge only for openExternal;
//   * persona + 过程消息 come from the AGENT record (bindings), not the bot;
//   * channel settings live in data/channels/qq/config.json;
//   * session ids come from the pack's sticky map (core owns the roomKey).
//
// Responsibilities (the ONLY gateway connection owner for these bots):
//   1. start()/stop()                    — every enabled bot, plus the drain timer
//   2. status() / service(…)             — PORT A surface for the pack UI
//   3. ONE WebSocket gateway per bot     — qqbot.js (multi-bot, cap 5)
//   4. inbound pipeline                  — inbound.js (policy → binding → session
//                                          → media → deps.runAgent)
//   5. pack-level commands               — /new /reset /status /stop /help
//   6. outbox drain                      — drain.js (timer + inbound + settle)
//   7. scan-to-bind (扫码绑定)          — pair.js protocol via pairbind.js
//   8. send-file tool                    — outbound file for the run's own session
//
// Outbound replies during a run are NOT sent here: hooks.js observes the run in
// the pi seat and sends through the same stateless outbound.js.

import { DedupeWindow, QQ_DEFAULT_BASE_URL } from './protocol.js'
import { createCommands, COMMANDS as COMMAND_LIST } from './commands.js'
import { createDrainer } from './drain.js'
import { createHooks, CHANNEL_APPENDIX } from './hooks.js'
import { createInboundPipeline } from './inbound.js'
import { createPairer } from './pairbind.js'
// The pairer's cadence constant (used by the test-only FATIAO_QQ_PAIR_POLL_MS seam).
import { PAIR_POLL_MS } from './pair.js'
import { createGateway } from './qqbot.js'
import { createSendFileTool } from './sendfile.js'
import { createStore } from './store.js'
import { clearTokenCache, downloadAttachment, getAccessToken, getGatewayUrl as fetchGatewayUrl } from './openapi.js'
import { describeSendError, sendText, sendTyping } from './outbound.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { readSession, writeSession } from './sessionmap.js'
import {
  addBot,
  allowPeer,
  botCreds,
  botReady,
  findBot,
  maskBot,
  maskBots,
  parseAllowedIds,
  readBots,
  removeBot,
  setBotEnabled,
  updateBot,
} from './bots.js'

export const id = 'qq'
export const label = { zh: 'QQ', en: 'QQ' }
export const caps = { bots: true, pair: true, brands: false, multiAccount: true }
export const promptAppendix = CHANNEL_APPENDIX

/** Commands the pack answers itself (re-exported for the selfchecks/API). */
export const COMMANDS = COMMAND_LIST

/** Official bot-creation page (the "sign in by scanning with phone QQ" entry).
 *  Source: https://bot.q.qq.com/wiki/agent-qqbot/ links here. */
export const QQ_PLATFORM_URL = 'https://q.qq.com/qqbot/openclaw/'

const DELIVERED_MAX = 500
const ERROR_LINGER_MS = 60_000
/** A wedged run must not freeze a conversation forever. */
const RUN_STALE_MS = 5 * 60 * 1000
const DRAIN_INTERVAL_MS = 60_000

/** Offline selfcheck seam: the real cadence is 2s (pair.js). Production never
 *  sets this; tests would otherwise sit through second-long waits per poll. */
const PAIR_POLL_MS_OVERRIDE = Number(process.env['FATIAO_QQ_PAIR_POLL_MS'])
function pairPollMs() {
  return Number.isFinite(PAIR_POLL_MS_OVERRIDE) && PAIR_POLL_MS_OVERRIDE > 0
    ? Math.trunc(PAIR_POLL_MS_OVERRIDE)
    : PAIR_POLL_MS
}

export function createRuntime(deps) {
  const channel = id
  const store = createStore({ dataDir: deps.dataDir(channel), defaults: { baseUrl: QQ_DEFAULT_BASE_URL } })

  // ── per-runtime state ──

  /** botId → { bot, gateway } — one gateway connection per enabled bot. */
  const connections = new Map()
  /** botId → last observed connection state (mirrors gateway.state()). */
  const connStates = new Map()
  let drainTimer = null

  const dedupe = new DedupeWindow()
  const warnedKeys = new Set()
  const deniedLogged = new Set()
  const runChains = new Map()
  const runStartedAt = new Map()

  let deliveredIds = []
  let deliveredLoaded = false

  function warnOnce(key, message) {
    if (warnedKeys.has(key)) return
    warnedKeys.add(key)
    deps.warn(`[qq] ${message}`)
  }

  // ── config / state ──

  const readConfig = () => store.readConfig()
  const dataDir = () => store.dataDir

  function packEnabled() {
    return deps.readConfig()?.enabled !== false
  }
  function active() {
    return packEnabled() && readConfig().enabled !== false
  }

  function patchBotState(botId, patch) {
    store.patchBotState(botId, patch)
  }
  function recordBotError(botId, message) {
    patchBotState(botId, { lastError: String(message).slice(0, 300), lastErrorAt: Date.now() })
  }
  function clearStaleError(botId) {
    const st = store.botState(botId)
    if (st.lastError && Date.now() - st.lastErrorAt > ERROR_LINGER_MS) patchBotState(botId, { lastError: '', lastErrorAt: 0 })
  }
  function botState(botId) {
    return store.botState(botId)
  }

  /**
   * One QQ AppID belongs to one bot record. When a second host bot saves or pairs
   * the same AppID, stop and remove the previous record, clear its state/session
   * contexts and release its host binding — otherwise both gateways compete for
   * the same app and every call fails with 11244/401.
   */
  function takeoverDuplicateAppId(targetId, appId, targetLabel = '') {
    const target = String(targetId || '')
    const app = String(appId || '').trim()
    if (!app) return []
    const toName = String(targetLabel || target || '其他 Bot')
    const taken = []
    for (const other of readBots(dataDir())) {
      if (!other || other.id === target) continue
      if (String(other.appId || '').trim() !== app) continue
      const fromName = String(other.label || other.id)
      taken.push(other.id)
      stopBot(other.id)
      try {
        removeBot(dataDir(), other.id)
      } catch (e) {
        if (e?.code !== 'E_BOT_NOT_FOUND') {
          warnOnce(`takeover-remove:${other.id}`, `could not remove duplicate QQ bot '${other.id}': ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      connStates.delete(other.id)
      patchBotState(other.id, { lastError: '', lastErrorAt: 0, lastDenied: null })
      try {
        deps.clearSessionContexts?.({ channel, botId: other.id })
      } catch (e) {
        warnOnce(`takeover-sessions:${other.id}`, `clearSessionContexts failed: ${e instanceof Error ? e.message : String(e)}`)
      }
      try {
        deps.releaseBindingForAccount?.(channel, other.id, {
          toAccountId: target,
          detail: `QQ AppID 已改由「${toName}」使用，原账号「${fromName}」已解绑`,
        })
      } catch (e) {
        warnOnce(`takeover-binding:${other.id}`, `releaseBindingForAccount failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    return taken
  }

  /** Startup self-heal: one QQ AppID may only live on one bot record. Keeps the
   *  newest record (createdAt, later row on tie) and takes over the duplicates. */
  function dedupeExistingAppIds() {
    const groups = new Map()
    for (const bot of readBots(dataDir())) {
      const appId = String(bot?.appId || '').trim()
      if (!appId) continue
      const list = groups.get(appId) || []
      list.push(bot)
      groups.set(appId, list)
    }
    for (const [appId, bots] of groups) {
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
      takeoverDuplicateAppId(winner.id, appId, winner.label)
      clearTokenCache(appId)
    }
  }

  // ── crash-safe dedupe (delivered.json) ──

  function loadDelivered() {
    if (deliveredLoaded) return
    deliveredLoaded = true
    const ids = store.readDeliveredIds(DELIVERED_MAX)
    deliveredIds = ids
    for (const key of deliveredIds) dedupe.isDuplicate(`id:${key}`)
  }

  function markDelivered(key) {
    if (!key || deliveredIds.includes(key)) return
    deliveredIds.push(key)
    if (deliveredIds.length > DELIVERED_MAX) deliveredIds = deliveredIds.slice(-DELIVERED_MAX)
    store.writeDeliveredIds(deliveredIds)
  }

  // ── per-room run serialization ──

  async function runSerialized(sessionId, fn) {
    const prev = runChains.get(sessionId)
    if (prev) {
      const startedAt = Number(runStartedAt.get(sessionId)) || 0
      if (Date.now() - startedAt < RUN_STALE_MS) await prev.catch(() => {})
      else warnOnce(`stale:${sessionId}`, 'previous run still in flight after 5min; dispatching anyway')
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

  // ── gateway connections ──

  function botCredentials(bot) {
    return botCreds(bot, readConfig().baseUrl)
  }

  function startBot(bot) {
    if (!bot || !botReady(bot)) return null
    const existing = connections.get(bot.id)
    if (existing) return existing.gateway
    const gateway = createGateway({
      id: bot.id,
      log: (m) => deps.log(`[qq:${bot.id}] ${m}`),
      getAccessToken: async () => getAccessToken({ ...botCredentials(bot), appId: bot.appId, appSecret: bot.appSecret }),
      getGatewayUrl: async (token) => fetchGatewayUrl({ baseUrl: readConfig().baseUrl, token, botAgent: bot.botAgent }),
      clearToken: () => clearTokenCache(bot.appId),
      onEvent: (type, data) => {
        void onGatewayEvent(bot.id, type, data)
      },
      onState: (state) => {
        const prev = connStates.get(bot.id)
        connStates.set(bot.id, state)
        if (prev?.status !== state?.status) deps.notifyChange?.({ channel, kind: 'connection', botId: bot.id })
        if (state.status === 'online') clearStaleError(bot.id)
        if (state.lastError) recordBotError(bot.id, state.lastError)
      },
    })
    connections.set(bot.id, { bot, gateway })
    connStates.set(bot.id, gateway.state())
    gateway.start()
    return gateway
  }

  function stopBot(botId, { silent = false } = {}) {
    const entry = connections.get(botId)
    if (!entry) return
    connections.delete(botId)
    try {
      entry.gateway.stop()
    } catch (e) {
      if (!silent) warnOnce(`stop:${botId}`, `gateway stop failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    const prev = connStates.get(botId)
    const next = entry.gateway.state()
    connStates.set(botId, next)
    if (prev?.status !== next?.status) deps.notifyChange?.({ channel, kind: 'connection', botId })
  }

  /** Starts/stops/restarts connections so they match config + bots.json. */
  function syncConnections() {
    const bots = readBots(dataDir())
    if (!active()) {
      for (const botId of [...connections.keys()]) stopBot(botId)
      return bots
    }
    const wanted = new Set()
    for (const bot of bots) {
      if (!botReady(bot)) {
        stopBot(bot.id)
        continue
      }
      wanted.add(bot.id)
      const entry = connections.get(bot.id)
      if (!entry) {
        startBot(bot)
        continue
      }
      // Credentials or policy changed under a live connection: reconnect so the
      // new AppID/secret is used (a token fetched with the old app is dead).
      const changed =
        entry.bot.appId !== bot.appId ||
        entry.bot.appSecret !== bot.appSecret ||
        entry.bot.botAgent !== bot.botAgent ||
        entry.bot.enabled !== bot.enabled
      if (changed) {
        stopBot(bot.id)
        startBot(bot)
      } else {
        entry.bot = bot
      }
    }
    for (const botId of [...connections.keys()]) {
      if (!wanted.has(botId)) stopBot(botId)
    }
    return bots
  }

  async function onGatewayEvent(botId, type, data) {
    const isMessage = /MESSAGE_CREATE/.test(String(type))
    if (type !== 'READY' && !isMessage) return
    if (type === 'READY') return
    const bot = findBot(readBots(dataDir()), botId)
    if (!bot || !active() || !botReady(bot)) {
      // A dropped gateway event must say WHY it was not handled (short code +
      // the raw fact), otherwise a mute bot looks like an empty status page.
      const reason = !active() ? 'channel-off' : 'bot-disabled'
      const detail = !active()
        ? 'qq channel or gateway switch is off'
        : !bot
          ? `bot ${botId} is not in the store`
          : !bot.enabled
            ? `bot ${botId} is disabled`
            : `bot ${botId} has no usable credentials yet`
      deps.onInbound?.({ channel, kind: 'dropped', reason, detail, botId, at: Date.now() })
      return
    }
    patchBotState(botId, { lastInboundAt: Date.now() })
    void drainOutbox().catch(() => {})
    try {
      await inbound.handleEvent(bot, type, data)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      recordBotError(botId, msg)
      deps.warn(`[qq:${botId}] inbound failed: ${msg}`)
    }
  }

  // ── inbound environment (what inbound.js needs) ──

  function noteDenied(bot, ev) {
    patchBotState(bot.id, { lastDenied: { id: ev.authorId, at: Date.now(), scope: ev.scope, peer: ev.peer } })
    const key = `denied:${bot.id}:${ev.authorId}`
    if (!deniedLogged.has(key)) {
      deniedLogged.add(key)
      deps.warn(`[qq:${bot.id}] sender not allowed — denied ${ev.authorId} (${ev.scope})`)
    }
  }

  // ── channel commands + inbound pipeline ──

  const commands = createCommands({
    channel,
    dataDir,
    readConfig,
    sessionIdFor: (roomKey, ch) => deps.sessionIdFor(roomKey, ch),
    rotateRoom: (roomKey, ch) => deps.rotateRoom(roomKey, ch),
    botState,
    connState: (botId) => connStates.get(botId) || {},
    progressLevelFor: (agent) => deps.progressLevelFor(agent),
    cancelAgent: (sessionId) => deps.cancelAgent(sessionId),
    botCreds: (bot, baseUrl) => botCreds(bot, baseUrl),
    readSession,
    warn: (m) => deps.warn(`[qq] ${m}`),
  })

  const inbound = createInboundPipeline({
    channel,
    dataDir: dataDir(),
    readConfig,
    dedupe,
    markDelivered,
    resolveAgentForBot: (ch, botId) => deps.resolveAgentForBot(ch, botId),
    roomKeyFor: (agentId, ch, botId, peerKey) => deps.roomKeyFor(agentId, ch, botId, peerKey),
    sessionIdFor: (roomKey, ch) => deps.sessionIdFor(roomKey, ch),
    rememberSessionId: (roomKey, sessionId, ch) => deps.rememberSessionId(roomKey, sessionId, ch),
    rememberSession: (record) => deps.rememberSession(record),
    sessionContext: (sessionId) => deps.sessionContext(sessionId),
    patchBotRuntime: (botId, patch) => patchBotState(botId, patch),
    ensureSession: (sessionId, firstMessage, target) => deps.ensureSession(sessionId, firstMessage, target),
    runAgent: (args) => deps.runAgent(args),
    runSerialized,
    download: ({ url, maxBytes }) => downloadAttachment({ url, maxBytes }),
    sendText,
    noteDenied,
    onInbound: (event) => deps.onInbound(event),
    startTyping: (bot, ev) => {
      // input_notify is a C2C-only feature (the group send API has no msg_type 6).
      if (ev.scope !== 'c2c') return
      const peer = String(ev.peer || '').replace(/^[ug]:/, '')
      void sendTyping({ creds: botCredentials(bot), peer, scope: 'c2c', log: () => {} })
    },
    handleCommand: (bot, ev, agent, roomKey) => commands.handleCommand(bot, ev, agent, roomKey),
    handleApprovalReply: (args) => deps.handleApprovalReply?.(args) ?? { handled: false },
    botCreds: (bot, baseUrl) => botCreds(bot, baseUrl),
    readSession: (sessionId) => readSession(dataDir(), sessionId),
    writeSession: (sessionId, patch) => writeSession(dataDir(), sessionId, patch),
    warn: (m) => deps.warn(`[qq] ${m}`),
  })

  // ── outbox drain ──

  const drainer = createDrainer({
    dataDir,
    config: readConfig,
    bots: { list: () => readBots(dataDir()), find: findBot, ready: botReady, creds: botCredentials },
    sessions: { read: (sessionId) => readSession(dataDir(), sessionId) },
    state: { read: () => store.readState(), patchBot: patchBotState },
    outbox: { read: () => readOutbox(dataDir()), write: (entries) => writeOutbox(dataDir(), entries) },
    log: (m) => deps.log(`[qq] ${m}`),
  })

  const drainOutbox = () => drainer.drain()

  function startDrainTimer() {
    if (drainTimer) return
    drainTimer = setInterval(() => {
      void drainOutbox().catch(() => {})
    }, DRAIN_INTERVAL_MS)
    if (typeof drainTimer.unref === 'function') drainTimer.unref()
  }

  function stopDrainTimer() {
    if (!drainTimer) return
    clearInterval(drainTimer)
    drainTimer = null
  }

  // ── scan-to-bind (扫码绑定) ──
  //
  // The protocol + state machine live in pair.js / pairbind.js; this section only
  // supplies the QQ-specific side effect: provision the bot and connect it. The
  // scanning user's user_openid joins the new bot's allowlist (fail-closed).
  const pairer = createPairer({
    pollMs: pairPollMs,
    onStateChange: (ev) => deps.notifyChange?.({ channel, kind: `pairing:${ev.status}`, botId: ev.botId }),
    onExpired: () => {
      // The QR stopped working: the status page must say so (short code +
      // reason), not leave the user with a dead code and no explanation.
      deps.onInbound?.({
        channel,
        kind: 'dropped',
        reason: 'pair-expired',
        detail: 'the bind task expired before the scan completed',
        at: Date.now(),
      })
    },
    onBound: (outcome, target) => {
      // v7: the page may scan before an agent exists (no target), or adopt the
      // record channelSet created (id = agentId). Filling an existing record
      // keeps the binding valid; a scan without a known shell adds one.
      const shell = target?.botId ? findBot(readBots(dataDir()), target.botId) : null
      // The scanning user joins the allowlist (fail-closed) WITHOUT wiping what
      // is already there — a re-scan must keep the peers the user allowed by
      // hand. An answer with no open_id keeps the existing list untouched.
      const scanner = String(outcome.userOpenid || '').trim()
      const allowedUserIds = parseAllowedIds(shell?.allowedUserIds)
      if (scanner && !allowedUserIds.includes(scanner)) allowedUserIds.push(scanner)
      const creds = {
        label: shell && String(shell.label || '').trim() ? shell.label : 'QQ Bot',
        enabled: true,
        appId: outcome.appId,
        appSecret: outcome.appSecret,
        dmPolicy: 'allowlist',
        allowedUserIds,
      }
      const bot = shell ? updateBot(dataDir(), shell.id, creds) : addBot(dataDir(), creds)
      takeoverDuplicateAppId(bot.id, bot.appId, bot.label)
      patchBotState(bot.id, { lastError: '', lastErrorAt: 0 })
      if (!readConfig().enabled) store.writeConfig({ enabled: true })
      if (bot.appId) clearTokenCache(bot.appId)
      syncConnections()
      deps.notifyChange?.({ channel, kind: 'paired', botId: bot.id })
      return bot
    },
    log: (m) => deps.log(`[qq] ${m}`),
    warn: (m) => deps.warn(`[qq] ${m}`),
  })

  // ── status for the UI ──

  function maskPeer(peer) {
    const s = String(peer || '')
    if (s.length <= 6) return s
    return `${s.slice(0, 3)}***${s.slice(-3)}`
  }

  function botsStatus() {
    const bots = readBots(dataDir())
    const queued = readOutbox(dataDir())
    const enabled = active()
    return bots.map((bot) => {
      const conn = connStates.get(bot.id) || { status: 'idle', lastError: '', lastErrorAt: 0, lastEventAt: 0, lastReadyAt: 0 }
      const st = store.botState(bot.id)
      const pending = queued.filter((e) => e.botId === bot.id).length
      return {
        ...maskBot(bot),
        agentId: deps.resolveAgentForBot(channel, bot.id)?.id || null,
        state: !enabled ? 'disabled' : !bot.enabled ? 'disabled' : !botReady(bot) ? 'incomplete' : conn.status,
        online: conn.status === 'online',
        connected: conn.status === 'online',
        queue: pending,
        peerCount: deps.sessionCount(channel, bot.id),
        lastError: st.lastError || conn.lastError || '',
        lastErrorAt: st.lastErrorAt || conn.lastErrorAt || 0,
        lastInboundAt: st.lastInboundAt || bot.lastInboundAt || 0,
        pending,
        denied: st.lastDenied || null,
        deniedPreview: st.lastDenied ? maskPeer(st.lastDenied.id) : '',
      }
    })
  }

  function status() {
    const cfg = readConfig()
    const bots = botsStatus()
    return {
      slug: channel,
      enabled: active(),
      baseUrl: cfg.baseUrl,
      config: { ...cfg },
      botCount: bots.length,
      maxBots: 0,
      totalPeers: bots.reduce((n, b) => n + (Number(b.peerCount) || 0), 0),
      bots,
    }
  }

  // ── send-file tool body ──

  const sendFileTool = createSendFileTool({
    dataRoot: () => deps.dataRoot,
    dataDir,
    readConfig,
    botCreds: (bot, baseUrl) => botCreds(bot, baseUrl),
  })

  // ── PORT A services ──

  // The pack UI addresses the agent's ONE bot as `{botId}`; the channel's own
  // selfchecks (and the old standalone pack) used `{id}`. Accept both — a missing
  // reference must fail closed, never update "something".
  const botRef = (args) => String((args && typeof args === 'object' && (args.id || args.botId)) || '')

  const services = {
    status: () => status(),
    config: () => readConfig(),
    globalGet: () => ({ ...readConfig() }),
    globalSet: async (args) => {
      const patch = args && typeof args === 'object' ? (args.patch && typeof args.patch === 'object' ? args.patch : args) : {}
      const clean = {}
      if ('enabled' in patch) clean.enabled = patch.enabled !== false
      if ('baseUrl' in patch) clean.baseUrl = String(patch.baseUrl || '').trim()
      if (Object.keys(clean).length > 0) store.writeConfig(clean)
      syncConnections()
      return status()
    },
    // Opens the platform page in the user's real browser. The renderer has no
    // generic openExternal port, so the pack does it through electron's shell.
    openPlatform: async () => {
      const electron = await deps.hostRequire('electron')
      const shell = electron?.shell
      if (!shell || typeof shell.openExternal !== 'function') throw new Error('无法打开浏览器')
      await shell.openExternal(QQ_PLATFORM_URL)
      return { ok: true, url: QQ_PLATFORM_URL }
    },
    // Scan-to-bind (primary way to add a bot).
    pairStart: (args) => pairer.start({ botId: botRef(args) }),
    pairPoll: () => pairer.poll(),
    pairCancel: () => pairer.cancel(),
    sync: async () => {
      syncConnections()
      return status()
    },
    // On-demand flush of this channel's own outbox.
    drainOutbox: () => drainer.drain(),
    botsList: () => ({ bots: maskBots(readBots(dataDir())), maxBots: 0 }),
    botsAdd: async (args) => {
      const bot = addBot(dataDir(), args && typeof args === 'object' ? args.bot || args : {})
      takeoverDuplicateAppId(bot.id, bot.appId, bot.label)
      patchBotState(bot.id, { lastError: '', lastErrorAt: 0 })
      if (bot.appId) clearTokenCache(bot.appId)
      syncConnections()
      return { bot: maskBot(bot), bots: maskBots(readBots(dataDir())), maxBots: 0 }
    },
    botsUpdate: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const patch = a.patch && typeof a.patch === 'object' ? a.patch : a
      const bot = updateBot(dataDir(), botRef(a), patch)
      takeoverDuplicateAppId(bot.id, bot.appId, bot.label)
      patchBotState(bot.id, { lastError: '', lastErrorAt: 0 })
      if (bot.enabled !== false && botReady(bot) && !readConfig().enabled) store.writeConfig({ enabled: true })
      if (bot.appId) clearTokenCache(bot.appId)
      syncConnections()
      return { bot: maskBot(bot), bots: maskBots(readBots(dataDir())), maxBots: 0 }
    },
    botsRemove: async (args) => {
      const id = botRef(args)
      removeBot(dataDir(), id)
      stopBot(id)
      // The peer map belonged to a credential that no longer exists.
      try {
        deps.clearSessionContexts({ channel, botId: id })
      } catch (e) {
        warnOnce('clear-sessions', `clearSessionContexts failed: ${e instanceof Error ? e.message : String(e)}`)
      }
      return { ok: true, bots: maskBots(readBots(dataDir())), maxBots: 0 }
    },
    botsSetEnabled: async (args) => {
      const bot = setBotEnabled(dataDir(), botRef(args), args?.enabled === true)
      syncConnections()
      return { bot: maskBot(bot), bots: maskBots(readBots(dataDir())), maxBots: 0 }
    },
    botsReconnect: async (args) => {
      const id = botRef(args)
      stopBot(id)
      const bot = findBot(readBots(dataDir()), id)
      if (bot) startBot(bot)
      return { ok: true, bots: maskBots(readBots(dataDir())), maxBots: 0 }
    },
    botsAllowPeer: async (args) => {
      const id = botRef(args)
      if (args?.peer) {
        const bot = allowPeer(dataDir(), id, args.peer)
        syncConnections()
        patchBotState(id, { lastDenied: null })
        return { bot: maskBot(bot), bots: maskBots(readBots(dataDir())), maxBots: 0 }
      }
      // No explicit peer: use the last denied one recorded by the inbound path.
      const st = botState(id)
      if (!st.lastDenied?.id) return { ok: false, message: '没有可添加的发送者' }
      const bot = allowPeer(dataDir(), id, st.lastDenied.id)
      patchBotState(id, { lastDenied: null })
      syncConnections()
      return { bot: maskBot(bot), bots: maskBots(readBots(dataDir())), maxBots: 0 }
    },
  }

  function service(method, args) {
    const fn = services[String(method)]
    if (typeof fn !== 'function') throw new Error(`qq: unknown channel method: ${String(method)}`)
    return fn(args)
  }

  // ── lifecycle ──

  function start() {
    loadDelivered()
    dedupeExistingAppIds()
    syncConnections()
    startDrainTimer()
  }

  function stop() {
    pairer.stop()
    stopDrainTimer()
    for (const botId of [...connections.keys()]) stopBot(botId, { silent: true })
  }

  return {
    start,
    stop,
    status,
    service,
    agentIdForBot: (botId) => deps.resolveAgentForBot(channel, botId)?.id || null,
    hooks: createHooks({
      channel,
      dataDir: store.dataDir,
      dataRoot: deps.dataRoot,
      readPackConfig: () => deps.readConfig(),
      readChannelConfig: readConfig,
      drain: () => drainer.drain(),
      log: (m) => deps.log(`[qq] ${m}`),
    }),
    tools: {
      'send-file': (args, ctx) => sendFileTool(args, ctx),
    },
  }
}
