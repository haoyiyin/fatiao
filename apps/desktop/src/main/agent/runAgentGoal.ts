/**
 * Programmatic agent run entry (scheduler / main-side callers).
 * Wired by registerAgentIpc — same queue + execute path as agent:run IPC.
 */

import type { PermissionConfig } from '@fatiao/shared'

export type RunAgentGoalOpts = {
  sessionId: string
  goal: string
  modelOverride?: { providerId: string; modelId: string }
  /** Run permission for this run; omitted = { approvals: 'auto' }. */
  permissionMode?: PermissionConfig
  /** Inbound files to stage into the session (same shape as agent:run). */
  attachments?: Array<{ name: string; relPath: string; size?: number }>
}

export type RunAgentGoalResult = {
  ok: boolean
  message?: string
  value?: unknown
  fatiaoCode?: string
}

type Runner = (opts: RunAgentGoalOpts) => Promise<RunAgentGoalResult>

let runner: Runner | null = null

export function setAgentGoalRunner(fn: Runner): void {
  runner = fn
}

export async function runAgentGoal(opts: RunAgentGoalOpts): Promise<RunAgentGoalResult> {
  if (!runner) {
    return { ok: false, message: 'Agent runner not registered' }
  }
  return runner(opts)
}
