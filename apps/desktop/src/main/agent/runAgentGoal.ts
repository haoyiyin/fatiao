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
  /**
   * Per-run skill set override (absolute skill dirs inside dataRoot).
   * Omitted = the global enabled set (resolveEnabledSkillPaths); an explicit
   * empty array = this run has no skills. Validated per seat via
   * resolveRunSkillPaths (agent/skillPaths.ts) and fed into the resident-session
   * prompt-inputs fingerprint, so a change rebuilds instead of serving a stale
   * system prompt.
   */
  skillPaths?: string[]
  /**
   * Slug of the pack that started this run (host service `agentRun`), when a
   * pack did. The auto-approval gate uses it for a narrow self-config rule: a
   * run a pack started may use THAT pack's own tools without a model verdict
   * (the pack already runs arbitrary code in main, so gating its own tools
   * behind a classifier adds no safety — it only broke channel onboarding).
   */
  callerSlug?: string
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
