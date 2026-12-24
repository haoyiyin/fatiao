import type { AgentEvent } from './types'
import type { PermissionConfig } from '@fatiao/shared'

export type RunStatus = 'running' | 'done' | 'error' | 'cancelled'
export type RunMode = 'steps' | 'mock' | 'agent'

export interface RunHandle {
  sessionId: string
  runId: string
  /** #249 — owner bot of this run (resolved at submit time; absent = not resolved). */
  botId?: string
  controller: AbortController
  status: RunStatus
  mode: RunMode
  events: AgentEvent[]
  startedAt: number
  /** Resolved when the run reaches a terminal status (done/error/cancelled). */
  done: Promise<void>
  resolveDone: () => void
  /** Registered by runPiGoal while a stream is live; must be nulled (undefined) in runPiGoal finally before dispose. */
  steer?: (text: string, attachments?: { name: string; relPath: string; size?: number }[]) => Promise<{ ok: boolean; reason?: string }>
}

const MAX_EVENTS = 500
export const MAX_SESSION_QUEUE = 8

// ── Run-activity observer (main-process power/App-Nap management) ──────────
// Optional, additive hook: index.ts subscribes to start/stop the
// `prevent-app-suspension` blocker and window background-throttling while ≥1
// run is live. Kept module-level (not an instance field) so runRegistry stays
// free of any `electron` import — agentIpc.ts loads it under the electron-stub
// used by agentIpc.schema.selfcheck.
export type RunActivityObserver = (activeRunCount: number) => void
let runActivityObserver: RunActivityObserver | null = null
export function setRunActivityObserver(cb: RunActivityObserver | null): void {
  runActivityObserver = cb
}
function notifyRunActivity(): void {
  if (!runActivityObserver) return
  try {
    runActivityObserver(runRegistry.countRunning())
  } catch {
    // an observer must never break a run
  }
}

export interface QueuedGoal {
  goal: string
  steps?: { name: string; args?: unknown }[]
  modelOverride?: { providerId: string; modelId: string }
  permissionMode?: PermissionConfig
  editLastUser?: boolean
  attachments?: Array<{ name: string; relPath: string; size?: number }>
  /** Per-run skill override (agent-bot port); carried through the FIFO queue. */
  skillPaths?: string[]
  /** Pack that started this run; the approval gate exempts that pack's own tools. */
  callerSlug?: string
  /** #183 — hide this run's triggering user turn; carried through the FIFO queue. */
  hiddenUserTurn?: boolean
  /** Generic opt-in for silent-reply handling; carried through the FIFO queue. */
  allowSilentReply?: boolean
  /** #249 — owner bot, carried through the FIFO queue so a bot cascade can drop it. */
  botId?: string
  /** Composer-started run; drives the approval terminal (ask-pending vs ask-unanswered). */
  attended?: boolean
  /** #284 Lane A — structured mention targets for single-chat A2A routing. */
  mentions?: Array<{ botId: string; name?: string }>
  enqueuedAt: number
  resolve: (value: { ok: boolean; message?: string; value?: unknown; fatiaoCode?: string }) => void
  reject: (err: Error) => void
}

class RunRegistry {
  private runs = new Map<string, RunHandle>()
  private queues = new Map<string, QueuedGoal[]>()

  countRunning(): number {
    let n = 0
    for (const h of this.runs.values()) {
      if (h.status === 'running') n++
    }
    return n
  }

  /**
   * Start a run. If same session already running, returns null (caller should enqueue).
   */
  beginRun(sessionId: string, mode: RunMode = 'mock', botId?: string): RunHandle | null {
    const prev = this.runs.get(sessionId)
    if (prev?.status === 'running') {
      return null
    }

    let resolveDone!: () => void
    const done = new Promise<void>((r) => { resolveDone = r })
    const handle: RunHandle = {
      sessionId,
      runId: `${sessionId}-${Date.now()}`,
      ...(botId ? { botId } : {}),
      controller: new AbortController(),
      status: 'running',
      mode,
      events: [],
      startedAt: Date.now(),
      done,
      resolveDone,
    }
    this.runs.set(sessionId, handle)
    notifyRunActivity()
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
    notifyRunActivity()
    return true
  }

  /**
   * #249 — cancel everything one bot owns: every live run it started, plus every
   * goal still queued for those sessions (queued callers are RESOLVED as refused,
   * never abandoned — a dangling promise would hang the pack that submitted it).
   */
  cancelBot(
    botId: string,
    refused: { ok: false; message: string; fatiaoCode?: string },
  ): { runs: number; queued: number } {
    let runs = 0
    for (const [sessionId, h] of this.runs) {
      if (h.botId !== botId || h.status !== 'running') continue
      if (this.abortRun(sessionId)) runs++
    }
    let queued = 0
    for (const [sessionId, q] of this.queues) {
      const dropped = q.filter((item) => item.botId === botId)
      if (dropped.length === 0) continue
      this.queues.set(sessionId, q.filter((item) => item.botId !== botId))
      for (const item of dropped) {
        queued++
        item.resolve(refused)
      }
    }
    return { runs, queued }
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
    notifyRunActivity()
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

  /** Mode of the live run, so callers can tell an inproc agent run from mock/steps. */
  modeOf(sessionId: string): RunMode | undefined {
    const h = this.runs.get(sessionId)
    return h && h.status === 'running' ? h.mode : undefined
  }

  // ── per-session queue ──

  enqueue(sessionId: string, item: QueuedGoal): { ok: true; position: number } | { ok: false; message: string; fatiaoCode?: string } {
    let q = this.queues.get(sessionId)
    if (!q) {
      q = []
      this.queues.set(sessionId, q)
    }
    if (q.length >= MAX_SESSION_QUEUE) {
      // `message` keeps the zh line for non-UI consumers (logs, plugin hosts);
      // `fatiaoCode` is the locale-table key the renderer resolves (E_QUEUE_FULL).
      return { ok: false, message: `会话排队已满（最多 ${MAX_SESSION_QUEUE} 条）`, fatiaoCode: 'E_QUEUE_FULL' }
    }
    q.push(item)
    return { ok: true, position: q.length }
  }

  queueLength(sessionId: string): number {
    return this.queues.get(sessionId)?.length ?? 0
  }

  /**
   * Pop the next queued goal for a session.
   * Caller must have already claimed beginRun (i.e. session is idle) or this returns undefined.
   */
  dequeue(sessionId: string): QueuedGoal | undefined {
    const q = this.queues.get(sessionId)
    if (!q || q.length === 0) return undefined
    return q.shift()
  }

  peekQueue(sessionId: string): QueuedGoal | undefined {
    const q = this.queues.get(sessionId)
    if (!q || q.length === 0) return undefined
    return q[0]
  }
}

export const runRegistry = new RunRegistry()
