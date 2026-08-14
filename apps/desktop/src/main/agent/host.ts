import { invokeTool } from '../tools/registry'
import type { ToolCall, AgentStepResult, AgentResult } from './types'
import type { Planner } from './planner'
import { MockPlanner } from './planner'

export interface RunOpts {
  planner?: Planner
  steps?: ToolCall[]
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

    const obs = await invokeTool(call.name, call.args ?? {})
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
