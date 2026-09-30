// backend.js — the agent-bot pack backend (main seat).
//
// Pure ESM, node builtins only, no top-level await, no npm dependencies. Loaded
// by the host's pluginRuntime.loadPackBackend via pathToFileURL, which calls
// register(bridge) once per (re)load. The host re-applies setDataRoot after every
// reload — this module state is therefore rebuilt per load.
//
// SEAT GUARD (v9): the same backend.js is also loaded INSIDE the sandbox agent
// worker (workerAgentBackends) to host the `seat:'agent'` tools. The worker
// bridge replays `app-ready` once after load, but the worker has no run-scoped
// ports at that moment — a channel poller started there fails every inbound
// message with "[workerAgentBackends] no active run context", and the failure
// notice is sent to the real user. channel runtimes therefore belong to the
// MAIN seat only (see isWorkerSeat); the worker still gets the channel MODULES
// via the extension, which is a separate code path.
//
// Responsibilities:
//  1. discover the channel adapters (registry.js) and own one runtime each
//  2. PORT A services for the pack UI (agents / status / channelSet /
//     channelClear / agentCreateWithChannel / agentOnboardStart / channelCall)
//  3. lifecycle: start the channel runtimes on app-ready, stop them on
//     before-quit / plugin-disabled
//  4. the pack-level `send-file` tool: route to the channel that owns the
//     calling session (resolved from ctx.sessionId, never from "the last chat")
//     and the `agent-update` agent-seat tool (the user's onboarding answers)
//
// The channel runtimes own the network connections. The extension (agent seat)
// reads the same data and routes PORT B hooks to the same channel modules.

import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { MAX_AGENTS, NAME_MAX, addAgent, defaultAgentName, getAgent, listAgents, removeAgent, updateAgent } from './agents.js'
import { bindingForAgent, bindingForBot, listBindings, unbindAgent } from './bindings.js'
import { clearAgentChannel, channelInfo, setAgentChannel } from './channelset.js'
import { migrateLegacyChannels } from './migrate.js'
import {
  clearOnboarding,
  isOnboardingPending,
  markOnboardingSteps,
  onboardLocale,
  readOnboardingFor,
  startOnboarding,
} from './onboarding.js'
import { readSessionContext } from './sessionmap-core.js'
import {
  MEMORY_TARGETS,
  TARGET_CHAR_LIMITS,
  addAgentMemory,
  clearAgentMemory,
  readAgentMemory,
  removeAgentMemory,
  replaceAgentMemory,
  searchAgentMemory,
  targetChars,
} from './memory.js'
import { createChannelDeps, discoverChannels, readEventRing } from './channels/registry.js'
import { isSafeSkillSlug, agentSkillDir, agentSkillsRoot, listAgentSkills, removeAgentSkill } from './skillpaths.js'

const SLUG = 'agent-bot'
const PACK_DIR = dirname(fileURLToPath(import.meta.url))

let BRIDGE = null
let DATA_ROOT = ''
let DEPS = null
/** id -> channel runtime */
const runtimes = new Map()
/** id -> channel module (for label/caps) */
const modules = new Map()
let discovery = null

function str(v) {
  return typeof v === 'string' ? v : ''
}

function log(line) {
  console.log(`[${SLUG}] ${line}`)
}

function warn(line) {
  console.warn(`[${SLUG}] ${line}`)
}

/**
 * The sandbox worker loads this same module to host the agent-seat tools; its
 * bridge carries `seat: 'worker'`. Only the main seat owns channel runtimes
 * (network connections / pollers); a missing field means the main seat so the
 * desktop behaviour can never regress.
 */
function isWorkerSeat() {
  return BRIDGE !== null && BRIDGE.seat === 'worker'
}

function requireDeps() {
  if (!DEPS) throw new Error('agent-bot: dataRoot not initialized')
  return DEPS
}

/** The pack's own data dir: identical in both seats (the worker bridge carries it). */
function dataDir() {
  const fromBridge = BRIDGE && typeof BRIDGE.dataDir === 'string' ? BRIDGE.dataDir : ''
  return fromBridge || join(PACK_DIR, 'data')
}

/** Raw host service call (PORT B / PORT A services; allowlisted names only). */
function hostCall(name, args) {
  if (!BRIDGE?.host || typeof BRIDGE.host.call !== 'function') {
    return Promise.reject(new Error('agent-bot: host bridge unavailable'))
  }
  return BRIDGE.host.call(name, args)
}

/** Channel modules discovered lazily — the worker seat never runs bindRoot. */
async function ensureModules() {
  if (modules.size > 0) return modules
  if (!discovery) {
    discovery = discoverChannels(PACK_DIR, { log: (m) => warn(m) })
      .then((found) => {
        for (const [id, mod] of found) if (!modules.has(id)) modules.set(id, mod)
        return modules
      })
      .catch((e) => {
        discovery = null
        warn(`channel discovery failed: ${e instanceof Error ? e.message : String(e)}`)
        return modules
      })
  }
  return discovery
}

function infoFor(channel) {
  const mod = modules.get(str(channel))
  return mod ? channelInfo(mod, channel) : null
}

function agentById(agentId) {
  return getAgent(dataDir(), agentId)
}

/** Binds the pack to one data root: deps + one runtime per discovered channel. */
async function bindRoot(root) {
  // Worker seat: no channel runtimes, ever (their ports are run-scoped there).
  if (isWorkerSeat()) return
  DATA_ROOT = String(root)
  const dir = dataDir()
  mkdirSync(join(dir, 'channels'), { recursive: true })

  // Tear down the previous runtimes before replacing them (a re-bind on the same
  // process must not leave a second poller behind).
  for (const runtime of runtimes.values()) {
    try {
      await runtime.stop()
    } catch {
      /* best-effort */
    }
  }
  runtimes.clear()
  modules.clear()

  DEPS = createChannelDeps({
    dataRoot: DATA_ROOT,
    packDir: PACK_DIR,
    hostCall,
    hostRequire: (id) => {
      if (!BRIDGE || typeof BRIDGE.require !== 'function') {
        return Promise.reject(new Error('agent-bot: host require unavailable'))
      }
      return BRIDGE.require(id)
    },
    log,
    warn,
  })

  // One-shot import of the five standalone channel packs (no-op until the
  // Assemble lane lands it; idempotent).
  try {
    migrateLegacyChannels({ dataRoot: DATA_ROOT, dataDir: dir, log })
  } catch (e) {
    warn(`migration failed: ${e instanceof Error ? e.message : String(e)}`)
  }

  const discovered = await discoverChannels(PACK_DIR, { log: (m) => warn(m) })
  for (const [channelId, mod] of discovered) {
    try {
      runtimes.set(channelId, mod.createRuntime(DEPS))
      modules.set(channelId, mod)
    } catch (e) {
      // One broken channel must not take the pack down: it contributes nothing.
      warn(`channel '${channelId}' failed to create a runtime: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  log(`channels: ${[...runtimes.keys()].join(', ') || 'none'}`)
}

function packEnabled() {
  try {
    return requireDeps().readConfig()?.enabled !== false
  } catch {
    return false
  }
}

/** Starts/stops every channel runtime according to the gateway master switch. */
async function sync() {
  if (!DEPS || isWorkerSeat()) return
  for (const [channelId, runtime] of runtimes) {
    try {
      if (packEnabled()) await runtime.start()
      else await runtime.stop()
    } catch (e) {
      warn(`channel '${channelId}' sync failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

async function stopAll() {
  for (const runtime of runtimes.values()) {
    try {
      await runtime.stop()
    } catch {
      /* best-effort */
    }
  }
}

// ── status ──

function channelStatus(channelId) {
  const runtime = runtimes.get(channelId)
  const mod = modules.get(channelId)
  let snapshot = null
  let error = ''
  try {
    snapshot = runtime ? runtime.status() : null
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  }
  const bots = Array.isArray(snapshot?.bots) ? snapshot.bots : []
  return {
    channel: channelId,
    label: mod?.label ?? { zh: channelId, en: channelId },
    caps: mod?.caps ?? {},
    enabled: snapshot?.enabled === true,
    botCount: Number(snapshot?.botCount) || bots.length,
    connected: bots.filter((b) => b.connected).length,
    outbox: bots.reduce((n, b) => n + (Number(b.queue) || 0), 0),
    totalPeers: Number(snapshot?.totalPeers) || 0,
    error,
    bots,
  }
}

function status() {
  const agents = DATA_ROOT ? listAgents(dataDir()) : []
  const bindings = DATA_ROOT ? listBindings(dataDir()) : []
  return {
    slug: SLUG,
    enabled: packEnabled(),
    agents: agents.length,
    bindings: bindings.length,
    channels: [...runtimes.keys()].map(channelStatus),
    events: readEventRing(PACK_DIR).slice(-20),
  }
}

// ── channel binding (v2: one agent → one channel) ──

function channelsSummary() {
  return [...modules.keys()].map((channelId) => ({
    channel: channelId,
    ...(modules.get(channelId)?.label ? { label: modules.get(channelId).label } : {}),
    caps: modules.get(channelId)?.caps ?? {},
  }))
}

async function channelSet(args) {
  return setAgentChannel({
    dataDir: dataDir(),
    agentId: str(args?.agentId),
    channel: str(args?.channel),
    brand: str(args?.brand) || undefined,
    botId: str(args?.botId) || undefined,
    infoFor,
    runtimeFor: (ch) => runtimes.get(ch) || null,
    warn,
  })
}

async function channelClear(args) {
  return clearAgentChannel({
    dataDir: dataDir(),
    agentId: str(args?.agentId),
    infoFor,
    runtimeFor: (ch) => runtimes.get(ch) || null,
    warn,
  })
}

async function agentsRemove(args) {
  const agentId = str(args?.agentId)
  const previous = listBindings(dataDir()).find((b) => b.agentId === agentId) || null
  // The channel teardown validates that the agent exists, so it runs BEFORE the
  // store row is dropped; the agent itself is removed after that.
  if (previous) {
    await clearAgentChannel({ dataDir: dataDir(), agentId, infoFor, runtimeFor: (ch) => runtimes.get(ch) || null, warn })
  }
  const removed = removeAgent(dataDir(), agentId)
  try {
    unbindAgent(dataDir(), agentId)
  } catch (e) {
    warn(`unbindAgent failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  // A removed agent must not leave a pending onboarding record behind (the
  // extension would keep injecting its guidance appendix forever).
  clearOnboarding(dataDir(), agentId)
  try {
    rmSync(join(dataDir(), 'agents', removed.id), { recursive: true, force: true })
  } catch (e) {
    warn(`agent dir cleanup failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  return { agents: listAgents(dataDir()), bindings: listBindings(dataDir()) }
}

// ── v7: create with a channel, then the bot asks three questions one at a time ──

/**
 * The channel's own label for the user's language. A channel that serves two
 * brands (feishu / lark selection) exposes `labelForBrand(brand, lang)` and its
 * label WINS — the created name must read 飞书 agent / Lark agent, never the
 * combined picker label.
 */
function channelLabelFor(mod, brand, locale) {
  const lang = onboardLocale(locale) === 'zh' ? 'zh' : 'en'
  if (typeof mod.labelForBrand === 'function') {
    const branded = mod.labelForBrand(brand, lang)
    if (typeof branded === 'string' && branded.trim()) return branded.trim()
  }
  const label = mod.label
  const text = lang === 'zh' ? label?.zh : label?.en
  return str(text) || str(mod.id)
}

/**
 * PORT A (v7 CREATE): the page pairs the channel FIRST (the panel talks to the
 * channel with no agent; the channel writes its own bot/account record), then
 * calls this to create + bind in one step. `botId` adopts the record the
 * pairing just produced; omitted, the multi-account channels allocate their own
 * (id = agent id). The default name is the channel label + " agent" — no LLM
 * naming. Fail-closed on an unknown channel and (through channelSet) on a
 * single-account channel another agent owns — the error names that owner. A
 * failed bind rolls the fresh agent back so the list never shows a ghost.
 */
async function agentCreateWithChannel(args) {
  const dir = dataDir()
  requireDeps()
  const channel = str(args?.channel).trim()
  const brand = str(args?.brand).trim() || undefined
  const botId = str(args?.botId).trim() || undefined
  if (!channel) throw new Error('请先选择一个渠道')
  await ensureModules()
  const mod = modules.get(channel)
  if (!mod) throw new Error(`未知渠道：${channel}`)
  const name = defaultAgentName(channelLabelFor(mod, brand, args?.locale))
  const agent = addAgent(dir, { name, persona: '', reuseFatiaoSkills: true })
  try {
    // Own (empty) skill tree from the first second: the user may already ask the
    // agent to write itself a skill before the channel even comes online.
    mkdirSync(agentSkillsRoot(dir, agent.id), { recursive: true })
    const bound = await channelSet({ agentId: agent.id, channel, brand, botId })
    return { agentId: agent.id, channel: bound.channel, botId: bound.botId, name: agent.name }
  } catch (e) {
    try {
      removeAgent(dir, agent.id)
    } catch (rollback) {
      warn(`create rollback failed: ${rollback instanceof Error ? rollback.message : String(rollback)}`)
    }
    try {
      rmSync(join(dir, 'agents', agent.id), { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
    throw e
  }
}

/**
 * PORT A (v7 ONBOARDING): the channel is ready → mark the agent pending. This
 * sends NOTHING: no channel ever sends the first message. The run appendix
 * (extension.js) asks exactly ONE question per turn — the record's current
 * step — until the user answered all three. Same channel + still open → the
 * record is kept as is (reopening the page must not restart the questions);
 * a different channel → a fresh record (one agent, one channel).
 */
async function agentOnboardStart(args) {
  const dir = dataDir()
  const agentId = str(args?.agentId)
  const agent = getAgent(dir, agentId)
  if (!agent) throw new Error(`智能体不存在：${agentId}`)
  const binding = bindingForAgent(dir, agentId)
  if (!binding) throw new Error('这个智能体还没有渠道，先在页面里选一个渠道并完成配置')
  const existing = readOnboardingFor(dir, agentId)
  if (existing && existing.channel === binding.channel) {
    return {
      agentId,
      channel: binding.channel,
      botId: binding.botId,
      done: existing.done === true,
      pending: isOnboardingPending(existing),
      step: existing.step,
      locale: existing.locale,
    }
  }
  const record = startOnboarding(dir, { agentId, channel: binding.channel, locale: str(args?.locale) })
  return {
    agentId,
    channel: binding.channel,
    botId: binding.botId,
    done: false,
    pending: true,
    step: record.step,
    locale: record.locale,
  }
}

/**
 * Agent-seat tool (tools.json kind:'native', seat:'agent' — v7): the user
 * answered ONE of the three questions inside a channel conversation. The agent
 * is resolved from the onboarding record of the calling session (fallback: the
 * single agent whose channel owns that session). Nothing provided → fail closed
 * with actionable text; each call marks its step(s) answered and the record goes
 * done after the third.
 */
async function agentUpdateTool(args, ctx) {
  const dir = dataDir()
  const sid = typeof ctx?.sessionId === 'string' ? ctx.sessionId : ''
  const session = sid ? readSessionContext(dir, sid) : null
  if (!session) throw new Error('当前会话不是渠道会话，无法确定要更新哪个智能体')
  const recorded = readOnboardingFor(dir, session.agentId)
  const fallback = recorded ? null : bindingForBot(dir, session.channel, session.botId)
  const agentId = recorded ? session.agentId : str(fallback?.agentId)
  if (!agentId) throw new Error('这个会话没有对应的智能体（可能它已被删除），无法更新')
  const incoming = args && typeof args === 'object' ? args : {}
  const patch = {}
  if (typeof incoming.name === 'string') {
    const name = incoming.name.trim().slice(0, NAME_MAX)
    if (!name) throw new Error('名字不能为空（也可以只答其它两项，名字保持现在的）')
    patch.name = name
  }
  if (typeof incoming.persona === 'string') patch.persona = incoming.persona
  if (typeof incoming.reuseFatiaoSkills === 'boolean') patch.reuseFatiaoSkills = incoming.reuseFatiaoSkills
  if (Object.keys(patch).length === 0) {
    throw new Error('至少提供一项：名字（name）、身份（persona）或是否复用全局技能（reuseFatiaoSkills）。')
  }
  const agent = updateAgent(dir, agentId, patch)
  // v7 one-question-per-turn: every FIELD PRESENT in this call marks its step
  // answered (an empty persona counts); after the third the record is done and
  // the appendix disappears. A session without an on-boarding record (an agent
  // the user renamed later) simply has nothing to mark.
  const steps = []
  if (typeof incoming.name === 'string') steps.push('name')
  if (typeof incoming.persona === 'string') steps.push('persona')
  if (typeof incoming.reuseFatiaoSkills === 'boolean') steps.push('reuse')
  const record = markOnboardingSteps(dir, agentId, steps)
  return {
    agentId: agent.id,
    name: agent.name,
    persona: agent.persona,
    reuseFatiaoSkills: agent.reuseFatiaoSkills,
    onboardingDone: record ? record.done === true : false,
    onboardingStep: record ? record.step : '',
  }
}

// ── agent memory (one store per agent, written from the chat) ──
//
// The store is the agent's own (`data/agents/<agentId>/memory.json`, memory.js);
// the prompt appendix that lists it is assembled by extension.js. BOTH tools
// resolve their agent from the CALLING SESSION (ctx.sessionId → data/sessions.json)
// exactly like agent-update — never from a model-supplied id, so a channel
// conversation can only ever read/write its own agent's memory.

/** `{dir, agent, session}` for a channel session, or a fail-closed throw. */
function agentForSession(ctx, what) {
  const dir = dataDir()
  const sid = typeof ctx?.sessionId === 'string' ? ctx.sessionId : ''
  const session = sid ? readSessionContext(dir, sid) : null
  if (!session) throw new Error(`当前会话不是渠道会话，无法确定${what}`)
  const agent = getAgent(dir, session.agentId)
  if (!agent) throw new Error(`这个会话对应的智能体已经不存在了（${session.agentId}），${what}暂时不可用`)
  return { dir, agent, session }
}

function memoryUsage(dir, agentId) {
  const { entries } = readAgentMemory(dir, agentId)
  const used = MEMORY_TARGETS.reduce((n, t) => n + targetChars(entries, t), 0)
  const max = MEMORY_TARGETS.reduce((n, t) => n + TARGET_CHAR_LIMITS[t], 0)
  return { entries, count: entries.length, used, max }
}

/**
 * Tool `agent-memory` (tools.json kind:'native', seat:'agent'): add / replace /
 * remove ONE entry of the calling agent's own memory. Envelope mirrors the
 * onboarding tool: a plain object on success, a throw with actionable copy
 * otherwise (the host renders it as the tool's error result).
 */
async function agentMemoryTool(args, ctx) {
  const { dir, agent, session } = agentForSession(ctx, '这是哪个智能体的记忆')
  const incoming = args && typeof args === 'object' ? args : {}
  const action = str(incoming.action).trim().toLowerCase()
  const target = str(incoming.target).trim().toLowerCase()
  const content = str(incoming.content).trim()
  const oldText = str(incoming['old-text']).trim() || str(incoming.old_text).trim() || str(incoming.oldText).trim()
  const category = str(incoming.category).trim()

  if (!MEMORY_TARGETS.includes(target)) {
    throw new Error(`target 只能是 user / memory / failure（收到 ${target || '空'}）`)
  }

  if (action === 'add') {
    if (!content) throw new Error('add 需要 content：把要记住的那一条事实写进去')
    const res = addAgentMemory(dir, agent.id, { target, content, category, room: session.roomKey })
    if (!res.ok) {
      throw new Error(res.needsConsolidate ? `${res.reason}。先用 action=replace/remove 整理同类的旧条目，再添加新的。` : res.reason)
    }
    const usage = memoryUsage(dir, agent.id)
    return {
      agentId: agent.id,
      action,
      target,
      added: res.added !== false,
      stored: res.entry,
      entries: usage.count,
      message: res.added === false ? '已经有一条一样的了，没有重复添加。' : `已记入 ${target}（共 ${usage.count} 条）。`,
    }
  }

  if (action === 'replace') {
    if (!oldText) throw new Error('replace 需要 old-text：原文里一段唯一能定位到那条记忆的文字')
    if (!content) throw new Error('replace 需要 content：改写后的完整内容')
    const res = replaceAgentMemory(dir, agent.id, { target, oldText, content })
    if (!res.ok) throw new Error(res.reason)
    const usage = memoryUsage(dir, agent.id)
    return { agentId: agent.id, action, target, replaced: true, stored: res.entry, entries: usage.count, message: '已更新那条记忆。' }
  }

  if (action === 'remove') {
    if (!oldText) throw new Error('remove 需要 old-text：原文里一段唯一能定位到那条记忆的文字')
    const res = removeAgentMemory(dir, agent.id, { target, oldText })
    if (!res.ok) throw new Error(res.reason)
    const usage = memoryUsage(dir, agent.id)
    return { agentId: agent.id, action, target, removed: true, entries: usage.count, message: `已删除，剩 ${usage.count} 条。` }
  }

  throw new Error(`action 只能是 add / replace / remove（收到 ${action || '空'}）`)
}

/**
 * Tool `agent-memory-search` (tools.json kind:'native', seat:'agent'): keyword
 * search over the calling agent's own entries. `limit` is clamped inside the
 * store (1–20); an empty result still reports the total so the model knows
 * whether the miss is "not remembered" or "searched nothing".
 */
async function agentMemorySearchTool(args, ctx) {
  const { dir, agent } = agentForSession(ctx, '这是哪个智能体的记忆')
  const incoming = args && typeof args === 'object' ? args : {}
  const query = str(incoming.query).trim()
  if (!query) throw new Error('query 不能为空')
  const target = str(incoming.target).trim().toLowerCase()
  const hits = searchAgentMemory(dir, agent.id, {
    query,
    target: MEMORY_TARGETS.includes(target) ? target : '',
    limit: incoming.limit,
  })
  const usage = memoryUsage(dir, agent.id)
  return {
    agentId: agent.id,
    query,
    total: usage.count,
    count: hits.length,
    entries: hits.map((e) => ({
      target: e.target,
      content: e.content,
      ...(e.category ? { category: e.category } : {}),
    })),
    ...(hits.length === 0 ? { message: `没有匹配「${query}」的记忆（这个智能体共 ${usage.count} 条）。` } : {}),
  }
}

// ── send-file (pack-level tool, routed by session) ──
async function sendFileTool(args, ctx) {
  const deps = requireDeps()
  const sid = typeof ctx?.sessionId === 'string' ? ctx.sessionId : str(args?.sessionId)
  if (!sid) throw new Error('当前会话不是渠道会话，无法确定发送对象')
  const session = deps.sessionContext(sid)
  if (!session) throw new Error('当前会话不是渠道会话，无法确定发送对象')
  const runtime = runtimes.get(session.channel)
  if (!runtime) throw new Error(`渠道 ${session.channel} 未加载，无法发送文件`)
  const tool = runtime.tools && typeof runtime.tools['send-file'] === 'function' ? runtime.tools['send-file'] : null
  if (!tool) throw new Error(`${session.channel} 渠道不支持发送文件`)
  return tool(args, ctx)
}

// ── register ──

export function register(bridge) {
  BRIDGE = bridge
  const envRoot = str(process.env['FATIAO_DATA_ROOT']).trim()
  if (envRoot) DATA_ROOT = envRoot

  bridge.registerTool('send-file', sendFileTool)
  // Agent-seat tool (tools.json kind:'native', seat:'agent'): the user answered
  // the onboarding questions in a channel chat. It executes in pi's seat (main
  // inproc OR the sandbox worker) and only touches the pack's own stores.
  bridge.registerTool('agent-update', agentUpdateTool)
  // Agent-seat tools (tools.json kind:'native', seat:'agent'): the agent's own
  // long-term memory. Same seat rationale as agent-update — they execute in pi's
  // seat and only touch the pack's own stores (the worker fs jail allows
  // `agent/plugins/**`, where this pack's data dir lives).
  bridge.registerTool('agent-memory', agentMemoryTool)
  bridge.registerTool('agent-memory-search', agentMemorySearchTool)

  // PORT A — the pack UI's only backend surface.
  bridge.registerService('agentsList', () => ({ max: MAX_AGENTS, agents: DATA_ROOT ? listAgents(dataDir()) : [] }))
  bridge.registerService('agentsAdd', (args) => {
    const a = args && typeof args === 'object' ? args : {}
    if (!DATA_ROOT) throw new Error('agent-bot: dataRoot not initialized')
    const agent = addAgent(dataDir(), a.agent || a)
    return { agent, agents: listAgents(dataDir()) }
  })
  bridge.registerService('agentsUpdate', (args) => {
    const a = args && typeof args === 'object' ? args : {}
    const agent = updateAgent(dataDir(), a.agentId, a.patch || {})
    return { agent, agents: listAgents(dataDir()) }
  })
  bridge.registerService('agentsRemove', (args) => agentsRemove(args))
  // PORT A (page): one agent's memory, read-only + 清空. Entries are WRITTEN by
  // chatting with the agent (the two agent-seat tools above); the page never
  // edits one. `room` stays server-side (it embeds the peer key).
  bridge.registerService('agentMemory', (args) => {
    const a = args && typeof args === 'object' ? args : {}
    const agentId = str(a.agentId)
    if (!DATA_ROOT) throw new Error('agent-bot: dataRoot not initialized')
    const dir = dataDir()
    if (!getAgent(dir, agentId)) throw new Error(`智能体不存在：${agentId}`)
    if (str(a.op) === 'clear') {
      const res = clearAgentMemory(dir, agentId)
      return { agentId, entries: [], count: 0, used: 0, max: memoryUsage(dir, agentId).max, removed: res.removed }
    }
    const usage = memoryUsage(dir, agentId)
    return {
      agentId,
      count: usage.count,
      used: usage.used,
      max: usage.max,
      entries: usage.entries.map((e) => ({
        id: e.id,
        target: e.target,
        content: e.content,
        ...(e.category ? { category: e.category } : {}),
        createdAt: e.createdAt,
      })),
    }
  })


  // bindingsList is READ-ONLY in v2 (one agent → one channel; use channelSet).
  bridge.registerService('bindingsList', (args) => {
    const agentId = str(args?.agentId)
    const all = DATA_ROOT ? listBindings(dataDir()) : []
    return { bindings: agentId ? all.filter((b) => b.agentId === agentId) : all, channels: channelsSummary() }
  })
  bridge.registerService('channelSet', (args) => channelSet(args))
  bridge.registerService('channelClear', (args) => channelClear(args))
  // v7: creation = the page pairs a channel first (the channel writes its own
  // bot record, no agent), then calls agentCreateWithChannel with that botId;
  // agentOnboardStart only marks the agent pending — no channel ever sends.
  bridge.registerService('agentCreateWithChannel', (args) => agentCreateWithChannel(args))
  bridge.registerService('agentOnboardStart', (args) => agentOnboardStart(args))

  bridge.registerService('status', () => status())
  bridge.registerService('globalGet', () => ({ ...(DEPS ? DEPS.readConfig() : {}) }))
  bridge.registerService('globalSet', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    const patch = a.patch && typeof a.patch === 'object' ? a.patch : a
    const clean = {}
    if ('enabled' in patch) clean.enabled = patch.enabled === true
    if (Object.keys(clean).length > 0) await requireDeps().writeConfig(clean)
    await sync()
    return status()
  })
  bridge.registerService('channelCall', (args) => {
    const a = args && typeof args === 'object' ? args : {}
    const runtime = runtimes.get(str(a.channel))
    if (!runtime) throw new Error(`未知渠道：${str(a.channel)}`)
    return runtime.service(str(a.method), a.args)
  })
  bridge.registerService('sync', async () => {
    await sync()
    return status()
  })
  bridge.registerService('setDataRoot', async (args) => {
    const root = args && typeof args.root === 'string' ? args.root.trim() : ''
    if (root) DATA_ROOT = root
    if (DATA_ROOT) {
      await bindRoot(DATA_ROOT)
      await sync()
    }
    return { ok: true }
  })

  if (typeof bridge.onLifecycle === 'function') {
    bridge.onLifecycle(async (event) => {
      // v9 seat guard: the worker bridge replays `app-ready` after load; starting
      // channel runtimes there would poll without a run context and report every
      // inbound message as a dispatch failure to the real user.
      if (isWorkerSeat()) return undefined
      const type = event && typeof event.type === 'string' ? event.type : ''
      if (type === 'app-ready' || type === 'plugin-enabled') {
        if (!DEPS && DATA_ROOT) await bindRoot(DATA_ROOT)
        return sync()
      }
      if (type === 'before-quit' || type === 'plugin-disabled') {
        return stopAll()
      }
      return undefined
    })
  }

  return () => {
    // Same guard: the worker's disposer must not touch channel runtimes.
    if (isWorkerSeat()) return
    void stopAll()
  }
}
