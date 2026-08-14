import { invokeTool } from '../tools/registry'
import type { ToolCall, AgentStepResult, AgentResult } from './types'
import type { Planner } from './planner'
import { MockPlanner } from './planner'
import { isDeniedTool, evaluateTool, riskForTool } from './bridgePolicy'
import { requestApproval, getRunSandboxMode } from './approvalQueue'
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

    // P0.2: Stage-2/3 gate — same approval queue as registry tools.
    // Mode-aware: read-only hard-denies write-ish tools (Stage-2/3 gated and
    // reclassified Stage-1 mutators); else gated tools park for approval.
    const gate = evaluateTool(
      call.name,
      opts?.runId ? getRunSandboxMode(opts.runId) ?? 'workspace-write' : 'workspace-write',
    )
    if (gate === 'deny') {
      const step: AgentStepResult = {
        call,
        ok: false,
        message: FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO,
      }
      results.push(step)
      opts?.onLog?.(step)
      return {
        ok: false,
        goal,
        steps: results,
        message: FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO,
      }
    }
    if (gate === 'ask') {
      const decision = opts?.runId
        ? await requestApproval(opts.runId, {
            toolName: call.name,
            args: call.args ?? {},
            risk: riskForTool(call.name),
          })
        : ('rejected' as const)
      if (decision !== 'approved') {
        const step: AgentStepResult = {
          call,
          ok: false,
          message: `Tool '${call.name}' approval rejected`,
        }
        results.push(step)
        opts?.onLog?.(step)
        return {
          ok: false,
          goal,
          steps: results,
          message: `Tool '${call.name}' approval rejected`,
        }
      }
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
