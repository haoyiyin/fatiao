// subagent/backend.js — agent-seat tools, preset hooks, and UI services.
import {
  AgentParamsSchema,
  GetResultParamsSchema,
  SteerParamsSchema,
  SubagentManager,
  formatPresetsForPrompt,
  friendlySubagentError,
  presetsFromConfig,
  resolveMaxConcurrent,
} from './subagentRuntime.js'

const sessions = new Map()
const activeRuns = new Map()

async function ensureManager(sessionId, ctx, toolCtx = {}) {
  if (!activeRuns.has(sessionId)) return null
  const old = sessions.get(sessionId)
  if (old) return old.manager
  const config = await ctx.host.call('getPluginConfig', {})
  let sessionCwd = typeof toolCtx.cwd === 'string' ? toolCtx.cwd : ''
  if (!sessionCwd) {
    const dir = await ctx.host.call('ensureSessionDir', { sessionId })
    sessionCwd = typeof dir?.absolutePath === 'string' ? dir.absolutePath : ''
  }
  const entry = { manager: null, ctx, config, runId: toolCtx.runId ?? null }
  const manager = new SubagentManager({
    parentSessionId: sessionId,
    parentRunId: entry.runId,
    sessionCwd,
    maxConcurrent: resolveMaxConcurrent(config),
    ...(toolCtx.signal ? { signal: toolCtx.signal } : {}),
    emit: (event) => ctx.emitAgentEvent(event),
    spawnChild: (opts) => ctx.createChildSession(opts),
  })
  entry.manager = manager
  sessions.set(sessionId, entry)
  return manager
}

function error(message) { return `Error: ${message}` }
function isRecord(value) { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function requiredString(params, key) {
  return isRecord(params) && typeof params[key] === 'string' && params[key].length > 0
    ? params[key]
    : null
}
function resultView(value) {
  const friendly = friendlySubagentError(value.error)
  return { ...value, ...(friendly !== undefined ? { error: friendly } : {}) }
}

async function agent(args, toolCtx, ctx) {
  const sessionId = toolCtx?.sessionId
  if (!sessionId) return error('no active subagent run context')
  const name = requiredString(args, 'name')
  if (!name) return error('name must be a non-empty string')
  const prompt = requiredString(args, 'prompt')
  if (!prompt) return error('prompt must be a non-empty string')
  const description = requiredString(args, 'description')
  if (!description) return error('description must be a non-empty string')
  try {
    const manager = await ensureManager(sessionId, ctx, toolCtx)
    if (!manager) return error('no active subagent run context')
    const background = args.run_in_background !== false
    const spawned = manager.spawnWithPrompt({ name, prompt, description, runInBackground: background })
    if (!background && spawned.done) {
      const view = resultView(await spawned.done)
      return JSON.stringify({ agent_id: view.id, name: view.name, status: view.status, text: view.text, error: view.error })
    }
    return JSON.stringify({ agent_id: spawned.agent_id, name: spawned.name, status: spawned.status })
  } catch (err) {
    return error(err instanceof Error ? err.message : String(err))
  }
}

async function getResult(args, toolCtx, ctx) {
  const sessionId = toolCtx?.sessionId
  if (!sessionId) return error('no active subagent run context')
  const agentId = requiredString(args, 'agent_id')
  if (!agentId) return error('agent_id must be a non-empty string')
  try {
    const manager = await ensureManager(sessionId, ctx, toolCtx)
    if (!manager) return error('no active subagent run context')
    return JSON.stringify(resultView(await manager.getResult(agentId, !!args.wait)))
  } catch (err) {
    return error(err instanceof Error ? err.message : String(err))
  }
}

async function steer(args, toolCtx, ctx) {
  const sessionId = toolCtx?.sessionId
  if (!sessionId) return error('no active subagent run context')
  const agentId = requiredString(args, 'agent_id')
  if (!agentId) return error('agent_id must be a non-empty string')
  const message = requiredString(args, 'message')
  if (!message) return error('message must be a non-empty string')
  try {
    const manager = await ensureManager(sessionId, ctx, toolCtx)
    if (!manager) return error('no active subagent run context')
    await manager.steer(agentId, message)
    return JSON.stringify({ ok: true, agent_id: agentId })
  } catch (err) {
    return error(err instanceof Error ? err.message : String(err))
  }
}

export function register(ctx) {
  ctx.registerTool('agent', (args, toolCtx) => agent(args, toolCtx, ctx))
  ctx.registerTool('result', (args, toolCtx) => getResult(args, toolCtx, ctx))
  ctx.registerTool('steer', (args, toolCtx) => steer(args, toolCtx, ctx))

  ctx.onBeforeAgentStart(async (event) => {
    activeRuns.set(event.sessionId, event.runId ?? null)
    const prev = sessions.get(event.sessionId)
    const hadAgents = !!prev?.manager.snapshot().length
    if (prev) {
      await prev.manager.cancelAndDrain('superseded')
      sessions.delete(event.sessionId)
    }
    await ensureManager(event.sessionId, ctx, {
      runId: event.runId,
    })
    if (hadAgents) {
      ctx.emitAgentEvent({ sessionId: event.sessionId, runId: event.runId ?? null, kind: 'subagent', ts: Date.now(), agents: [] })
    }
    const presets = presetsFromConfig(sessions.get(event.sessionId)?.config)
    if (!presets.length) return undefined
    return { systemPrompt: event.systemPrompt + formatPresetsForPrompt(presets) }
  })

  ctx.onAgentSettled(async (event) => {
    const entry = sessions.get(event.sessionId)
    if (!entry) return
    try {
      await entry.manager.cancelAndDrain('parent_end')
    } finally {
      if (sessions.get(event.sessionId) === entry) sessions.delete(event.sessionId)
      if (activeRuns.get(event.sessionId) === (event.runId ?? null)) activeRuns.delete(event.sessionId)
    }
  })

  ctx.registerService('getConfig', () => ctx.host.call('getPluginConfig', {}))
  ctx.registerService('setConfig', (args) => {
    const patch = args && typeof args === 'object' ? (args.patch ?? args.config) : undefined
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('setConfig requires a patch object')
    return ctx.host.call('setPluginConfig', { patch })
  })
  ctx.registerService('cancelAndDrain', async (args) => {
    const reason = typeof args?.reason === 'string' ? args.reason : 'cancelled'
    const entries = [...sessions.values()]
    sessions.clear()
    activeRuns.clear()
    await Promise.allSettled(entries.map((entry) => entry.manager.cancelAndDrain(reason)))
  })
  ctx.registerService('clearSession', (args) => {
    const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : null
    if (!sessionId) return
    const entry = sessions.get(sessionId)
    sessions.delete(sessionId)
    activeRuns.delete(sessionId)
    entry?.manager.cancelAll('session_delete')
  })
}
