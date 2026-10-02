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
import { clearAgentChannel, channelInfo, readBotIds, reconcileAllChannelAccounts, reconcileChannelAccounts, removeBotsAddedAfter, setAgentChannel } from './channelset.js'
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
import { createTitler } from './sessiontitle.js'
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
import {
  MIN_INTERVAL_MS,
  MAX_JOBS_PER_AGENT,
  SCHEDULE_KINDS,
  addAgentJob,
  getAgentJob,
  isDue,
  missedAt,
  listAgentJobs,
  nextRunAtAfter,
  describeSchedule,
  recordAgentJobRun,
  removeAgentJob,
  updateAgentJob,
  normalizeSchedule,
} from './cron.js'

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
/**
 * Channels whose ONE-TIME account self-repair already ran in this module
 * instance. Cleared on every bindRoot, so "once per channel after startup" is
 * once per data-root binding — a re-bind replays it, an already-repaired channel
 * is skipped (a no-op run is cheap, but this keeps the intent explicit).
 */
const reconciled = new Set()
/**
 * The boot title backfill (#4) already ran for this data-root binding. Cleared on
 * every bindRoot (same once-per-binding rule as `reconciled`): a re-bind — or the
 * app-ready replay right after setDataRoot — must not walk every conversation
 * twice, but the first bind after an upgrade must still rename the old rooms.
 */
let titlesBackfilled = false
/**
 * Lazily-built titler for the agent-seat tool path. The main seat uses the ONE
 * titler on the channel deps; the sandbox worker never runs bindRoot and so has
 * no deps, but it does have the same `hostCall` port — so a worker-seat rename
 * builds its own instance from the very same `sessiontitle.js`.
 */
let toolTitler = null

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

/** The pack's titler: the deps one in the main seat, else a lazily built instance. */
function titlerForTitles() {
  if (DEPS && DEPS.titler) return DEPS.titler
  if (!toolTitler) toolTitler = createTitler({ dataDir: dataDir(), packDir: PACK_DIR, hostCall, log })
  return toolTitler
}

/**
 * Best-effort backfill for ONE renamed agent: fire-and-forget and fully wrapped,
 * so an unset DEPS, a missing titler or a rejecting host call can never throw
 * out of the page service or the agent-seat tool. The titler is idempotent, so a
 * second call after the same rename is cheap and a failure is only a skip.
 */
function backfillAgentTitles(agentId) {
  try {
    void Promise.resolve(titlerForTitles().backfillAgent(agentId)).catch(() => {})
  } catch {
    /* a title failure never fails a rename */
  }
}

/**
 * #4 boot backfill (MAIN seat only): re-title every already-known conversation
 * once per binding, so a migrated / pre-feature conversation carries its agent's
 * name from the first boot after the upgrade. Never awaited: the channel
 * runtimes must not block on title writes, and a failure is only a warning. The
 * `titlesBackfilled` guard mirrors `reconciled` (once per bindRoot).
 */
function backfillAllTitles() {
  if (isWorkerSeat() || !DEPS || titlesBackfilled) return
  titlesBackfilled = true
  const titler = DEPS.titler
  if (!titler || typeof titler.backfillAll !== 'function') return
  void Promise.resolve(titler.backfillAll()).catch((e) => {
    warn(`title backfill failed: ${e instanceof Error ? e.message : String(e)}`)
  })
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
  // A fresh binding re-arms the one-time account self-repair for every channel.
  reconciled.clear()
  // ...and the one-shot boot title backfill (a re-bind replays it, the
  // app-ready replay right after this bind is a no-op).
  titlesBackfilled = false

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
  // #4: title every already-known conversation once. Fire-and-forget — a slow
  // title must never delay the channel runtimes coming up.
  backfillAllTitles()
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

/**
 * One-time account self-repair (MAIN seat only): remove the duplicate records and
 * empty dead drafts a pairing bug can leave behind, BEFORE a channel starts
 * answering. Idempotent, traceable (an event per retirement) and fail-soft — a
 * repair error is warned, never blocks startup. Once per channel per binding.
 */
async function reconcileAccounts() {
  if (isWorkerSeat() || !DEPS) return []
  const todo = [...runtimes.keys()].filter((channel) => !reconciled.has(channel))
  if (todo.length === 0) return []
  // Mark first: a re-entrant call while this one is awaiting must not double-run.
  for (const channel of todo) reconciled.add(channel)
  try {
    return await reconcileAllChannelAccounts({
      dataDir: dataDir(),
      channels: todo,
      infoFor,
      runtimeFor: (channel) => runtimes.get(str(channel)) || null,
      warn,
    })
  } catch (e) {
    warn(`account self-repair failed: ${e instanceof Error ? e.message : String(e)}`)
    return []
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
  // One row per account (0..N). Every count below is derived from the ROWS, so
  // a channel with no account yet reads as an honest empty state — never as a
  // channel-level connection claim left over from the single-account shape.
  const bots = (Array.isArray(snapshot?.bots) ? snapshot.bots : []).filter((b) => b && typeof b === 'object')
  const declared = Number(snapshot?.botCount)
  return {
    channel: channelId,
    label: mod?.label ?? { zh: channelId, en: channelId },
    caps: mod?.caps ?? {},
    enabled: snapshot?.enabled === true,
    botCount: bots.length > 0 ? bots.length : Number.isFinite(declared) && declared > 0 ? declared : 0,
    connected: bots.filter((b) => b.connected === true).length,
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
 * single-account channel another agent owns — the error names that owner.
 *
 * A failed create rolls back the fresh agent (its store row, its binding and its
 * own directory) AND any channel bot record the flow itself created: on a
 * multi-account channel `channelSet` may allocate an account record for the new
 * agent, and an abandoned allocation must not survive as a ghost poller. A bot
 * record that existed BEFORE the call is the user's paired account and is never
 * deleted here (cancel/back-out is a separate, explicit teardown).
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
  // Bot records as they stood BEFORE the create: anything the flow adds and then
  // fails on is rolled back; anything here belongs to the user already.
  const beforeIds = new Set(readBotIds(dir, channel))
  // `locale` is the RAW host locale string; `agents.js#normalizeAgent` is the
  // only writer of the normalized 'zh'|'en' value (it picks the channel label
  // the session titles use: 微信 vs WeChat).
  const agent = addAgent(dir, { name, persona: '', reuseFatiaoSkills: true, locale: str(args?.locale) })
  try {
    // Own (empty) skill tree from the first second: the user may already ask the
    // agent to write itself a skill before the channel even comes online.
    mkdirSync(agentSkillsRoot(dir, agent.id), { recursive: true })
    const bound = await channelSet({ agentId: agent.id, channel, brand, botId })
    return { agentId: agent.id, channel: bound.channel, botId: bound.botId, name: agent.name }
  } catch (e) {
    // Rollback = the agent + any bot record THIS call allocated (never a record
    // that predates the flow: a paired-but-unbound account is the user's).
    try {
      await removeBotsAddedAfter({
        dataDir: dir,
        channel,
        before: beforeIds,
        infoFor,
        runtimeFor: (ch) => runtimes.get(ch) || null,
        warn,
      })
    } catch (cleanup) {
      warn(`create rollback bot cleanup failed: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`)
    }
    try {
      removeAgent(dir, agent.id)
    } catch (rollback) {
      warn(`create rollback failed: ${rollback instanceof Error ? rollback.message : String(rollback)}`)
    }
    try {
      // A half-finished bind (a throw AFTER bind()) must not leave a row that
      // points at an agent that no longer exists.
      unbindAgent(dir, agent.id)
    } catch (rollback) {
      warn(`create rollback unbind failed: ${rollback instanceof Error ? rollback.message : String(rollback)}`)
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
  // #2 (chat `agent-update` rename): a new name must follow into every known
  // conversation of that agent. Fire-and-forget and silent — the tool runs in
  // BOTH seats and a title failure must never fail the call.
  if ('name' in patch) backfillAgentTitles(agent.id)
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

// ── per-agent cron (定时任务): store per agent, fire on the room's own session ──
//
// Every agent owns `data/agents/<agentId>/jobs.json` (cron.js). This block adds
// the pack-owned tick + fire path + the two surfaces (the `agent-cron` host-seat
// tool the model calls from a chat, and the PORT A `agentCron` service the page
// calls). A fire runs the turn on the ROOM'S OWN sticky session, so the existing
// channel reply pipeline (extension.js → channel agentSettled hook) delivers the
// result back to that chat automatically — the tick sends nothing itself and no
// new outbound API exists.
//
// SEAT: the tick is main-seat only (isWorkerSeat guard, same as the channel
// runtimes) — a worker-seat interval would run with no channel ports.

const TICK_MS = 30_000
const CRON_ACTIONS = ['list', 'get', 'create', 'update', 'delete', 'enable', 'disable', 'run']
const WEEKDAY_ALIASES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }

let cronTimer = null
let cronStarted = false
/** `agentId|jobId` currently firing — one fire per job at a time. */
const cronFiring = new Set()
/** Injected clock (test seam); the cron path never calls Date.now directly. */
let nowFn = Date.now

const CRON_ERROR_TEXT = {
  E_JOBS_FULL: `这个智能体的定时任务已达上限（${MAX_JOBS_PER_AGENT} 个），先删除一个再新建。`,
  E_JOB_PROMPT: 'prompt 不能为空：写清到点时要做什么。',
  E_JOB_NOT_FOUND: '找不到这个定时任务（它可能刚被删除）。',
}

/** Model-readable text for a cron.js store error (thrown `{code}`) or a real Error. */
function cronErrorText(e) {
  if (e instanceof Error) return e.message
  if (e && typeof e === 'object') {
    const code = str(e.code)
    if (code && CRON_ERROR_TEXT[code]) return CRON_ERROR_TEXT[code]
    if (typeof e.message === 'string' && e.message) return e.message
    if (code) return code
  }
  return String(e)
}

/** One flat parameter, accepting kebab + camel + snake spellings (see automation). */
function pick(args, key) {
  const hit = args[key]
  if (hit !== undefined && hit !== null) return hit
  const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
  const camelHit = args[camel]
  if (camelHit !== undefined && camelHit !== null) return camelHit
  const snake = key.replace(/-/g, '_')
  const snakeHit = args[snake]
  return snakeHit === null ? undefined : snakeHit
}

/** 'YYYY-MM-DD HH:MM' in LOCAL time (the box is Asia/Shanghai; never UTC math). */
function localStamp(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** Parse the flat `days` CSV ("1,3,5" / "mon,wed") into sorted unique 0..6. */
function parseDaysOfWeek(raw) {
  const parts = Array.isArray(raw) ? raw.flat() : String(raw).split(/[,，;、\s]+/)
  const days = []
  for (const part of parts) {
    const token = String(part).trim().toLowerCase()
    if (!token) continue
    let day
    if (/^[0-6]$/.test(token)) day = Number(token)
    else day = WEEKDAY_ALIASES[token.slice(0, 3)]
    if (day === undefined) {
      return {
        error: {
          ok: false,
          message: `days 里无法识别 "${part}"；请用逗号分隔的星期数字 0=周日…6=周六（例如 "1,3,5" 表示周一/周三/周五）。`,
        },
      }
    }
    if (!days.includes(day)) days.push(day)
  }
  days.sort((a, b) => a - b)
  return { days }
}

/**
 * Build the stored schedule from the FLAT args, merging with `base` (the stored
 * schedule on update) so one field can change at a time. Validation is delegated
 * to cron.js `normalizeSchedule` — a rejected shape is a field error here.
 */
function scheduleFromArgs(args, base) {
  const kindRaw = pick(args, 'schedule-kind')
  const kind = typeof kindRaw === 'string' ? kindRaw.trim().toLowerCase() : ''
  const baseKind = base && typeof base.kind === 'string' ? base.kind : ''
  const chosen = kind || baseKind
  if (!chosen) {
    return {
      error: {
        ok: false,
        message:
          '需要 schedule-kind：interval（每隔 N 分钟）/ daily（每天 HH:MM）/ weekly（每周几天的 HH:MM）/ once（一次性 ISO8601 时间）。',
      },
    }
  }
  if (!SCHEDULE_KINDS.includes(chosen)) {
    return { error: { ok: false, message: `schedule-kind 只能是 ${SCHEDULE_KINDS.join(' / ')}，收到 "${chosen}"。` } }
  }

  if (chosen === 'interval') {
    const raw = pick(args, 'every-minutes')
    let minutes
    if (raw === undefined || raw === '') {
      minutes =
        base && base.kind === 'interval'
          ? Math.max(1, Math.round((base.intervalMs || MIN_INTERVAL_MS) / 60000))
          : 60
    } else {
      const n = typeof raw === 'number' ? raw : Number(raw)
      if (!Number.isFinite(n) || n <= 0) {
        return { error: { ok: false, message: `every-minutes 必须是正数（分钟），收到 "${String(raw)}"。` } }
      }
      minutes = Math.floor(n)
    }
    if (minutes < 1) minutes = 1
    const schedule = normalizeSchedule({ kind: 'interval', intervalMs: Math.max(minutes * 60000, MIN_INTERVAL_MS) })
    if (!schedule) return { error: { ok: false, message: `every-minutes 不合法（最少 1 分钟），收到 "${String(raw)}"。` } }
    return { schedule }
  }

  if (chosen === 'daily') {
    const raw = pick(args, 'at')
    const at = raw === undefined ? (base && base.kind === 'daily' ? base.dailyAt : '09:00') : String(raw).trim()
    const schedule = normalizeSchedule({ kind: 'daily', dailyAt: at })
    if (!schedule) {
      return { error: { ok: false, message: `at 必须写成 24 小时制 HH:MM（例如 09:30），收到 "${String(raw)}"。` } }
    }
    return { schedule }
  }

  if (chosen === 'weekly') {
    const rawDays = pick(args, 'days')
    let days
    if (rawDays === undefined) {
      days = base && base.kind === 'weekly' && Array.isArray(base.days) ? base.days.slice() : []
    } else {
      const parsed = parseDaysOfWeek(rawDays)
      if (parsed.error) return { error: parsed.error }
      days = parsed.days
    }
    if (days.length === 0) {
      return {
        error: {
          ok: false,
          message: 'weekly 需要 days：逗号分隔的星期数字 0=周日…6=周六（例如 "1,3,5" 表示周一/周三/周五）。',
        },
      }
    }
    const rawAt = pick(args, 'at')
    const at = rawAt === undefined ? (base && base.kind === 'weekly' ? base.at : '09:00') : String(rawAt).trim()
    const schedule = normalizeSchedule({ kind: 'weekly', days, at })
    if (!schedule) {
      return { error: { ok: false, message: `at 必须写成 24 小时制 HH:MM（例如 09:30），收到 "${String(rawAt)}"。` } }
    }
    return { schedule }
  }

  // once — `once-at` (or a parseable `at`) is the datetime itself.
  const rawOnce = pick(args, 'once-at') !== undefined ? pick(args, 'once-at') : pick(args, 'at')
  const onceAt = rawOnce === undefined ? (base && base.kind === 'once' ? base.at : '') : String(rawOnce).trim()
  if (!onceAt) {
    return {
      error: {
        ok: false,
        message: 'once 需要 once-at：ISO8601 时间，例如 2026-10-01T09:00（本地时间）或 2026-10-01T09:00:00+08:00。',
      },
    }
  }
  const schedule = normalizeSchedule({ kind: 'once', at: onceAt })
  if (!schedule) {
    return { error: { ok: false, message: `once-at 解析不出时间（需要 ISO8601，例如 2026-10-01T09:00），收到 "${onceAt}"。` } }
  }
  return { schedule }
}

/** name → {present, name} | {error} (clamped by the store; '' clears it). */
function cronNameFromArgs(args) {
  const raw = pick(args, 'name')
  if (raw === undefined) return { present: false }
  const name = String(raw).trim()
  return { present: true, name: name || undefined }
}

/** enabled → {enabled} | {error}; `fallback` when absent. */
function cronEnabledFromArgs(args, fallback) {
  const raw = pick(args, 'enabled')
  if (raw === undefined || raw === '') return { enabled: fallback }
  if (typeof raw === 'boolean') return { enabled: raw }
  if (raw === 'true') return { enabled: true }
  if (raw === 'false') return { enabled: false }
  return { error: { ok: false, message: `enabled 必须是 true / false，收到 "${String(raw)}"。` } }
}

/** Last `runs` entry, or null. */
function lastRunOf(job) {
  const runs = Array.isArray(job.runs) ? job.runs : []
  return runs.length > 0 ? runs[runs.length - 1] : null
}

/** Compact row for the tool's list/create/update replies (model-facing, zh). */
function cronToolRow(job) {
  const last = lastRunOf(job)
  return {
    id: job.id,
    name: str(job.name),
    prompt: str(job.prompt),
    schedule: describeSchedule(job.schedule, 'zh'),
    nextRunAt: localStamp(nextRunAtAfter(job, nowFn())),
    enabled: job.enabled === true,
    lastRunAt: localStamp(Number(job.lastRunAt) || 0),
    lastStatus: last ? last.status : '',
    runs: (Array.isArray(job.runs) ? job.runs : []).slice(-3).map((r) => ({
      at: localStamp(Number(r.at) || 0),
      status: r.status,
      ...(typeof r.message === 'string' && r.message ? { message: r.message } : {}),
      ...(typeof r.sessionId === 'string' && r.sessionId ? { sessionId: r.sessionId } : {}),
    })),
  }
}

/** Full row for the tool's `get` (raw schedule included so nothing is guessed). */
function cronToolDetail(job) {
  const last = lastRunOf(job)
  return {
    id: job.id,
    name: str(job.name),
    prompt: str(job.prompt),
    schedule: describeSchedule(job.schedule, 'zh'),
    scheduleRaw: job.schedule,
    enabled: job.enabled === true,
    createdAt: Number(job.createdAt) || 0,
    lastRunAt: Number(job.lastRunAt) || 0,
    nextRunAt: nextRunAtAfter(job, nowFn()),
    lastStatus: last ? last.status : '',
  }
}

/** Self-correcting hint: which job-ids this agent may actually use right now. */
function cronIdsHint(dir, agentId) {
  let ids = []
  try {
    ids = listAgentJobs(dir, agentId).map((j) => j.id)
  } catch {
    return '（暂时读不到任务列表，请稍后再试）'
  }
  return ids.length > 0 ? `当前可用的 job-id：${ids.join(', ')}` : '当前还没有任何定时任务，先用 action:"create" 新建。'
}

/** Resolve the required job-id argument to a job of THIS agent's own store. */
function cronJobOf(dir, agentId, args) {
  const raw = pick(args, 'job-id')
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (!id) {
    return { error: { ok: false, message: `这个 action 需要 job-id；请先用 action:"list" 取 id。${cronIdsHint(dir, agentId)}` } }
  }
  const job = getAgentJob(dir, agentId, id)
  if (!job) return { error: { ok: false, message: `找不到 job-id "${id}"；${cronIdsHint(dir, agentId)}` } }
  return { job }
}

/** Target copied from the CALLING session record — never from model args. */
function cronTargetFromSession(session) {
  return {
    channel: str(session.channel),
    botId: str(session.botId),
    peerKey: str(session.peerKey),
    chatId: str(session.chatId),
    messageThreadId: Number(session.messageThreadId) || 0,
    chatType: str(session.chatType),
  }
}

function cronCreate(dir, agentId, session, args) {
  const promptRaw = pick(args, 'prompt')
  const prompt = typeof promptRaw === 'string' ? promptRaw.trim() : ''
  if (!prompt) {
    return { ok: false, message: 'create 需要 prompt（非空的任务描述，≤4000 字符）：写清到点时要做什么、产出什么，定时任务无人值守运行。' }
  }
  const sched = scheduleFromArgs(args, null)
  if (sched.error) return sched.error
  const nameRes = cronNameFromArgs(args)
  if (nameRes.error) return nameRes.error
  let job
  try {
    job = addAgentJob(dir, agentId, {
      name: nameRes.name,
      prompt,
      schedule: sched.schedule,
      target: cronTargetFromSession(session),
      enabled: true,
    })
  } catch (e) {
    return { ok: false, message: cronErrorText(e) }
  }
  return {
    ok: true,
    id: job.id,
    job: cronToolRow(job),
    message: `已创建定时任务 ${job.id}（${describeSchedule(job.schedule, 'zh')}）。到点后会在原对话里执行，结果自动发回这个聊天。`,
  }
}

function cronUpdate(dir, agentId, job, args) {
  const patch = {}
  const promptRaw = pick(args, 'prompt')
  if (promptRaw !== undefined) {
    const prompt = typeof promptRaw === 'string' ? promptRaw.trim() : ''
    if (!prompt) return { ok: false, message: 'prompt 不能为空（不改动 prompt 就省略这个字段）。' }
    patch.prompt = prompt
  }
  const nameRes = cronNameFromArgs(args)
  if (nameRes.error) return nameRes.error
  if (nameRes.present) patch.name = nameRes.name
  const enabledRaw = pick(args, 'enabled')
  if (enabledRaw !== undefined) {
    const en = cronEnabledFromArgs(args, job.enabled)
    if (en.error) return en.error
    patch.enabled = en.enabled
  }
  const scheduleInput = ['schedule-kind', 'every-minutes', 'at', 'days', 'once-at'].some((k) => pick(args, k) !== undefined)
  if (scheduleInput) {
    const sched = scheduleFromArgs(args, job.schedule)
    if (sched.error) return sched.error
    patch.schedule = sched.schedule
  }
  if (Object.keys(patch).length === 0) {
    return {
      ok: false,
      message: 'update 没有要修改的字段：至少给出 prompt / name / schedule-kind（含 every-minutes、at、days、once-at）/ enabled 之一。',
    }
  }
  let saved
  try {
    saved = updateAgentJob(dir, agentId, job.id, patch)
  } catch (e) {
    return { ok: false, message: cronErrorText(e) }
  }
  return {
    ok: true,
    id: saved.id,
    job: cronToolRow(saved),
    message: `已更新定时任务 ${saved.id}（${describeSchedule(saved.schedule, 'zh')}，${saved.enabled ? '已启用' : '已停用'}）。`,
  }
}

/**
 * The `agent-cron` tool handler (tools.json kind:'native', NO seat ⇒ the main
 * pack instance in every mode). The agent is resolved from the CALLING SESSION
 * (ctx.sessionId → data/sessions.json) exactly like agent-memory — a channel
 * conversation can only ever manage its own agent's jobs, and a model-supplied
 * id in args is ignored. Run: the goal text tells the model this is a scheduled
 * fire whose reply already has a home; the turn runs on the room's sticky
 * session, so extension.js routes the reply back to the chat with no extra send.
 */
async function agentCronTool(args, ctx) {
  const dir = dataDir()
  const sid = typeof ctx?.sessionId === 'string' ? ctx.sessionId : ''
  const session = sid ? readSessionContext(dir, sid) : null
  if (!session) throw new Error('当前会话不是渠道会话，无法确定这是哪个智能体的定时任务')
  const agent = getAgent(dir, session.agentId)
  if (!agent) throw new Error(`这个会话对应的智能体已经不存在了（${session.agentId}），定时任务暂时不可用`)
  const incoming = args && typeof args === 'object' ? args : {}
  try {
    const action = str(pick(incoming, 'action')).trim().toLowerCase()
    if (!action) return { ok: false, message: `action 必填，可选：${CRON_ACTIONS.join(' / ')}。` }
    if (!CRON_ACTIONS.includes(action)) {
      return { ok: false, message: `无法识别的 action "${action}"；可选：${CRON_ACTIONS.join(', ')}。` }
    }
    if (action === 'list') {
      const jobs = listAgentJobs(dir, agent.id)
      return { ok: true, count: jobs.length, max: MAX_JOBS_PER_AGENT, jobs: jobs.map(cronToolRow) }
    }
    if (action === 'create') return cronCreate(dir, agent.id, session, incoming)
    const owned = cronJobOf(dir, agent.id, incoming)
    if (owned.error) return owned.error
    const job = owned.job
    if (action === 'get') return { ok: true, id: job.id, job: cronToolDetail(job), recentRuns: cronToolRow(job).runs }
    if (action === 'update') return cronUpdate(dir, agent.id, job, incoming)
    if (action === 'delete') {
      try {
        removeAgentJob(dir, agent.id, job.id)
      } catch (e) {
        return { ok: false, message: cronErrorText(e) }
      }
      return { ok: true, id: job.id, deleted: true, message: `已删除定时任务 ${job.id}。` }
    }
    if (action === 'enable' || action === 'disable') {
      const enable = action === 'enable'
      let saved
      try {
        saved = updateAgentJob(dir, agent.id, job.id, { enabled: enable })
      } catch (e) {
        return { ok: false, message: cronErrorText(e) }
      }
      return { ok: true, id: saved.id, enabled: saved.enabled === true, message: `${enable ? '已启用' : '已停用'}定时任务 ${saved.id}。` }
    }
    // run — immediate fire, fire-and-forget (a turn can take minutes; the tool
    // must NOT hold the model turn while the agent works).
    void fireScheduledRun(agent, job)
    return {
      ok: true,
      id: job.id,
      started: true,
      message: `定时任务 ${job.id} 已在原对话里立刻开始执行，结果会自动发回这个聊天（可能要几分钟，本工具不等待）。`,
    }
  } catch (e) {
    return { ok: false, message: `定时任务操作失败：${cronErrorText(e)}` }
  }
}

/**
 * PORT A (page): one agent's jobs, toggled / removed / run from the agent edit
 * page. Trusted renderer only, same shape as `agentMemory`. `target` (which
 * embeds peerKey/chatId) stays server-side — the reply address is never exposed.
 */
function agentCronService(args) {
  const a = args && typeof args === 'object' ? args : {}
  const agentId = str(a.agentId)
  if (!DATA_ROOT) throw new Error('agent-bot: dataRoot not initialized')
  const dir = dataDir()
  const agent = getAgent(dir, agentId)
  if (!agent) throw new Error(`智能体不存在：${agentId}`)
  const op = str(a.op).trim() || 'list'
  const jobId = str(a.jobId)
  if (op === 'toggle') {
    const job = jobId ? getAgentJob(dir, agentId, jobId) : null
    if (!job) throw new Error(`找不到定时任务：${jobId}`)
    updateAgentJob(dir, agentId, job.id, { enabled: !job.enabled })
  } else if (op === 'remove') {
    const job = jobId ? getAgentJob(dir, agentId, jobId) : null
    if (!job) throw new Error(`找不到定时任务：${jobId}`)
    removeAgentJob(dir, agentId, job.id)
  } else if (op === 'run') {
    const job = jobId ? getAgentJob(dir, agentId, jobId) : null
    if (!job) throw new Error(`找不到定时任务：${jobId}`)
    void fireScheduledRun(agent, job)
  } else if (op !== 'list') {
    throw new Error(`未知操作：${op}`)
  }
  const jobs = listAgentJobs(dir, agentId)
  const now = nowFn()
  return {
    agentId,
    count: jobs.length,
    max: MAX_JOBS_PER_AGENT,
    jobs: jobs.map((job) => {
      const last = lastRunOf(job)
      return {
        id: job.id,
        name: str(job.name),
        prompt: str(job.prompt),
        schedule: job.schedule,
        scheduleText: describeSchedule(job.schedule, 'zh'),
        scheduleTextEn: describeSchedule(job.schedule, 'en'),
        enabled: job.enabled === true,
        nextRunAt: nextRunAtAfter(job, now),
        lastRunAt: Number(job.lastRunAt) || 0,
        lastStatus: last ? last.status : '',
        lastMessage: last && typeof last.message === 'string' ? last.message : '',
        channel: str(job.target?.channel),
      }
    }),
  }
}

/** The turn goal text: a deterministic bilingual marker + the job's prompt. */
function scheduledGoal(job, agent) {
  void agent
  const prompt = str(job.prompt)
  return (
    `定时任务触发：${prompt}\n` +
    '（这是你在之前的对话里和对方约定好的定时任务，现在到点了。直接执行并给出最终结果——你的回复会自动发回原来的聊天，不要反问、不要先确认。）\n' +
    `Scheduled task fired: ${prompt}\n` +
    '(This is the scheduled task you agreed on with this chat earlier — its time is up. Do the work and produce the final result directly; your reply is delivered back to that chat automatically. Do not ask questions.)'
  )
}

/** Starts the pack-owned 30s tick (idempotent; main seat only). */
function startCron() {
  if (isWorkerSeat()) return
  if (cronStarted) return
  cronStarted = true
  cronTimer = setInterval(() => {
    void tickCron()
  }, TICK_MS)
  if (cronTimer && typeof cronTimer.unref === 'function') cronTimer.unref()
}

/** Stops the tick (before-quit / plugin-disabled / disposer). */
function stopCron() {
  cronStarted = false
  if (cronTimer) {
    clearInterval(cronTimer)
    cronTimer = null
  }
}

/**
 * One scan: fire every due job (never awaited — one fire per job per tick), and
 * record ONE `skipped` run for an occurrence that fell outside its grace window
 * (a machine asleep for a day must not fire a storm, but the miss is visible).
 * Every error is caught and logged; nothing is thrown into the timer.
 */
async function tickCron() {
  try {
    if (!DEPS || isWorkerSeat() || !packEnabled()) return
    const dir = dataDir()
    const now = nowFn()
    for (const agent of listAgents(dir)) {
      let jobs = []
      try {
        jobs = listAgentJobs(dir, agent.id)
      } catch (e) {
        warn(`cron: cannot read jobs of ${agent.id}: ${e instanceof Error ? e.message : String(e)}`)
        continue
      }
      for (const job of jobs) {
        if (job.enabled !== true) continue
        if (isDue(job, now)) {
          void fireScheduledRun(agent, job)
          continue
        }
        // A closed laptop must not fire a storm, but the miss stays visible:
        // ONE `skipped` row pinned to the occurrence (cron.js owns the gate, so
        // it can never drift from `isDue`).
        const stale = missedAt(job, now)
        if (stale === null) continue
        try {
          recordAgentJobRun(dir, agent.id, job.id, { at: stale, status: 'skipped', message: '错过了触发时间，已跳过' })
        } catch (e) {
          warn(`cron: cannot record the missed run of ${agent.id}/${job.id}: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }
  } catch (e) {
    warn(`cron: tick failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/**
 * Fire one job: verify the agent is still bound to the job's chat (fail-closed),
 * run the turn on the ROOM'S OWN sticky session (so the channel reply pipeline
 * delivers it back automatically), and finalize the run entry. `once` jobs are
 * disabled after firing. Accepts the agent record or an agentId, and the job
 * record or a jobId (the test seam `__cron.fire` uses this).
 */
async function fireScheduledRun(agentOrId, jobOrId) {
  const dir = dataDir()
  const agentId = typeof agentOrId === 'string' ? agentOrId : str(agentOrId?.id)
  const wantedJobId = typeof jobOrId === 'string' ? jobOrId : str(jobOrId?.id)
  if (!agentId || !wantedJobId) return
  const key = `${agentId}|${wantedJobId}`
  if (cronFiring.has(key)) return
  cronFiring.add(key)
  try {
    if (!DEPS) return
    const agent = getAgent(dir, agentId) || (agentOrId && typeof agentOrId === 'object' ? agentOrId : null)
    if (!agent) {
      warn(`cron: agent ${agentId} is gone — job ${wantedJobId} dropped`)
      return
    }
    const job = (jobOrId && typeof jobOrId === 'object' ? jobOrId : null) || getAgentJob(dir, agentId, wantedJobId)
    if (!job || !job.schedule) return

    // Fail-closed binding check: the chat this job was agreed in must still
    // belong to this agent, on the SAME channel (and bot, when the job names one).
    const binding = bindingForAgent(dir, agentId)
    const targetChannel = str(job.target?.channel)
    const targetBotId = str(job.target?.botId)
    const bound =
      !!binding && binding.channel === targetChannel && (targetBotId ? binding.botId === targetBotId : true)
    if (!bound) {
      try {
        recordAgentJobRun(dir, agentId, job.id, { at: nowFn(), status: 'skipped', message: '渠道已解绑，未执行' })
      } catch (e) {
        warn(`cron: cannot record the unbound skip of ${agentId}/${job.id}: ${e instanceof Error ? e.message : String(e)}`)
      }
      return
    }

    const channel = str(binding.channel)
    const botId = str(binding.botId)
    // The channel itself must also be loaded and switched ON: a run whose reply
    // has nowhere to go is a wasted turn (every adapter drops a send while its
    // channel is off), so fail closed and say so in the run history.
    let channelOn = false
    const runtime = runtimes.get(channel)
    if (runtime) {
      try {
        channelOn = runtime.status()?.enabled === true
      } catch {
        channelOn = false
      }
    }
    if (!channelOn) {
      try {
        recordAgentJobRun(dir, agentId, job.id, { at: nowFn(), status: 'skipped', message: '渠道已关闭，未执行' })
      } catch (e) {
        warn(`cron: cannot record the channel-off skip of ${agentId}/${job.id}: ${e instanceof Error ? e.message : String(e)}`)
      }
      return
    }
    const peerKey = str(job.target?.peerKey)
    const chatId = str(job.target?.chatId)
    const messageThreadId = Number(job.target?.messageThreadId) || 0
    const chatType = str(job.target?.chatType)
    const roomKey = DEPS.roomKeyFor(agentId, channel, botId, peerKey)
    const sessionId = DEPS.sessionIdFor(roomKey, channel)
    const ensured = await DEPS.ensureSession(sessionId)
    const runSessionId = typeof ensured?.sessionId === 'string' && ensured.sessionId ? ensured.sessionId : sessionId
    if (runSessionId !== sessionId) {
      // Tombstoned id → the host allocated a fresh session; stick to it.
      warn(`cron: session id rebound: ${sessionId} -> ${runSessionId} (sticking with the new one)`)
      DEPS.rememberSessionId(roomKey, runSessionId, channel)
    }

    const at = nowFn()
    recordAgentJobRun(dir, agentId, job.id, { at, status: 'running', sessionId: runSessionId })
    const res = await DEPS.runAgent({
      sessionId: runSessionId,
      goal: scheduledGoal(job),
      agent,
      room: { roomKey, agentId, channel, botId, peerKey, chatId, messageThreadId, chatType },
    })
    recordAgentJobRun(dir, agentId, job.id, {
      at,
      status: res && res.ok === false ? 'fail' : 'ok',
      message: res && res.message,
      sessionId: runSessionId,
    })
    if (job.schedule.kind === 'once') {
      try {
        updateAgentJob(dir, agentId, job.id, { enabled: false })
      } catch (e) {
        warn(`cron: cannot disable the once job ${agentId}/${job.id}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  } catch (e) {
    warn(`cron: fire failed for ${agentId}/${wantedJobId}: ${e instanceof Error ? e.message : String(e)}`)
  } finally {
    cronFiring.delete(key)
  }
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
  // Host-seat tool (tools.json kind:'native', NO seat ⇒ the main pack instance
  // in every mode): the per-agent scheduled tasks (定时任务). It resolves its
  // agent from the CALLING SESSION (never from args), so a channel chat manages
  // exactly its own agent's jobs.
  bridge.registerTool('agent-cron', agentCronTool)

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
    const patch = a.patch && typeof a.patch === 'object' ? a.patch : {}
    const agent = updateAgent(dataDir(), a.agentId, patch)
    // #2 (page rename): backfill only when the patch actually carries a name
    // (the titler is idempotent, but an unrelated edit must not walk every
    // conversation). Fire-and-forget + wrapped: never throws into the page.
    if ('name' in patch) backfillAgentTitles(agent.id)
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


  // PORT A (page): one agent's scheduled tasks (定时任务), read + toggle + run +
  // 删除, same trusted-renderer style as agentMemory. The reply target (which
  // embeds peerKey/chatId) is never exposed — only the channel name is.
  bridge.registerService('agentCron', (args) => agentCronService(args))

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
      // Repair invalid account state before anything starts answering (the host
      // calls this right after register, so it beats the app-ready replay).
      await reconcileAccounts()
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
        const snapshot = await sync()
        // One-time account self-repair, after the runtimes are up (their teardown
        // stops a retired account's poller) and before the cron tick fires.
        await reconcileAccounts()
        // #4: the boot backfill also rides the app-ready/plugin-enabled branch
        // (setDataRoot usually already ran it; the once-flag makes this a no-op).
        // Never awaited: the channel runtimes must not block on a title write.
        backfillAllTitles()
        // Start the per-agent cron tick AFTER the runtimes are up (its fires need
        // the room deps the bind/ sync produced). startCron is idempotent, so a
        // host that emits both events still runs exactly one tick.
        startCron()
        return snapshot
      }
      if (type === 'before-quit' || type === 'plugin-disabled') {
        stopCron()
        return stopAll()
      }
      return undefined
    })
  }

  return () => {
    // Same guard: the worker's disposer must not touch channel runtimes.
    if (isWorkerSeat()) return
    stopCron()
    void stopAll()
  }
}

/**
 * TEST SEAM (mirrors `knowledge/backend.js`'s `__askScope`): lets a selfcheck
 * drive the per-agent cron deterministically. `setNow` injects the wall clock the
 * whole cron path reads (tick / fire / list stamps), so a due occurrence can be
 * forced without waiting; `tick`/`fire`/`start`/`stop` expose the very functions
 * the timer uses. The tick never fires twice for one due occurrence when driven
 * repeatedly at the same injected clock (firing pins `lastRunAt` to the occasion).
 */
export const __cron = {
  tick: tickCron,
  start: startCron,
  stop: stopCron,
  fire: fireScheduledRun,
  setNow: (fn) => {
    nowFn = fn
  },
  resetNow: () => {
    nowFn = Date.now
  },
}

/**
 * TEST SEAM for the one-time account self-repair. `run` is the very function the
 * app-ready / setDataRoot paths call (once per channel per binding); `reset`
 * removes a channel from that once-set so a selfcheck can drive a second run and
 * prove idempotency (mirrors `__cron.resetNow`). `reconcile` calls one channel
 * directly, bypassing the once-set, when a fixture must be repaired in place.
 */
export const __repair = {
  run: reconcileAccounts,
  reset: (channel) => {
    if (channel === undefined) reconciled.clear()
    else reconciled.delete(str(channel))
  },
  reconcile: reconcileChannelAccounts,
}

/**
 * TEST SEAM for the session-title wiring (mirrors `__cron` / `__repair`).
 * `backfillAll` / `backfillAgent` expose the same titler the boot and rename
 * paths drive (through the deps instance in the main seat, a lazily built one in
 * the worker); `reset` clears the once-per-binding guard so a selfcheck can drive
 * the boot backfill a second time and prove the guard's intent.
 */
export const __titles = {
  backfillAll: () => titlerForTitles().backfillAll(),
  backfillAgent: (id) => titlerForTitles().backfillAgent(id),
  reset: () => {
    titlesBackfilled = false
  },
}
