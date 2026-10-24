import { invokeTool } from '../tools/registry'
import type { ToolCall, AgentStepResult, AgentResult } from './types'
import type { Planner } from './planner'
import { MockPlanner } from './planner'
import { isDeniedTool } from './bridgePolicy'
import { FatiaoErrorMessageZh } from '@fatiao/shared'

export interface RunOpts {
  planner?: Planner
  steps?: ToolCall[]
  runId?: string
  onLog?: (step: AgentStepResult) => void
  signal?: AbortSignal
  kbs?: Array<{ id: string; name: string }>
}

export async function run(goal: string, opts?: RunOpts): Promise<AgentResult> {
  const steps = opts?.steps ?? (opts?.planner ?? new MockPlanner()).plan(goal)
  const results: AgentStepResult[] = []

  for (const call of steps) {
    if (opts?.signal?.aborted) {
      return { ok: false, goal, steps: results, message: 'cancelled' }
    }

    // P0.2: denyList — never invoke, hard reject.
    if (isDeniedTool(call.name)) {
      throw new Error(`Denied tool: ${call.name}`)
    }

    const obs = await invokeTool(
      call.name,
      call.args ?? {},
      opts?.runId ? { runId: opts.runId } : undefined,
    )
    const step: AgentStepResult = {
      call,
      ok: obs.ok,
      message: obs.ok ? undefined : obs.message,
      value: obs.ok ? obs.value : undefined,
    }
    results.push(step)
    opts?.onLog?.(step)

    if (!obs.ok) {
      return { ok: false, goal, steps: results, message: `Tool '${call.name}' failed: ${obs.message}` }
    }
  }

  return { ok: true, goal, steps: results }
}
