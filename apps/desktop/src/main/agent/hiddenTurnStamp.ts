/**
 * #183 — stamping a hidden trigger turn onto its ECHOES (pure, no electron).
 *
 * The host's own `user_message` carries `hidden:true` (runAgentGoal's
 * announceUserTurn), but the SAME `message_end(role=user)` is echoed back by the
 * resident forwarder (`agent/residentSessions.ts`) and by the sandboxed worker
 * round-trip (`agent/sandbox/workerHost.ts`) — neither knows about
 * hiddenUserTurn, and both files are outside this change. Those echoes reach the
 * renderer through agentIpc's two sinks, so they are stamped here: one place, no
 * second source of truth.
 *
 * Separate from agentIpc.ts purely so the plain-node gate can load the real
 * function instead of re-reading source text.
 */
import type { AgentEvent } from './types'

/** Runs whose triggering user turn is hidden, keyed `sessionId\0runId`. */
const hiddenRuns = new Set<string>()
const hiddenRunKey = (sessionId: string, runId: string): string => `${sessionId}\u0000${runId}`

export function registerHiddenRun(sessionId: string, runId: string): void {
  hiddenRuns.add(hiddenRunKey(sessionId, runId))
}

export function clearHiddenRun(sessionId: string, runId: string): void {
  hiddenRuns.delete(hiddenRunKey(sessionId, runId))
}

export function withHiddenTurn(e: AgentEvent): AgentEvent {
  if (e.kind !== 'user_message') return e
  if ((e as { hidden?: unknown }).hidden === true) return e
  if (!hiddenRuns.has(hiddenRunKey(e.sessionId, e.runId))) return e
  const out: AgentEvent & { hidden?: true } = { ...e, hidden: true }
  return out
}
