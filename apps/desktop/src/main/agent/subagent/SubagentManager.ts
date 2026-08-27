import { randomUUID } from 'crypto'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { AgentEvent } from '../types'
import { SUBAGENT_STATE_FILE } from './subagentPaths'
import { runChildSession } from './childSession'
import {
  MAX_CONCURRENT,
  EMIT_THROTTLE_MS,
  appendCapped,
  type SubagentAgentView,
  type SubagentRecord,
  type SubagentStatus,
  type SubagentRunDeps,
} from './types'

export { SUBAGENT_STATE_FILE }

type ManagerOpts = {
  parentSessionId: string
  parentRunId: string
  emit: (e: AgentEvent) => void
  signal: AbortSignal
  deps: SubagentRunDeps
  /** Plugin-resolved per-session cap; defaults to MAX_CONCURRENT. Test seam. */
  maxConcurrent?: number
  /** Test seam — defaults to runChildSession */
  runChild?: typeof runChildSession
}

type InternalRecord = SubagentRecord & { prompt: string }

export class SubagentManager {
  private agents = new Map<string, InternalRecord>()
  private queue: string[] = []
  private running = 0
  private lastEmit = 0
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private readonly opts: ManagerOpts

  constructor(opts: ManagerOpts) {
    this.opts = opts

    if (opts.signal.aborted) {
      this.closed = true
    } else {
      opts.signal.addEventListener('abort', () => this.cancelAll('parent_abort'), { once: true })
    }
  }

  snapshot(): SubagentAgentView[] {
    return [...this.agents.values()].map((a) => this.toView(a))
  }

  private toView(a: InternalRecord): SubagentAgentView {
    // Keep raw error codes; UI/tool layer maps via friendlySubagentError + locale
    return {
      id: a.id,
      name: a.name,
      description: a.description,
      status: a.status,
      text: a.text,
      activity: a.activeTool ? '⏳ ' + a.activeTool : (a.text ? a.text.slice(-80) : undefined),
      ...(a.activeTool ? { activeTool: a.activeTool } : {}),
      ...(a.error ? { error: a.error } : {}),
      ...(a.startedAt ? { startedAt: a.startedAt } : {}),
      ...(a.endedAt ? { endedAt: a.endedAt } : {}),
    }
  }

  private emitSnapshot(force = false): void {
    const now = Date.now()
    if (!force && now - this.lastEmit < EMIT_THROTTLE_MS) {
      if (!this.emitTimer) {
        this.emitTimer = setTimeout(() => {
          this.emitTimer = null
          this.emitSnapshot(true)
        }, EMIT_THROTTLE_MS)
      }
      return
    }
    if (this.emitTimer) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    this.lastEmit = now
    this.opts.emit({
      sessionId: this.opts.parentSessionId,
      runId: this.opts.parentRunId,
      kind: 'subagent',
      ts: now,
      agents: this.snapshot(),
    })
    this.persistState(now)
  }

  private persistState(ts: number): void {
    const { sessionCwd } = this.opts.deps
    if (!sessionCwd) return
    try {
      mkdirSync(sessionCwd, { recursive: true })
      writeFileSync(
        join(sessionCwd, SUBAGENT_STATE_FILE),
        JSON.stringify({
          agents: this.snapshot(),
          ts,
          runId: this.opts.parentRunId,
        }),
      )
    } catch {
      // best-effort persistence — never crash a run over a snapshot write
    }
  }

  spawnWithPrompt(params: {
    name: string
    prompt: string
    description: string
    runInBackground?: boolean
  }): {
    agent_id: string
    name: string
    status: SubagentStatus
    done?: Promise<SubagentAgentView>
  } {
    if (this.closed || this.opts.signal.aborted) {
      throw new Error('parent run ended; cannot spawn subagent')
    }
    const id = `sub_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const controller = new AbortController()

    const rec: InternalRecord = {
      id,
      name: params.name.trim() || 'Agent',
      description: params.description.trim() || 'task',
      status: 'queued',
      text: '',
      waiters: [],
      controller,
      prompt: params.prompt,
    }

    this.agents.set(id, rec)
    this.queue.push(id)
    this.emitSnapshot(true)
    this.pump()

    const bg = params.runInBackground !== false
    if (!bg) {
      return {
        agent_id: id,
        name: rec.name,
        status: rec.status,
        done: this.waitUntilDone(id),
      }
    }
    return { agent_id: id, name: rec.name, status: rec.status }
  }

  async waitUntilDone(agentId: string): Promise<SubagentAgentView> {
    const rec = this.agents.get(agentId)
    if (!rec) throw new Error(`unknown agent_id: ${agentId}`)
    if (rec.status === 'completed' || rec.status === 'failed' || rec.status === 'cancelled') {
      return this.toView(rec)
    }
    return new Promise<SubagentAgentView>((resolve) => {
      rec.waiters.push(resolve)
    })
  }

  async getResult(agentId: string, wait = false): Promise<SubagentAgentView> {
    const rec = this.agents.get(agentId)
    if (!rec) throw new Error(`unknown agent_id: ${agentId}`)
    if (wait) return this.waitUntilDone(agentId)
    return this.toView(rec)
  }

  async steer(agentId: string, message: string): Promise<void> {
    const rec = this.agents.get(agentId)
    if (!rec) throw new Error(`unknown agent_id: ${agentId}`)
    if (rec.status !== 'running' || !rec.session) {
      throw new Error(`agent ${agentId} is not running (status=${rec.status})`)
    }
    if (typeof rec.session.steer !== 'function') {
      throw new Error('steer not supported by this session runtime')
    }
    await rec.session.steer(message)
  }

  cancelAll(reason = 'cancelled'): void {
    this.closed = true
    for (const id of this.queue) {
      const rec = this.agents.get(id)
      if (!rec || rec.status !== 'queued') continue
      rec.status = 'cancelled'
      rec.error = reason
      rec.endedAt = Date.now()
      rec.activeTool = undefined
      this.finishWaiters(rec)
    }
    this.queue = []
    for (const rec of this.agents.values()) {
      if (rec.status !== 'running') continue
      rec.controller.abort()
      const sess = rec.session
      // Mark cancelled immediately so UI stops spinning even if session.abort hangs.
      rec.status = 'cancelled'
      rec.error = reason
      rec.endedAt = Date.now()
      rec.activeTool = undefined
      this.finishWaiters(rec)
      if (sess) {
        void sess.abort().catch(() => {})
        try {
          sess.dispose()
        } catch {
          /* ignore */
        }
        rec.session = undefined
      }
    }
    // Defensive forced settle: any agent still queued/running (e.g. a hung model-runtime
    // whose runOne never settles on await handle.done) must still release its parent's
    // waiters so the parent agent can continue. finishWaiters is idempotent (splices
    // waiters), so re-settling records handled above is safe.
    for (const rec of this.agents.values()) {
      if (rec.status === 'queued' || rec.status === 'running') {
        rec.status = 'cancelled'
        rec.error = reason
        rec.endedAt = Date.now()
        rec.activeTool = undefined
        this.finishWaiters(rec)
      }
    }
    this.emitSnapshot(true)
  }

  /** True if any agent is still queued/running. */
  hasActive(): boolean {
    for (const a of this.agents.values()) {
      if (a.status === 'queued' || a.status === 'running') return true
    }
    return false
  }

  /**
   * Cancel all + wait for in-flight runOne finally (bounded).
   * Parent teardown must call this BEFORE endApprovalRunContext so gated child tools
   * still see approval context while aborting.
   */
  async cancelAndDrain(reason = 'cancelled', timeoutMs = 8000): Promise<void> {
    this.cancelAll(reason)
    const pending = [...this.agents.values()]
      .map((a) => a.runPromise)
      .filter((p): p is Promise<void> => !!p)
    if (pending.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private finishWaiters(rec: InternalRecord): void {
    const view = this.toView(rec)
    const ws = rec.waiters.splice(0, rec.waiters.length)
    for (const w of ws) w(view)
  }

  private pump(): void {
    const cap = this.opts.maxConcurrent ?? MAX_CONCURRENT
    while (this.running < cap && this.queue.length > 0 && !this.closed) {
      const id = this.queue.shift()!
      const rec = this.agents.get(id)
      if (!rec || rec.status !== 'queued') continue
      this.running++
      rec.status = 'running'
      rec.startedAt = Date.now()
      this.emitSnapshot(true)
      rec.runPromise = this.runOne(rec)
        .finally(() => {
          // Defensive net: if runOne short-circuited before its final finishWaiters
          // (throw, or a hang on await handle.done never settling), settle any waiters
          // still pending so the parent agent never blocks forever. Idempotent.
          if (rec.status === 'queued' || rec.status === 'running') {
            this.finishWaiters(rec)
          }
        })
        .finally(() => {
          this.running--
          this.pump()
        })
    }
  }

  private async runOne(rec: InternalRecord): Promise<void> {
    const { deps, parentSessionId } = this.opts
    const signal = rec.controller.signal
    // Abort before session create (stop mid-queue-start)
    if (signal.aborted || this.closed) {
      if (rec.status === 'running' || rec.status === 'queued') {
        rec.status = 'cancelled'
        rec.error = 'cancelled'
        rec.endedAt = Date.now()
        rec.activeTool = undefined
        this.finishWaiters(rec)
        this.emitSnapshot(true)
      }
      return
    }
    try {
      const spawn = this.opts.runChild ?? runChildSession
      const handle = await spawn({
        agentId: rec.id,
        prompt: rec.prompt,
        name: rec.name,
        description: rec.description,
        sessionCwd: deps.sessionCwd,
        parentRunId: this.opts.parentRunId,
        dataRoot: deps.dataRoot,
        sandbox: deps.sandbox,
        modelOverride: deps.modelOverride,
        model: deps.model,
        modelRuntime: deps.modelRuntime,
        shellPath: deps.shellPath,
        signal,
        parentSessionId,
        extensionFactories: deps.childExtensionFactories,
        activeToolNames: deps.childActiveToolNames,
        onTextDelta: (delta) => {
          rec.text = appendCapped(rec.text, delta)
          this.emitSnapshot(false)
        },
        onToolActivity: (toolName) => {
          rec.activeTool = toolName
          this.emitSnapshot(false)
        },
      })
      // Stop may have fired while spawn was in flight
      if (signal.aborted || this.closed || rec.status === 'cancelled') {
        try {
          await handle.abort()
        } catch {
          /* ignore */
        }
        try {
          handle.dispose()
        } catch {
          /* ignore */
        }
        if (rec.status !== 'cancelled') {
          rec.status = 'cancelled'
          rec.error = 'cancelled'
          rec.endedAt = Date.now()
          rec.activeTool = undefined
        }
        rec.session = undefined
        this.finishWaiters(rec)
        this.emitSnapshot(true)
        return
      }

      rec.session = handle

      const result = await handle.done
      rec.activeTool = undefined
      rec.endedAt = Date.now()
      // cancelAll may flip status during await — re-read (TS cannot see concurrent mutation)
      const statusAfter = rec.status as SubagentStatus
      if (statusAfter === 'cancelled' || signal.aborted || result.error === 'cancelled') {
        rec.status = 'cancelled'
        rec.error = rec.error || result.error || 'cancelled'
      } else if (!result.ok) {
        rec.status = 'failed'
        rec.error = result.error || 'failed'
        if (result.text && result.text.length > rec.text.length) {
          rec.text = appendCapped('', result.text)
        }
      } else {
        rec.status = 'completed'
        if (result.text && result.text.length > rec.text.length) {
          rec.text = appendCapped('', result.text)
        }
      }
      try {
        handle.dispose()
      } catch {
        /* ignore */
      }
      rec.session = undefined
    } catch (err) {
      rec.activeTool = undefined
      rec.endedAt = Date.now()
      const statusAfter = rec.status as SubagentStatus
      if (statusAfter === 'cancelled' || signal.aborted || this.closed) {
        rec.status = 'cancelled'
        rec.error = rec.error || 'cancelled'
      } else {
        rec.status = 'failed'
        rec.error = err instanceof Error ? err.message : String(err)
      }
    }
    this.finishWaiters(rec)
    this.emitSnapshot(true)
  }
}
