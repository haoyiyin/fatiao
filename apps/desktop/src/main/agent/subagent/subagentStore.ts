import { AsyncLocalStorage } from 'node:async_hooks'
import type { AgentEvent } from '../types'
import { SubagentManager } from './SubagentManager'
import { resolveSubagentPolicy } from './subagentPolicy'
import type { SubagentAgentView, SubagentRunDeps } from './types'

export type { SubagentRunDeps }

type RunCtx = {
  sessionId: string
  runId: string
  emit: (e: AgentEvent) => void
  signal: AbortSignal
  deps: SubagentRunDeps
  manager: SubagentManager
}

const contexts = new Map<string, RunCtx>()
const als = new AsyncLocalStorage<RunCtx>()

export function beginSubagentRunContext(
  sessionId: string,
  runId: string,
  emit: (e: AgentEvent) => void,
  signal: AbortSignal,
  deps: SubagentRunDeps,
): SubagentManager {
  // Cancel leftover manager from crashed prior run on same session
  const prev = contexts.get(sessionId)
  const prevHadAgents = prev ? prev.manager.snapshot().length > 0 : false
  if (prev) {
    prev.manager.cancelAll('superseded')
  }

  const manager = new SubagentManager({
    parentSessionId: sessionId,
    parentRunId: runId,
    emit,
    signal,
    deps,
    maxConcurrent: resolveSubagentPolicy(deps.dataRoot).maxConcurrent,
  })

  const ctx: RunCtx = { sessionId, runId, emit, signal, deps, manager }
  contexts.set(sessionId, ctx)
  // Wipe previous run's snapshot only if it actually had agents, so a cancelled
  // run's records survive until the new run spawns its own.
  if (prevHadAgents) {
    emit({ sessionId, runId, kind: 'subagent', ts: Date.now(), agents: [] })
  }
  return manager
}

export function runWithSubagentContext<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const ctx = contexts.get(sessionId)
  if (!ctx) return fn()
  return als.run(ctx, fn)
}

export function endSubagentRunContext(sessionId: string): void {
  const ctx = contexts.get(sessionId)
  if (!ctx) return
  // Keep last snapshot for UI; only drop manager context so tools fail closed
  contexts.delete(sessionId)
}

export function cancelAllSubagents(sessionId: string, reason = 'parent_abort'): void {
  const ctx = contexts.get(sessionId)
  if (!ctx) return
  ctx.manager.cancelAll(reason)
}

/** Cancel children and wait for runOne teardown (before endApprovalRunContext). */
export async function cancelAndDrainSubagents(
  sessionId: string,
  reason = 'parent_abort',
  timeoutMs = 8000,
): Promise<void> {
  const ctx = contexts.get(sessionId)
  if (!ctx) return
  await ctx.manager.cancelAndDrain(reason, timeoutMs)
}

/** Cancel all running subagents across every active session. */
export async function cancelAllSubagentsEverywhere(reason = 'plugin_uninstall'): Promise<void> {
  for (const sessionId of Array.from(contexts.keys())) {
    try {
      cancelAllSubagents(sessionId, reason)
    } catch (err) {
      console.warn('[subagent] cancelAllSubagents failed for session', sessionId, err)
    }
  }
}

/** Cancel + drain all running subagents across every active session. */
export async function cancelAndDrainSubagentsEverywhere(reason = 'plugin_uninstall'): Promise<void> {
  for (const sessionId of Array.from(contexts.keys())) {
    try {
      await cancelAndDrainSubagents(sessionId, reason)
    } catch (err) {
      console.warn('[subagent] cancelAndDrainSubagents failed for session', sessionId, err)
    }
  }
}

export function clearSubagentSession(sessionId: string): void {
  const ctx = contexts.get(sessionId)
  if (ctx) {
    ctx.manager.cancelAll('session_delete')
    contexts.delete(sessionId)
  }
}

export function getSubagentManager(sessionId?: string | null): SubagentManager | null {
  const fromAls = als.getStore()
  if (fromAls) return fromAls.manager
  if (sessionId) return contexts.get(sessionId)?.manager ?? null
  if (contexts.size === 1) {
    return contexts.values().next().value?.manager ?? null
  }
  return null
}

export function getCurrentSubagentSessionId(): string | null {
  const fromAls = als.getStore()?.sessionId
  if (fromAls) return fromAls
  if (contexts.size === 1) return contexts.keys().next().value ?? null
  return null
}

export function emitSubagentSnapshot(sessionId: string, agents: SubagentAgentView[]): void {
  const ctx = contexts.get(sessionId)
  if (!ctx) return
  ctx.emit({
    sessionId: ctx.sessionId,
    runId: ctx.runId,
    kind: 'subagent',
    ts: Date.now(),
    agents,
  })
}
