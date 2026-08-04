import type { AgentEvent } from './types'

export type RunStatus = 'running' | 'done' | 'error' | 'cancelled'
export type RunMode = 'steps' | 'mock' | 'pi'

export interface RunHandle {
  sessionId: string
  runId: string
  controller: AbortController
  status: RunStatus
  mode: RunMode
  events: AgentEvent[]
  startedAt: number
  /** Resolved when the run reaches a terminal status (done/error/cancelled). */
  done: Promise<void>
  resolveDone: () => void
}

const MAX_EVENTS = 500
/** Cap concurrent agent runs (env override later). */
export const MAX_CONCURRENT_RUNS = 3

class RunRegistry {
  private runs = new Map<string, RunHandle>()

  countRunning(): number {
    let n = 0
    for (const h of this.runs.values()) {
      if (h.status === 'running') n++
    }
    return n
  }

  /**
   * Start a run. If same session already running, abort it first.
   * If global concurrent cap hit (other sessions), returns null.
   */
  beginRun(sessionId: string, mode: RunMode = 'mock'): RunHandle | null {
    const prev = this.runs.get(sessionId)
    if (prev?.status === 'running') {
      prev.controller.abort()
      prev.status = 'cancelled'
      // Prefer agentIpc abort+waitUntilIdle before beginRun. If caller skipped that,
      // settle prev.done so waiters don't hang; old finishRun becomes no-op on runId.
      this._settleRun(prev)
    }

    const othersRunning = this.countRunning()
    // same session already cancelled above so not counted as running
    if (othersRunning >= MAX_CONCURRENT_RUNS) {
      return null
    }

    let resolveDone!: () => void
    const done = new Promise<void>((r) => { resolveDone = r })
    const handle: RunHandle = {
      sessionId,
      runId: `${sessionId}-${Date.now()}`,
      controller: new AbortController(),
      status: 'running',
      mode,
      events: [],
      startedAt: Date.now(),
      done,
      resolveDone,
    }
    this.runs.set(sessionId, handle)
    return handle
  }

  getRun(sessionId: string): RunHandle | undefined {
    return this.runs.get(sessionId)
  }

  /** True if sessionId still points at this runId (not superseded). */
  isCurrent(sessionId: string, runId: string): boolean {
    return this.runs.get(sessionId)?.runId === runId
  }

  getEvents(sessionId: string): AgentEvent[] {
    return this.runs.get(sessionId)?.events.slice() ?? []
  }

  getStatus(sessionId: string): RunStatus | 'idle' {
    return this.runs.get(sessionId)?.status ?? 'idle'
  }

  abortRun(sessionId: string): boolean {
    const h = this.runs.get(sessionId)
    if (!h || h.status !== 'running') return false
    h.controller.abort()
    h.status = 'cancelled'
    // done settled by old handler's finishRun — agentIpc awaits it before beginRun
    return true
  }

  /**
   * Resolve the done promise for a finished/cancelled run.
   * Called from finishRun. Idempotent — double resolve is a no-op.
   */
  private _settleRun(h: RunHandle): void {
    try { h.resolveDone() } catch {
      // already settled — ok
    }
  }

  /** No-op if runId superseded by a newer beginRun. */
  finishRun(sessionId: string, status: RunStatus, runId: string): void {
    const h = this.runs.get(sessionId)
    if (!h || h.runId !== runId) return
    h.status = status
    this._settleRun(h)
  }

  /** Wait for previous run to settle before starting a new one on same session. */
  async waitUntilIdle(sessionId: string, timeoutMs = 5000): Promise<void> {
    const h = this.runs.get(sessionId)
    if (!h) return
    const done = h.done
    if (!done) return
    // ponytail: AbortController would be cleaner but adds api surface.
    // Timeout prevents deadlock from a stuck run.
    const timeout = new Promise<void>((r) => setTimeout(r, timeoutMs))
    await Promise.race([done.catch(() => {}), timeout])
  }

  /** Drop events for superseded runs so ring buffer stays clean. */
  pushEvent(sessionId: string, event: AgentEvent): boolean {
    const h = this.runs.get(sessionId)
    if (!h || h.runId !== event.runId) return false
    h.events.push(event)
    if (h.events.length > MAX_EVENTS) {
      h.events = h.events.slice(-MAX_EVENTS)
    }
    return true
  }

  isRunning(sessionId: string): boolean {
    return this.runs.get(sessionId)?.status === 'running'
  }
}

export const runRegistry = new RunRegistry()
