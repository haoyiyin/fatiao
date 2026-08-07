/**
 * expandAction — action-node runtime expansion (Phase C2-2).
 *
 * v1: linear step-by-step execution — no sub-graph engine, no recursion.
 * Each step's `args` are resolved via resolveArgsRefs against the runner's
 * RuntimeCtx.  Action-level `params` (already ref-resolved by the runner)
 * are accepted but NOT interpolated into step args in v1 (documented
 * contract; the agent references ctx.vars via ValueRefs when run inside a
 * workflow graph).
 *
 * Returns the LAST step's Observation (or the first failure immediately).
 */

import type { Observation } from '../tools/types'
import { isDeniedToolName } from '../tools/denyList'
import { resolveArgsRefs, type RuntimeCtx } from '../workflow/expr'
import type { Action } from './actionsStore'

export interface ExpandActionDeps {
  invokeTool: (toolId: string, args: unknown) => Promise<Observation>
  execCodeNode?: (code: string, params: unknown, signal: AbortSignal) => Promise<Observation>
  getAction: (id: string) => Action | undefined
}

export function createExpandAction(deps: ExpandActionDeps) {
  return async function expandAction(
    actionId: string,
    _params: unknown, // reserved v2 — not interpolated into step args in v1
    ctx: RuntimeCtx,
  ): Promise<Observation> {
    const action = deps.getAction(actionId)
    if (!action) {
      return { ok: false, message: `Action not found: ${actionId}` }
    }

    let lastObs: Observation = { ok: true, value: undefined }

    for (const step of action.steps) {
      if (isDeniedToolName(step.toolId)) {
        return { ok: false, message: `该工具不允许在工作流中使用："${step.toolId}"` }
      }

      const resolvedArgs = resolveArgsRefs(step.args, ctx)

      if (step.toolId === 'code') {
        if (!deps.execCodeNode) {
          return { ok: false, message: 'code node executor not wired in expandAction' }
        }
        const code = typeof resolvedArgs.code === 'string' ? resolvedArgs.code : ''
        const codeParams = (resolvedArgs.params ?? {}) as unknown
        const timeoutMs = 30_000
        // Chain the workflow cancel signal with the hard timeout so a
        // cancelled run aborts code steps too (instead of waiting 30s).
        const base = AbortSignal.timeout(timeoutMs)
        const signal = ctx.signal ? AbortSignal.any([base, ctx.signal]) : base
        const obs = await deps.execCodeNode(code, codeParams, signal)
        if (!obs.ok) return obs
        lastObs = obs
      } else {
        const obs = await deps.invokeTool(step.toolId, resolvedArgs)
        if (!obs.ok) return obs
        lastObs = obs
      }
    }

    return lastObs
  }
}
