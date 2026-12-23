// subagent/manager.ts — session-keyed host subagent registry + pi extension
// (issue #117). Works identically in the in-process seat (piSession) and the
// sandboxed worker seat (agentWorker): no plugin-bridge service indirection.

import {
  AgentParamsSchema,
  GetResultParamsSchema,
  SteerParamsSchema,
  SubagentManager,
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_RESULT_TOOL_NAME,
  SUBAGENT_STEER_TOOL_NAME,
  formatPresetsForPrompt,
  friendlySubagentError,
  parsePluginSubagentPresets,
  resolveMaxConcurrent,
  type SubagentConfig,
  type SubagentPreset,
} from './runtime'
import { readSubagentConfig } from './presets'
import { getAgentToolRunContext } from '../agentToolRunContext'
import { getCurrentAgentSessionId } from '../runContext'

export interface HostSubagentSessionEntry {
  manager: SubagentManager
  config: SubagentConfig
  botId: string
  runId: string | null
}

export interface HostSubagentDeps {
  dataRoot?: string
  botId?: string
  config?: SubagentConfig | Record<string, unknown>
  getConfig?: (sessionId: string, botId: string) => SubagentConfig | Record<string, unknown>
  emitEvent?: (event: unknown) => void
  createChildSession?: (opts: unknown) => unknown
  sessionCwd?: string
  cwdForSession?: (sessionId: string) => string
  signal?: AbortSignal
  requireActiveRun?: boolean
}

type ManagerCtx = Record<string, unknown>

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function normalizeConfig(raw: unknown): SubagentConfig {
  const r = isRecord(raw) ? raw : {}
  const rawPresets = r.presets
  const presets: SubagentPreset[] =
    typeof rawPresets === 'string'
      ? parsePluginSubagentPresets(rawPresets)
      : Array.isArray(rawPresets)
        ? parsePluginSubagentPresets(rawPresets)
        : []
  return {
    maxConcurrent: resolveMaxConcurrent(r),
    presets,
  }
}

export class HostSubagentSessionRegistry {
  deps: HostSubagentDeps
  sessions = new Map<string, HostSubagentSessionEntry>()
  activeRuns = new Map<string, string | null>()

  constructor(deps: HostSubagentDeps = {}) {
    this.deps = deps
  }

  private async resolveConfig(
    sessionId: string,
    botId: string,
    ctx?: ManagerCtx,
  ): Promise<SubagentConfig> {
    if (this.deps.config !== undefined) return normalizeConfig(this.deps.config)
    if (this.deps.getConfig) return normalizeConfig(this.deps.getConfig(sessionId, botId))
    if (ctx?.config !== undefined) return normalizeConfig(ctx.config)
    if (this.deps.dataRoot) {
      try {
        return readSubagentConfig(this.deps.dataRoot, botId)
      } catch {
        /* fall through */
      }
    }
    const host = isRecord(ctx?.host) ? (ctx.host as Record<string, unknown>) : null
    if (host && typeof host.call === 'function') {
      try {
        const raw = await (host.call as (n: string, a: unknown) => unknown)('getPluginConfig', {})
        return normalizeConfig(raw)
      } catch {
        /* ignore */
      }
    }
    return { maxConcurrent: 10, presets: [] }
  }

  private async resolveCwd(
    sessionId: string,
    ctx?: ManagerCtx,
    toolCtx?: ManagerCtx,
  ): Promise<string> {
    if (typeof toolCtx?.cwd === 'string' && toolCtx.cwd) return toolCtx.cwd
    if (typeof ctx?.cwd === 'string' && ctx.cwd) return ctx.cwd
    if (this.deps.sessionCwd) return this.deps.sessionCwd
    if (this.deps.cwdForSession) {
      try {
        const cwd = this.deps.cwdForSession(sessionId)
        if (cwd) return cwd
      } catch {
        /* ignore */
      }
    }
    const runCtx = getAgentToolRunContext(sessionId)
    if (runCtx?.cwd) return runCtx.cwd
    const host = isRecord(ctx?.host) ? (ctx.host as Record<string, unknown>) : null
    if (host && typeof host.call === 'function') {
      try {
        const dir = await (host.call as (n: string, a: unknown) => unknown)('ensureSessionDir', {
          sessionId,
        })
        if (isRecord(dir) && typeof dir.absolutePath === 'string') return dir.absolutePath
      } catch {
        /* ignore */
      }
    }
    return process.cwd()
  }

  private resolveBotId(ctx?: ManagerCtx, event?: ManagerCtx): string {
    const explicit = event?.botId ?? ctx?.botId ?? this.deps.botId
    if (typeof explicit === 'string' && explicit) return explicit
    return 'default'
  }

  async ensureManager(
    sessionId: string,
    ctx?: unknown,
    toolCtx?: unknown,
  ): Promise<SubagentManager | null> {
    if (this.deps.requireActiveRun !== false && !this.activeRuns.has(sessionId)) return null
    const existing = this.sessions.get(sessionId)
    if (existing) return existing.manager
    const c = isRecord(ctx) ? (ctx as ManagerCtx) : {}
    const tc = isRecord(toolCtx) ? (toolCtx as ManagerCtx) : {}
    const botId = this.resolveBotId(c)
    const config = await this.resolveConfig(sessionId, botId, c)
    const sessionCwd = await this.resolveCwd(sessionId, c, tc)
    const runCtx = getAgentToolRunContext(sessionId)
    const runId =
      typeof tc.runId === 'string'
        ? tc.runId
        : typeof c.runId === 'string'
          ? c.runId
          : this.activeRuns.get(sessionId) ?? runCtx?.runId ?? null
    const createChild =
      this.deps.createChildSession ??
      (typeof c.createChildSession === 'function' ? c.createChildSession : undefined) ??
      runCtx?.createChildSession
    const emitFn =
      this.deps.emitEvent ??
      (typeof c.emitAgentEvent === 'function' ? c.emitAgentEvent : undefined) ??
      runCtx?.emit
    const signal =
      (toolCtx && isRecord(toolCtx) && (toolCtx as ManagerCtx).signal instanceof AbortSignal
        ? ((toolCtx as ManagerCtx).signal as AbortSignal)
        : undefined) ??
      (c.signal instanceof AbortSignal ? c.signal : undefined) ??
      this.deps.signal ??
      runCtx?.signal

    const manager = new SubagentManager({
      parentSessionId: sessionId,
      parentRunId: runId,
      sessionCwd,
      maxConcurrent: resolveMaxConcurrent({ 'max-concurrent': config.maxConcurrent }),
      ...(signal ? { signal } : {}),
      emit: (event) => {
        if (typeof emitFn === 'function') emitFn(event)
      },
      spawnChild: async (opts: unknown) => {
        if (typeof createChild !== 'function') {
          throw new Error('createChildSession not available in this run context')
        }
        return (await createChild(opts)) as Awaited<ReturnType<NonNullable<HostSubagentDeps['createChildSession']>>> as never
      },
    })
    const entry: HostSubagentSessionEntry = { manager, config, botId, runId }
    this.sessions.set(sessionId, entry)
    return manager
  }

  async beginSession(
    sessionId: string,
    event: { runId?: string | null; botId?: string; cwd?: string; systemPrompt?: string } = {},
    ctx?: unknown,
  ): Promise<{ entry: HostSubagentSessionEntry; hadAgents: boolean; systemPromptAppendix: string }> {
    const runId = event.runId ?? null
    this.activeRuns.set(sessionId, runId)
    const prev = this.sessions.get(sessionId)
    const hadAgents = !!prev?.manager.snapshot().length
    if (prev) {
      await prev.manager.cancelAndDrain('superseded')
      this.sessions.delete(sessionId)
    }
    const c: ManagerCtx = {
      ...(isRecord(ctx) ? (ctx as ManagerCtx) : {}),
      ...(event.botId ? { botId: event.botId } : {}),
      ...(event.cwd ? { cwd: event.cwd } : {}),
      runId,
    }
    const manager = await this.ensureManager(sessionId, c, { runId, cwd: event.cwd })
    const entry = this.sessions.get(sessionId)!
    void manager
    const config = entry?.config ?? { maxConcurrent: 10, presets: [] }
    if (hadAgents) {
      const emitFn =
        this.deps.emitEvent ??
        (typeof c.emitAgentEvent === 'function' ? c.emitAgentEvent : undefined) ??
        getAgentToolRunContext(sessionId)?.emit
      if (typeof emitFn === 'function') {
        emitFn({ sessionId, runId, kind: 'subagent', ts: Date.now(), agents: [] })
      }
    }
    return {
      entry,
      hadAgents,
      systemPromptAppendix: formatPresetsForPrompt(config.presets),
    }
  }

  async agentSettled(event: { sessionId: string; runId?: string | null }): Promise<void> {
    const entry = this.sessions.get(event.sessionId)
    if (!entry) return
    try {
      await entry.manager.cancelAndDrain('parent_end')
    } finally {
      if (this.sessions.get(event.sessionId) === entry) this.sessions.delete(event.sessionId)
      if (this.activeRuns.get(event.sessionId) === (event.runId ?? null)) {
        this.activeRuns.delete(event.sessionId)
      }
    }
  }

  async cancelSession(sessionId: string, reason = 'cancelled'): Promise<void> {
    const entry = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    this.activeRuns.delete(sessionId)
    if (!entry) return
    await entry.manager.cancelAndDrain(reason)
  }

  async cancelAll(reason = 'cancelled'): Promise<void> {
    const entries = [...this.sessions.values()]
    this.sessions.clear()
    this.activeRuns.clear()
    await Promise.allSettled(entries.map((entry) => entry.manager.cancelAndDrain(reason)))
  }

  async clearSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    this.activeRuns.delete(sessionId)
    if (entry) entry.manager.cancelAll('session_delete')
  }

  getManager(sessionId: string): SubagentManager | undefined {
    return this.sessions.get(sessionId)?.manager
  }

  snapshot(sessionId: string): unknown[] {
    return this.sessions.get(sessionId)?.manager.snapshot() ?? []
  }

  protected resolveSessionId(toolCtx?: unknown): string | null {
    if (isRecord(toolCtx) && typeof toolCtx.sessionId === 'string' && toolCtx.sessionId) {
      return toolCtx.sessionId
    }
    return getCurrentAgentSessionId() ?? null
  }

  private requiredString(args: unknown, key: string): string | null {
    if (isRecord(args) && typeof args[key] === 'string' && (args[key] as string).length > 0) {
      return args[key] as string
    }
    return null
  }

  async spawnTool(args: unknown, toolCtx?: unknown, ctx?: unknown): Promise<string> {
    const sessionId = this.resolveSessionId(toolCtx)
    if (!sessionId) return 'Error: no active subagent run context'
    const name = this.requiredString(args, 'name')
    if (!name) return 'Error: name must be a non-empty string'
    const prompt = this.requiredString(args, 'prompt')
    if (!prompt) return 'Error: prompt must be a non-empty string'
    const description = this.requiredString(args, 'description')
    if (!description) return 'Error: description must be a non-empty string'
    try {
      const manager = await this.ensureManager(sessionId, ctx, toolCtx)
      if (!manager) return 'Error: no active subagent run context'
      const background = (args as { run_in_background?: unknown }).run_in_background !== false
      const spawned = manager.spawnWithPrompt({ name, prompt, description, runInBackground: background })
      if (!background && spawned.done) {
        const view = await spawned.done
        const friendly = friendlySubagentError(view.error)
        return JSON.stringify({
          agent_id: view.id,
          name: view.name,
          status: view.status,
          text: view.text,
          ...(friendly !== undefined ? { error: friendly } : {}),
        })
      }
      return JSON.stringify({
        agent_id: spawned.agent_id,
        name: spawned.name,
        status: spawned.status,
      })
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  async resultTool(args: unknown, toolCtx?: unknown, ctx?: unknown): Promise<string> {
    const sessionId = this.resolveSessionId(toolCtx)
    if (!sessionId) return 'Error: no active subagent run context'
    const agentId = this.requiredString(args, 'agent_id')
    if (!agentId) return 'Error: agent_id must be a non-empty string'
    try {
      const manager = await this.ensureManager(sessionId, ctx, toolCtx)
      if (!manager) return 'Error: no active subagent run context'
      const wait = (args as { wait?: unknown }).wait === true
      const value = await manager.getResult(agentId, wait)
      const friendly = friendlySubagentError(value.error)
      return JSON.stringify({ ...value, ...(friendly !== undefined ? { error: friendly } : {}) })
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  async steerTool(args: unknown, toolCtx?: unknown, ctx?: unknown): Promise<string> {
    const sessionId = this.resolveSessionId(toolCtx)
    if (!sessionId) return 'Error: no active subagent run context'
    const agentId = this.requiredString(args, 'agent_id')
    if (!agentId) return 'Error: agent_id must be a non-empty string'
    const message = this.requiredString(args, 'message')
    if (!message) return 'Error: message must be a non-empty string'
    try {
      const manager = await this.ensureManager(sessionId, ctx, toolCtx)
      if (!manager) return 'Error: no active subagent run context'
      await manager.steer(agentId, message)
      return JSON.stringify({ ok: true, agent_id: agentId })
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`
    }
  }
}

export interface HostSubagentExtensionOptions extends HostSubagentDeps {
  registry?: HostSubagentSessionRegistry
  /** Child sessions (depth 1) must not receive the parent-only tool surface. */
  isChild?: boolean
  parentOnly?: boolean
  ctx?: unknown
}

function piToolResult(text: string) {
  return { content: [{ type: 'text' as const, text }], toString: () => text }
}

function wrapTool(
  registry: HostSubagentSessionRegistry,
  kind: 'spawn' | 'result' | 'steer',
  opts: HostSubagentExtensionOptions,
) {
  const meta =
    kind === 'spawn'
      ? {
          name: SUBAGENT_SPAWN_TOOL_NAME,
          label: SUBAGENT_SPAWN_TOOL_NAME,
          description:
            'Spawn a subagent for a focused subtask. Prefer parallel background spawns for independent work. name = personified nickname from the subtask (e.g. research→小研/Scout); description = short 3–5 word label; prompt = full brief. Returns agent_id immediately when run_in_background (default true). If the system prompt lists 用户预设小助理 (preset subagents), prefer dispatching a matching preset over creating a new subagent; create ad-hoc only when no preset fits the subtask.',
          parameters: AgentParamsSchema,
        }
      : kind === 'result'
        ? {
            name: SUBAGENT_RESULT_TOOL_NAME,
            label: SUBAGENT_RESULT_TOOL_NAME,
            description:
              'Get status/output of a subagent. Set wait=true to block until queued or running agents finish.',
            parameters: GetResultParamsSchema,
          }
        : {
            name: SUBAGENT_STEER_TOOL_NAME,
            label: SUBAGENT_STEER_TOOL_NAME,
            description:
              'Inject a mid-run message into a still-running subagent to redirect work.',
            parameters: SteerParamsSchema,
          }

  const run = async (
    arg1: unknown,
    arg2?: unknown,
    arg3?: unknown,
    arg4?: unknown,
    arg5?: unknown,
  ): Promise<unknown> => {
    const piStyle = typeof arg1 === 'string'
    const args = piStyle ? arg2 : arg1
    const candidates = piStyle ? [arg3, arg4, arg5] : [arg2]
    const toolCtx = candidates.find(
      (v) =>
        v &&
        typeof v === 'object' &&
        !(v instanceof AbortSignal) &&
        ('sessionId' in (v as Record<string, unknown>) ||
          'runId' in (v as Record<string, unknown>) ||
          'cwd' in (v as Record<string, unknown>) ||
          'seat' in (v as Record<string, unknown>)),
    )
    const registryCtx = { ...(isRecord(opts.ctx) ? opts.ctx : {}), ...opts }
    const text =
      kind === 'spawn'
        ? await registry.spawnTool(args, toolCtx, registryCtx)
        : kind === 'result'
          ? await registry.resultTool(args, toolCtx, registryCtx)
          : await registry.steerTool(args, toolCtx, registryCtx)
    return piStyle ? piToolResult(text) : text
  }

  return { ...meta, fn: run, execute: run }
}

export function createHostSubagentExtension(opts: HostSubagentExtensionOptions = {}) {
  const registry = opts.registry ?? new HostSubagentSessionRegistry(opts)

  const extension = (pi: { registerTool?: (tool: unknown) => void; on?: (name: string, fn: (...a: any[]) => unknown) => void }): void => {
    if (opts.isChild && opts.parentOnly !== false) return
    if (typeof pi?.registerTool === 'function') {
      pi.registerTool(wrapTool(registry, 'spawn', opts))
      pi.registerTool(wrapTool(registry, 'result', opts))
      pi.registerTool(wrapTool(registry, 'steer', opts))
    }
    if (typeof pi?.on === 'function') {
      pi.on('before_agent_start', async (event: Record<string, unknown>) => {
        const sessionId =
          typeof event?.sessionId === 'string' && event.sessionId
            ? event.sessionId
            : getCurrentAgentSessionId()
        if (!sessionId) return undefined
        const runId =
          typeof event?.runId === 'string' || event?.runId === null
            ? (event.runId as string | null)
            : null
        const botId = typeof event?.botId === 'string' ? event.botId : opts.botId
        const cwd = typeof event?.cwd === 'string' ? event.cwd : undefined
        const began = await registry.beginSession(
          sessionId,
          {
            runId,
            ...(botId ? { botId } : {}),
            ...(cwd ? { cwd } : {}),
            systemPrompt: typeof event?.systemPrompt === 'string' ? event.systemPrompt : '',
          },
          opts.ctx,
        )
        const appendix = began.systemPromptAppendix
        if (!appendix) return undefined
        const base = typeof event?.systemPrompt === 'string' ? event.systemPrompt : ''
        return { systemPrompt: base + appendix }
      })
      pi.on('agent_settled', async (event: Record<string, unknown>) => {
        const sessionId =
          typeof event?.sessionId === 'string' && event.sessionId
            ? event.sessionId
            : getCurrentAgentSessionId()
        if (!sessionId) return
        await registry.agentSettled({
          sessionId,
          runId:
            typeof event?.runId === 'string' || event?.runId === null
              ? (event.runId as string | null)
              : null,
        })
      })
    }
  }

  Object.assign(extension, {
    registry,
    cancelAll: (reason?: string) => registry.cancelAll(reason),
    cancelSession: (sessionId: string, reason?: string) => registry.cancelSession(sessionId, reason),
    clearSession: (sessionId: string) => registry.clearSession(sessionId),
  })
  return extension
}
