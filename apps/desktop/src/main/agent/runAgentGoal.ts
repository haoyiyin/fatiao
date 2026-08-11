/**
 * Programmatic agent run entry (scheduler / main-side callers).
 * Wired by registerAgentIpc — same queue + execute path as agent:run IPC.
 */

export type RunAgentGoalOpts = {
  sessionId: string
  goal: string
  permissionMode?: 'default' | 'full'
  modelOverride?: { providerId: string; modelId: string }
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
