// channels/registry.js — channel discovery + the deps object every adapter gets.
//
// (#251: moved from the retired standalone `agents` pack into the host.)
//
// AUTO-DISCOVERY IS THE CONTRACT: `channels/<id>/index.js` is picked up from the
// directory listing, so a new transport adds a directory and touches NO shared
// file. A directory whose module fails to load, whose `id` differs from the
// directory name, that exports no `createRuntime`, or that does not declare the
// boolean `caps.multiAccount` is logged and skipped (fail-closed: a broken
// channel contributes nothing, the others keep working). `manager.ts` keeps a
// static fallback map for a packaged build (where only the bundle exists).
//
// The deps object is built HERE, once per (dataRoot, process). Everything the
// host owns is INJECTED (`botStore`, `hooks`) so this module stays plain ESM:
// no electron, no TS, no host import — `hostChannels.selfcheck.mjs` drives it
// with stubs and the main process drives it with the real host ports.
//
// THE WORD "AGENT" IN THIS SURFACE MEANS THE HOST BOT. `resolveAgentForBot`
// returns the `bots.json` record that owns a channel account, and an adapter
// hands that record back to `runAgent({ agent })`; the deps implementation turns
// `agent.id` into the run's `botId`. That single seam is what makes a channel
// reply land in the SAME memory, skills and soul as the bot's desktop chat.
//
// No channel is ever asked to send proactively: there is no
// flush-before-run path and no spool.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { bind, bindingForAccount, listBindings, unbind, unbindBot } from './bindings.js'
import {
  clearSessionContextsFor,
  countSessionContextsFor,
  createStickyStore,
  readSessionContext,
  rememberSessionContext,
  roomKeyFor,
} from './sessionmap-core.js'
import { createTitler } from './sessiontitle.js'

const SAFE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
/** Declared global knobs this gateway may persist (config.json). */
export const DECLARED_CONFIG_KEYS = ['enabled']
const EVENT_RING_MAX = 100

// ── Per-bot main chat ids (mirror of session/paths.ts) ────────────────────
//
// Every bot owns ONE persistent main chat shared with the desktop UI:
// `default` → `main`, custom bots → `main_<botId>`. Channel rooms resolve to
// that main chat via the leading `<botId>|…` segment of their roomKey.
const SAFE_BOT_ID = /^[A-Za-z0-9_-]{1,64}$/
const MAIN_CHAT_SUFFIX = /^main_[A-Za-z0-9_-]+$/

export function mainChatIdForBot(botId) {
  const id = typeof botId === 'string' ? botId : ''
  if (!id || id === 'default') return 'main'
  if (!SAFE_BOT_ID.test(id)) throw new Error(`invalid botId: ${JSON.stringify(botId)}`)
  return `main_${id}`
}

export function isMainChatId(id) {
  if (typeof id !== 'string') return false
  return id === 'main' || MAIN_CHAT_SUFFIX.test(id)
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

/**
 * Channel ids present on disk under `channelsDir` (a directory with an
 * `index.js` and a safe slug name). Sorted, so discovery order is stable.
 */
export function channelIds(channelsDir) {
  const dir = String(channelsDir || '')
  if (!dir || !existsSync(dir)) return []
  const out = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory() || !SAFE_SLUG.test(ent.name)) continue
    if (existsSync(join(dir, ent.name, 'index.js'))) out.push(ent.name)
  }
  out.sort()
  return out
}

/**
 * Loads every channel module from disk. Returns a Map<id, module> — fresh each
 * call (the caller owns the cache lifetime).
 */
export async function discoverChannels(channelsDir, { log } = {}) {
  const out = new Map()
  for (const id of channelIds(channelsDir)) {
    const file = join(String(channelsDir), id, 'index.js')
    let mod
    try {
      mod = await import(pathToFileURL(file).href)
    } catch (e) {
      log?.(`channel '${id}' failed to load: ${e instanceof Error ? e.message : String(e)}`)
      continue
    }
    const problem = moduleProblem(id, mod)
    if (problem) {
      log?.(problem)
      continue
    }
    out.set(id, mod)
  }
  return out
}

/** The shared fail-closed shape gate. `null` = the module is usable. */
export function moduleProblem(id, mod) {
  if (str(mod?.id) !== str(id)) {
    return `channel '${id}' declares id '${str(mod?.id)}' — skipped (must equal the directory)`
  }
  if (typeof mod.createRuntime !== 'function') return `channel '${id}' has no createRuntime export — skipped`
  if (!mod.caps || typeof mod.caps.multiAccount !== 'boolean') {
    return `channel '${id}' declares no boolean caps.multiAccount — skipped`
  }
  return null
}

/**
 * Discovery with a STATIC fallback: a packaged build ships only the bundle, so
 * the five shipped adapters are also reachable through `staticChannels` (a plain
 * object of already-imported modules). Disk wins when it has anything — that is
 * what makes a dropped-in third-party channel work without a rebuild.
 */
export async function discoverChannelsWithFallback(channelsDir, staticChannels, { log } = {}) {
  const found = await discoverChannels(channelsDir, { log })
  if (found.size > 0) return found
  for (const [id, mod] of Object.entries(staticChannels || {})) {
    const problem = moduleProblem(id, mod)
    if (problem) {
      log?.(`static ${problem}`)
      continue
    }
    found.set(id, mod)
  }
  return found
}

// ── event ring (status page: recent inbound/outbound facts) ──

function eventsFile(channelsRoot) {
  return join(String(channelsRoot), 'events.json')
}

export function readEventRing(channelsRoot) {
  try {
    const raw = existsSync(eventsFile(channelsRoot))
      ? JSON.parse(readFileSync(eventsFile(channelsRoot), 'utf8'))
      : null
    return Array.isArray(raw?.events) ? raw.events.filter((e) => e && typeof e === 'object') : []
  } catch {
    return []
  }
}

/**
 * Appends one diagnostic fact to the channel event ring (`<channelsRoot>/events.json`).
 * A binding change that moves an ACCOUNT between bots must leave a trace.
 */
export function appendEvent(channelsRoot, event) {
  const file = eventsFile(channelsRoot)
  const events = readEventRing(channelsRoot)
  events.push({ ts: Date.now(), ...event })
  const kept = events.length > EVENT_RING_MAX ? events.slice(events.length - EVENT_RING_MAX) : events
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, events: kept }, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch {
    /* the ring is diagnostics only; never fail a run because of it */
  }
  return kept
}

// ── gateway config ──

function gatewayConfigFile(channelsRoot) {
  return join(String(channelsRoot), 'config.json')
}

export function readGatewayConfig(channelsRoot) {
  try {
    const file = gatewayConfigFile(channelsRoot)
    const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const out = {}
    for (const key of DECLARED_CONFIG_KEYS) {
      if (key in src) out[key] = src[key]
    }
    return out
  } catch {
    return {}
  }
}

/** Persists only declared keys (config.json is a full replacement). */
export function writeGatewayConfig(channelsRoot, patch) {
  const clean = {}
  for (const key of DECLARED_CONFIG_KEYS) {
    if (patch && typeof patch === 'object' && key in patch) clean[key] = patch[key]
  }
  const file = gatewayConfigFile(channelsRoot)
  const next = { ...readGatewayConfig(channelsRoot), ...clean }
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch {
    /* a read-only data root keeps the previous config; the caller re-reads */
  }
  return next
}

// ── deps ──

/**
 * Builds the deps object handed to every channel adapter (CONTRACT.md §deps).
 *
 *   dataRoot      the app data root (paths, jails)
 *   channelsRoot  `<dataRoot>/bots/channels` — bindings, contexts, accounts
 *   botStore      { listBots(), getBot(botId) }          (bots/store.ts)
 *   hooks         the host ports every adapter needs (see below)
 *
 * `hooks` is REQUIRED to provide `runAgent`; everything else degrades to an
 * honest no-op so a partially wired host still starts (a channel that cannot
 * send is better than a boot loop).
 */
export function createChannelDeps({ dataRoot, channelsRoot, botStore, hooks, log, warn } = {}) {
  const root = String(dataRoot || '')
  const channels = String(channelsRoot || '')
  if (!root || !channels) throw new Error('createChannelDeps requires dataRoot and channelsRoot')
  const info = typeof log === 'function' ? log : () => {}
  const bad = typeof warn === 'function' ? warn : info
  const store = botStore && typeof botStore.getBot === 'function' ? botStore : { getBot: () => null, listBots: () => [] }
  const h = hooks && typeof hooks === 'object' ? hooks : {}

  const channelDir = (channel) => join(channels, str(channel))

  /** Per-channel sticky store, memoized for the life of this deps object. */
  const sticky = new Map()
  function stickyFor(channel) {
    const id = str(channel)
    const key = id || '_gateway'
    let entry = sticky.get(key)
    if (!entry) {
      const dir = id ? channelDir(id) : channels
      entry = createStickyStore({
        sessionIdsFile: join(dir, 'session-ids.json'),
        roomsFile: join(dir, 'rooms.json'),
      })
      sticky.set(key, entry)
    }
    return entry
  }

  // ONE titler per deps object (hence per process).
  const titler = createTitler({
    channelsRoot: channels,
    botStore: store,
    setSessionTitle: typeof h.setSessionTitle === 'function' ? h.setSessionTitle : undefined,
    channels: typeof h.channels === 'function' ? h.channels : undefined,
    log: info,
  })

  /** Best-effort wrappers: callers never need a try/catch (failures → null / {ok:false}). */
  const titleForSession = async (session) => {
    try {
      return await titler.titleFor(session)
    } catch {
      return null
    }
  }
  const applySessionTitle = async (session) => {
    try {
      return await titler.apply(session)
    } catch {
      return { ok: false, message: 'sessiontitle failed' }
    }
  }

  /** Real-time state-change push to the host (renderer refreshes on it). */
  const notifyChange = (event) => {
    try {
      if (typeof h.onStateChanged === 'function' && event && typeof event === 'object') h.onStateChanged(event)
    } catch {
      /* diagnostics only — a listener failure must never break a channel */
    }
  }

  /**
   * Releases the binding of an account that just changed owner. Used when a
   * channel duplicates/transfers credentials (e.g. the same QQ AppID or Telegram
   * token moved onto another host bot): the old host bot loses bindings.json,
   * the move is traced in the event ring, and the host is notified so the old
   * bot's UI stops claiming the account immediately.
   */
  const releaseBindingForAccount = (channel, accountId, opts = {}) => {
    const ch = str(channel)
    const acct = str(accountId)
    const binding = bindingForAccount(channels, ch, acct)
    if (!binding) return { released: false }
    const fromBotId = str(binding.botId)
    try {
      unbindBot(channels, fromBotId)
    } catch (e) {
      bad(`channel '${ch}' release binding for bot '${fromBotId}' failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    const toAccountId = str(opts?.toAccountId)
    const toBinding = toAccountId ? bindingForAccount(channels, ch, toAccountId) : null
    const toBotId = toBinding?.botId || toAccountId
    appendEvent(channels, {
      channel: ch,
      reason: 'bot-taken',
      detail: str(opts?.detail) || `账号「${acct}」已改由「${toBotId || '其他 Bot'}」使用`,
      botId: acct,
      from: fromBotId,
      to: toBotId,
    })
    notifyChange({ channel: ch, kind: 'unbound', botId: fromBotId })
    return { released: true, fromBotId, toBotId }
  }

  // Per-session queue for channel runs. Errors in one run must not poison the
  // chain for the next message sharing that Bot's main session.
  const channelRunChains = new Map()
  function runSerializedChannelRun(sessionId, fn) {
    const key = str(sessionId)
    const prev = channelRunChains.get(key) || Promise.resolve()
    const run = prev.then(fn, fn)
    const guard = run.catch(() => {})
    channelRunChains.set(key, guard)
    void guard.then(() => {
      if (channelRunChains.get(key) === guard) channelRunChains.delete(key)
    })
    return run
  }

  return {
    dataRoot: root,
    channelsRoot: channels,
    dataDir: channelDir,
    accountDir: (channel, accountId) => join(channelDir(channel), 'accounts', str(accountId)),

    log: (line) => info(`[channel] ${String(line)}`),
    warn: (line) => bad(`[channel] ${String(line)}`),
    /** Allowlisted host module loader (electron for openExternal / showItemInFolder). */
    hostRequire: typeof h.hostRequire === 'function' ? h.hostRequire : async (id) => {
      throw new Error(`channels: hostRequire('${id}') unavailable in this seat`)
    },

    readConfig: () => readGatewayConfig(channels),
    writeConfig: async (patch) => writeGatewayConfig(channels, patch),

    /** Every host bot (the adapters only ever read id/name/locale-ish fields). */
    listBots: () => {
      try {
        return store.listBots()
      } catch {
        return []
      }
    },
    getBot: (botId) => {
      try {
        return store.getBot(botId) || null
      } catch {
        return null
      }
    },

    listBindings: () => listBindings(channels),
    bind: (b) => bind(channels, b),
    unbind: (b) => unbind(channels, b),
    unbindBot: (botId) => unbindBot(channels, botId),
    /**
     * The host bot record that owns one channel account, or null (fail-closed).
     * The record carries `locale` so the titler can pick 微信 vs WeChat.
     */
    resolveAgentForBot: (channel, accountId) => {
      const row = bindingForAccount(channels, channel, accountId)
      if (!row) return null
      const bot = store.getBot(row.botId)
      if (!bot) return null
      return bot
    },

    roomKeyFor: (botId, channel, accountId, peerKey) => roomKeyFor(botId, channel, accountId, peerKey),
    sessionIdFor: (roomKey, channel) => {
      // Every adapter builds `<botId>|<channel>|<accountId>|<peerKey>`. Route
      // that room into the owning Bot's main chat so IM chats share the same
      // session/memory as the desktop chat. Opaque test roomKeys (no prefix)
      // keep the legacy sticky-id fallback.
      const key = str(roomKey)
      const sep = key.indexOf('|')
      if (sep > 0) {
        const prefix = key.slice(0, sep)
        if (prefix === 'default' || SAFE_BOT_ID.test(prefix)) {
          return mainChatIdForBot(prefix)
        }
      }
      return stickyFor(channel).sessionId(roomKey)
    },
    rememberSessionId: (roomKey, sessionId, channel) => stickyFor(channel).remember(roomKey, sessionId),
    rotateRoom: (roomKey, channel) => stickyFor(channel).rotate(roomKey),

    rememberSession: (record) => rememberSessionContext(channels, record),
    sessionContext: (sessionId) => readSessionContext(channels, sessionId),
    sessionCount: (channel, accountId) => countSessionContextsFor(channels, { channel, botId: accountId }),
    clearSessionContexts: (filter) => clearSessionContextsFor(channels, filter),

    ensureSession: async (sessionId, firstMessage, target) => {
      // `target.botId` is the CHANNEL ACCOUNT id; the host bot id is `target.agent.id`.
      const botId = str(target?.agent?.id)
      const mainChat = isMainChatId(sessionId)
      const res =
        typeof h.ensureSession === 'function'
          ? await h.ensureSession({
              sessionId,
              // The bot's main chat title is owned by the desktop surface
              // (`Fatiao` / Bot name). Never seed it from an inbound message.
              firstMessage: mainChat ? undefined : firstMessage,
              ...(botId ? { botId } : {}),
            })
          : { sessionId }
      // The session materialised — best-effort re-assert its title. The titler
      // call is fire-and-forget and MUST NOT delay or change `res`. Skip it for
      // the shared main chat: a channel must never overwrite the Bot's title.
      if (!mainChat && target) void titler.apply({ ...target, sessionId: res?.sessionId || sessionId })
      return res
    },

    /** Shared titler + fail-closed pass-throughs (ONE impl for every caller). */
    titler,
    applySessionTitle,
    titleForSession,

    /**
     * Records the room context, then runs the bot's agent turn.
     *
     * THE ROUTING SEAM (#251): `agent.id` is the HOST BOT id and it is handed to
     * the host as `botId`, so an external channel message and a desktop chat hit
     * the exact same memory, skills and soul. `skillPaths` is deliberately NOT
     * passed: the host resolves the enabled set from its own store for THIS bot
     * (`resolveEnabledSkillPaths(dataRoot, botId)`), which is fail-closed to the
     * bot's own skill directory.
     */
    runAgent: async ({ sessionId, goal, attachments, agent, room } = {}) => {
      const botId = str(agent?.id)
      if (!botId) throw new Error('channels: runAgent called without a resolved bot')
      if (typeof h.runAgent !== 'function') throw new Error('channels: runAgent port unavailable')
      const channelContext =
        room && typeof room === 'object'
          ? { ...room, sessionId, agentId: botId }
          : undefined
      // Serialize channel runs per session so two peers sharing the Bot's main
      // chat never interleave their reply context / metadata mid-run.
      return runSerializedChannelRun(sessionId, async () => {
        if (channelContext) rememberSessionContext(channels, channelContext)
        const args = { sessionId, goal, botId, permissionMode: { approvals: 'auto' } }
        if (Array.isArray(attachments) && attachments.length > 0) args.attachments = attachments
        if (channelContext) args.channelContext = channelContext
        return h.runAgent(args)
      })
    },

    cancelAgent: async (sessionId) =>
      typeof h.cancelAgent === 'function' ? h.cancelAgent(sessionId) : { ok: false, message: 'cancel unavailable' },
    /** Bots have one reply style: external channels only deliver the final result. */
    progressLevelFor: () => 'off',
    /** Plain-text approval reply intercept (resolved through the host approval bridge). */
    handleApprovalReply: (args) =>
      typeof h.handleApprovalReply === 'function' ? h.handleApprovalReply(args) : { handled: false },
    /** Button/callback approval action intercept (resolved through the host approval bridge). */
    handleApprovalAction: (args) =>
      typeof h.handleApprovalAction === 'function' ? h.handleApprovalAction(args) : { handled: false },
    /** Stores the platform message metadata so a later resolution can clear stale buttons. */
    setApprovalMessageMeta: (requestId, meta) => {
      if (typeof h.setApprovalMessageMeta === 'function') h.setApprovalMessageMeta(requestId, meta)
    },

    /** Diagnostics ring the status page reads (never load-bearing). */
    onInbound: (event) => appendEvent(channels, event),
    /** Real-time state-change push to the host (renderer refreshes on it). */
    notifyChange,
    /** Unbind the previous host bot when an account moves to another bot. */
    releaseBindingForAccount,
  }
}