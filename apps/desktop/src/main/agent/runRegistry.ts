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
    }

    const othersRunning = this.countRunning()
    // same session already cancelled above so not counted as running
    if (othersRunning >= MAX_CONCURRENT_RUNS) {
      return null
    }

    const handle: RunHandle = {
      sessionId,
      runId: `${sessionId}-${Date.now()}`,
      controller: new AbortController(),
      status: 'running',
      mode,
      events: [],
      startedAt: Date.now(),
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
    return true
  }

  /** No-op if runId superseded by a newer beginRun. */
  finishRun(sessionId: string, status: RunStatus, runId: string): void {
    const h = this.runs.get(sessionId)
    if (!h || h.runId !== runId) return
    h.status = status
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
