// channels/registry.js — channel discovery + the deps object every adapter gets.
//
// AUTO-DISCOVERY IS THE CONTRACT: `channels/<id>/index.js` is picked up from the
// directory listing, so a port lane adds a directory and touches NO shared file.
// A directory whose module fails to load, whose `id` differs from the directory
// name, that exports no `createRuntime`, or that does not declare the boolean
// `caps.multiAccount` (v2: does one account hold one bot, or can every agent own
// its own?) is logged and skipped (fail-closed: a broken channel contributes
// nothing, the others keep working).
//
// The deps object is built HERE so the backend (main seat) and the pack's
// extension (agent seat) hand every channel the exact same surface. See
// CONTRACT.md for the frozen signatures.
//
// No channel is ever asked to send proactively: v7 deleted the onboarding
// guidance DM entirely (the run appendix asks one question per turn instead),
// so there is no flush-before-run path and no spool.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { addAgent, getAgent, listAgents } from '../agents.js'
import { bind, bindingForBot, listBindings, unbind, unbindAgent } from '../bindings.js'
import {
  clearSessionContextsFor,
  countSessionContextsFor,
  createStickyStore,
  readSessionContext,
  rememberSessionContext,
  roomKeyFor,
} from '../sessionmap-core.js'
import { computeRunSkillPaths } from '../skillpaths.js'
import { createTitler } from '../sessiontitle.js'

const SAFE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
/** Declared global knobs this pack may persist (options.json). */
export const DECLARED_CONFIG_KEYS = ['enabled']
const EVENT_RING_MAX = 100

function str(v) {
  return typeof v === 'string' ? v : ''
}

export function channelIds(packDir) {
  const dir = join(String(packDir), 'channels')
  if (!existsSync(dir)) return []
  const out = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory() || !SAFE_SLUG.test(ent.name)) continue
    if (existsSync(join(dir, ent.name, 'index.js'))) out.push(ent.name)
  }
  out.sort()
  return out
}

/**
 * Loads every channel module. Returns a Map<id, module> — fresh each call (the
 * caller owns the cache lifetime; the backend and the extension are different
 * module instances in different seats and must not share state).
 */
export async function discoverChannels(packDir, { log } = {}) {
  const out = new Map()
  for (const id of channelIds(packDir)) {
    const file = join(String(packDir), 'channels', id, 'index.js')
    let mod
    try {
      mod = await import(pathToFileURL(file).href)
    } catch (e) {
      log?.(`channel '${id}' failed to load: ${e instanceof Error ? e.message : String(e)}`)
      continue
    }
    if (str(mod?.id) !== id) {
      log?.(`channel '${id}' declares id '${str(mod?.id)}' — skipped (must equal the directory)`)
      continue
    }
    if (typeof mod.createRuntime !== 'function') {
      log?.(`channel '${id}' has no createRuntime export — skipped`)
      continue
    }
    if (!mod.caps || typeof mod.caps.multiAccount !== 'boolean') {
      log?.(`channel '${id}' declares no boolean caps.multiAccount — skipped`)
      continue
    }
    out.set(id, mod)
  }
  return out
}

// ── event ring (status page: recent inbound/outbound facts) ──

function eventsFile(packDir) {
  return join(String(packDir), 'data', 'events.json')
}

export function readEventRing(packDir) {
  try {
    const raw = existsSync(eventsFile(packDir)) ? JSON.parse(readFileSync(eventsFile(packDir), 'utf8')) : null
    return Array.isArray(raw?.events) ? raw.events.filter((e) => e && typeof e === 'object') : []
  } catch {
    return []
  }
}

/** Appends one diagnostic fact to the channel event ring (`data/events.json`).
 *  Exported for the pack core: a binding change that moves an ACCOUNT between
 *  agents must leave a trace (the old owner goes offline silently otherwise). */
export function appendEvent(packDir, event) {
  const file = eventsFile(packDir)
  const events = readEventRing(packDir)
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

// ── deps ──

function readPackConfigFile(packDir) {
  const file = join(String(packDir), 'config.json')
  try {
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

/**
 * Builds the deps object handed to every channel adapter (CONTRACT.md §deps).
 * `hostCall` is the seat's allowlisted host port; everything else is disk I/O on
 * this pack's own data.
 */
export function createChannelDeps({ dataRoot, packDir, hostCall, hostRequire, log, warn } = {}) {
  const root = String(dataRoot || '')
  const pack = String(packDir || '')
  if (!root || !pack) throw new Error('createChannelDeps requires dataRoot and packDir')
  const dataDir = join(pack, 'data')
  const channelDir = (channel) => join(dataDir, 'channels', String(channel))
  const call = typeof hostCall === 'function' ? hostCall : async () => {
    throw new Error('agent-bot: host bridge unavailable')
  }
  const info = typeof log === 'function' ? log : () => {}
  const bad = typeof warn === 'function' ? warn : info

  const sticky = new Map()
  function stickyFor(channel) {
    const id = str(channel)
    const key = id || '_pack'
    let store = sticky.get(key)
    if (!store) {
      const dir = id ? channelDir(id) : dataDir
      store = createStickyStore({
        sessionIdsFile: join(dir, 'session-ids.json'),
        roomsFile: join(dir, 'rooms.json'),
      })
      sticky.set(key, store)
    }
    return store
  }

  /** Persists only declared keys (config.json is a full replacement). */
  async function writeConfig(patch) {
    const clean = {}
    for (const key of DECLARED_CONFIG_KEYS) {
      if (patch && typeof patch === 'object' && key in patch) clean[key] = patch[key]
    }
    if (Object.keys(clean).length === 0) return readPackConfigFile(pack)
    await call('setPluginConfig', { patch: clean })
    return readPackConfigFile(pack)
  }

  /**
   * The onboarding-flush path is GONE (v7): no channel is asked to send the
   * first message. `agentOnboardStart` only records pending; the extension
   * appendix asks exactly one question per turn inside the agent's own reply.
   */

  // ONE titler per deps object (hence per process/seat). backend (main seat) and
  // extension (agent seat) each build their own deps and therefore their own
  // titler; the channel modules load at most once inside it.
  const titler = createTitler({ dataDir, packDir: pack, hostCall: call, log: info })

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

  return {
    dataRoot: root,
    packDir: pack,
    dataDir: channelDir,

    log: (line) => info(`[channel] ${String(line)}`),
    warn: (line) => bad(`[channel] ${String(line)}`),
    /** Allowlisted host module loader (electron for openExternal / showItemInFolder). */
    hostRequire: typeof hostRequire === 'function' ? hostRequire : async (id) => {
      throw new Error(`agent-bot: hostRequire('${id}') unavailable in this seat`)
    },

    readConfig: () => readPackConfigFile(pack),
    writeConfig,

    listAgents: () => listAgents(dataDir),
    getAgent: (agentId) => getAgent(dataDir, agentId),
    addAgent: (input) => addAgent(dataDir, input),

    listBindings: () => listBindings(dataDir),
    bind: (b) => bind(dataDir, b),
    unbind: (b) => unbind(dataDir, b),
    unbindAgent: (agentId) => unbindAgent(dataDir, agentId),
    /** The agent record that owns one channel bot, or null (fail-closed). */
    resolveAgentForBot: (channel, botId) => {
      const b = bindingForBot(dataDir, channel, botId)
      if (!b) return null
      return getAgent(dataDir, b.agentId)
    },

    roomKeyFor: (agentId, channel, botId, peerKey) => roomKeyFor(agentId, channel, botId, peerKey),
    sessionIdFor: (roomKey, channel) => stickyFor(channel).sessionId(roomKey),
    rememberSessionId: (roomKey, sessionId, channel) => stickyFor(channel).remember(roomKey, sessionId),
    rotateRoom: (roomKey, channel) => stickyFor(channel).rotate(roomKey),

    rememberSession: (record) => rememberSessionContext(dataDir, record),
    sessionContext: (sessionId) => readSessionContext(dataDir, sessionId),
    sessionCount: (channel, botId) => countSessionContextsFor(dataDir, { channel, botId }),
    clearSessionContexts: (filter) => clearSessionContextsFor(dataDir, filter),

    ensureSession: (sessionId, firstMessage, target) =>
      call('ensureSessionDir', {
        sessionId,
        ...(firstMessage ? { firstMessage } : {}),
        permissionMode: { approvals: 'auto' },
      }).then((res) => {
        // #1: the session materialised — best-effort re-assert its title. The
        // titler call is fire-and-forget and MUST NOT delay or change `res`
        // (ensureSessionDir stays write-once; the title is a follow-up only).
        if (target) void titler.apply({ ...target, sessionId: res?.sessionId || sessionId })
        return res
      }),

    /** Shared titler + fail-closed pass-throughs (backend / extension reuse ONE impl). */
    titler,
    applySessionTitle,
    titleForSession,

    /** Records the room context, then runs the agent turn. */
    runAgent: async ({ sessionId, goal, attachments, agent, room } = {}) => {
      if (room && typeof room === 'object') {
        rememberSessionContext(dataDir, { sessionId, agentId: agent?.id, ...room })
      }
      const args = { sessionId, goal, permissionMode: { approvals: 'auto' } }
      if (Array.isArray(attachments) && attachments.length > 0) args.attachments = attachments
      args.skillPaths = computeRunSkillPaths({ dataRoot: root, dataDir, agent })
      return call('agentRun', args)
    },

    cancelAgent: (sessionId) => call('agentCancel', { sessionId }),
    progressLevelFor: (agent) => (agent && str(agent.replyProgress)) || 'verbose',

    /** Diagnostics ring the status page reads (never load-bearing). */
    onInbound: (event) => appendEvent(pack, event),
  }
}
