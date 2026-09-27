/**
 * Agent-seat tool run context (main seat).
 *
 * A pack tool declared with `seat:'agent'` executes in the seat that hosts pi
 * (Electron main for in-proc runs, the sandboxed agent worker for sandbox
 * runs). When a tool is invoked ON THE MAIN SEAT, pluginRuntime builds a
 * toolCtx from the current run: identity (sessionId/runId), the run's own event
 * emitter, the child-session factory, the session cwd and the abort signal.
 *
 * This module is the host-side registry of those run contexts, keyed by
 * sessionId. `piSession.runPiGoal` begins one right after the run's emit +
 * child-session factory exist and ends it in the run's `finally`. Sandbox runs
 * intentionally have NO main-side context (their tools run in the worker), so a
 * main-side invoke of ask/subagent fails closed — which is correct.
 *
 * Lookup accepts an explicit sessionId (the caller knows the run) and falls
 * back to the ALS `getCurrentAgentSessionId()` (bridged tools execute under the
 * host runner's ALS wrap — see runContext.ts).
 */
import type { AgentEvent } from './types'
import { getCurrentAgentSessionId } from './runContext'

export type AgentToolRunCtx = {
  sessionId: string
  runId: string
  emit: (e: AgentEvent) => void
  createChildSession?: (opts: unknown) => Promise<unknown>
  cwd: string
  signal?: AbortSignal
}

const contexts = new Map<string, AgentToolRunCtx>()

/** Register (or replace) the run context for a session. */
export function beginAgentToolRunContext(ctx: AgentToolRunCtx): void {
  contexts.set(ctx.sessionId, ctx)
}

/**
 * Drop a session's run context. Guarded by runId so a stale end (a run that was
 * already superseded) cannot clear the context of a newer run on the same
 * resident session. Omitting runId clears unconditionally.
 */
export function endAgentToolRunContext(sessionId: string, runId?: string): void {
  const current = contexts.get(sessionId)
  if (current && runId !== undefined && current.runId !== runId) return
  contexts.delete(sessionId)
}

/** Current run context for the given (or ALS-derived) session, or null. */
export function getAgentToolRunContext(sessionId?: string): AgentToolRunCtx | null {
  const sid = sessionId ?? getCurrentAgentSessionId() ?? undefined
  if (!sid) return null
  return contexts.get(sid) ?? null
}
