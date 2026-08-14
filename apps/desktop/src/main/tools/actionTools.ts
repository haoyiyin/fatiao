import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { register, invokeTool as invokeToolFn, type InvokeContext } from './registry'
import { isDeniedToolName } from './denyList'
import { listActions, getAction, upsertAction, assertSafeActionId } from '../actions/actionsStore'
import type { Action } from '../actions/actionsStore'
import { isAgentBridgedTool, evaluateTool, riskForTool } from '../agent/bridgePolicy'
import { requestApproval, getRunSandboxMode } from '../agent/approvalQueue'
import { FatiaoErrorMessageZh } from '@fatiao/shared'

// ── Shared schemas ──

const ActionSchemaZod = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(256),
  description: z.string().max(4096).default(''),
  paramsSchema: z
    .object({})
    .passthrough()
    .optional(),
  steps: z
    .array(
      z.object({
        toolId: z.string().min(1),
        args: z.record(z.string(), z.unknown()),
      }),
    )
    .min(1)
    .max(128),
})

// ── Tool defs ──

export const ACTION_TOOLS: ToolDef[] = [
  // ── action.get ──
  {
    name: 'action.get',
    description: '获取已保存的 action 定义（通过 actionId）。若不存在返回 ok:false。',
    schema: z.object({
      actionId: z.string().min(1).max(128),
    }),
    fn: (args): Observation => {
      const { actionId } = args as { actionId: string }
      try {
        const action = getAction(actionId)
        if (!action) {
          return {
            ok: false,
            message: `Action not found: "${actionId}"`,
            fatiaoCode: 'NOT_FOUND',
          }
        }
        return { ok: true, value: action }
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        }
      }
    },
  },

  // ── action.apply ──
  {
    name: 'action.apply',
    description:
      '创建或更新 action 定义。传入完整的 action 对象（包括 id、title、description、steps）。steps 为工具调用数组 [{toolId, args}]，不能包含 action 工具本身。',
    schema: z.object({
      action: ActionSchemaZod,
    }),
    fn: (args): Observation => {
      const { action } = args as { action: Action }
      try {
        const result = upsertAction(action as Action)
        return { ok: true, value: { actionId: result.id } }
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        }
      }
    },
  },

  // ── action.run ──
  {
    name: 'action.run',
    description:
      '运行已保存的 action（按 actionId）。按顺序执行 steps 中的每个工具调用。代码步骤暂未接入（C2-2）。',
    schema: z.object({
      actionId: z.string().min(1).max(128),
      params: z.record(z.string(), z.unknown()).optional().default({}),
    }),
    fn: async (args, ctx?: InvokeContext): Promise<Observation> => {
      const { actionId, params } = args as {
        actionId: string
        params?: Record<string, unknown>
      }
      const runId = ctx?.runId

      let actionDef: Action | undefined
      try {
        actionDef = getAction(actionId)
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        }
      }

      if (!actionDef) {
        return {
          ok: false,
          message: `Action not found: "${actionId}"`,
          fatiaoCode: 'NOT_FOUND',
        }
      }

      if (!actionDef.steps || actionDef.steps.length === 0) {
        return {
          ok: false,
          message: `Action "${actionId}" has no steps`,
        }
      }

      const results: Array<{
        stepIndex: number
        toolId: string
        ok: boolean
        value?: unknown
        message?: string
      }> = []

      for (let i = 0; i < actionDef.steps.length; i++) {
        const step = actionDef.steps[i]

        // Deny-list gate: hard reject forbidden tools (mirrors host.ts gate).
        if (isDeniedToolName(step.toolId)) {
          throw new Error(`Denied tool: ${step.toolId}`)
        }

        // C2-2: code steps are not wired yet
        if (step.toolId === 'code') {
          results.push({
            stepIndex: i,
            toolId: 'code',
            ok: false,
            message: 'Code step not wired yet (C2-2)',
          })
          return {
            ok: false as const,
            message: `Step ${i} failed: code step not wired yet (C2-2)`,
            value: results,
          } as Observation
        }

        // Merge params into step args (params override step defaults)
        // Simple shallow merge: params keys override same-named args keys
        const mergedArgs: Record<string, unknown> = { ...step.args }
        if (params) {
          for (const [k, v] of Object.entries(params)) {
            mergedArgs[k] = v
          }
        }

        // P0.3: nested steps follow the SAME gate as a top-level bridged tool
        // (mirror hostRunner). Only agent-bridged tools may run inside a chain;
        // the mode-aware policy decides allow/ask/deny. Absent run context falls
        // back to read-only, hard-denying write-ish tools (fail closed).
        if (!isAgentBridgedTool(step.toolId)) {
          results.push({
            stepIndex: i,
            toolId: step.toolId,
            ok: false,
            message: `tool not allowed in action: ${step.toolId}`,
          })
          return {
            ok: false as const,
            message: `tool not allowed in action: ${step.toolId}`,
            value: results,
          } as Observation
        }

        const sandboxMode = runId ? getRunSandboxMode(runId) ?? 'read-only' : 'read-only'
        const gate = evaluateTool(step.toolId, sandboxMode)
        if (gate === 'deny') {
          results.push({
            stepIndex: i,
            toolId: step.toolId,
            ok: false,
            message: FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO,
          })
          return {
            ok: false as const,
            message: FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO,
            value: results,
          } as Observation
        }
        if (gate === 'ask') {
          const decision = runId
            ? await requestApproval(runId, {
                toolName: step.toolId,
                args: mergedArgs,
                risk: riskForTool(step.toolId),
              })
            : ('rejected' as const)
          if (decision !== 'approved') {
            results.push({
              stepIndex: i,
              toolId: step.toolId,
              ok: false,
              message: `tool approval rejected: ${step.toolId}`,
            })
            return {
              ok: false as const,
              message: `tool approval rejected: ${step.toolId}`,
              value: results,
            } as Observation
          }
        }

        try {
          const obs = await invokeToolFn(step.toolId, mergedArgs, ctx)
          results.push({
            stepIndex: i,
            toolId: step.toolId,
            ok: obs.ok,
            value: obs.ok ? obs.value : undefined,
            message: obs.ok ? undefined : obs.message,
          })

          if (!obs.ok) {
            return {
              ok: false as const,
              message: `Step ${i} (${step.toolId}) failed: ${obs.message}`,
              value: results,
            } as Observation
          }
        } catch (err) {
          results.push({
            stepIndex: i,
            toolId: step.toolId,
            ok: false,
            message: err instanceof Error ? err.message : String(err),
          })
          return {
            ok: false as const,
            message: `Step ${i} (${step.toolId}) threw: ${err instanceof Error ? err.message : String(err)}`,
            value: results,
          } as Observation
        }
      }

      return {
        ok: true,
        value: {
          actionId,
          steps: results,
        },
      }
    },
  },
]

export const ACTION_TOOL_NAMES = ACTION_TOOLS.map((t) => t.name)

// ── Self-check ──
const required = ['action.get', 'action.apply', 'action.run']
for (const name of required) {
  if (!ACTION_TOOL_NAMES.includes(name)) {
    throw new Error(`action tool check: missing ${name}`)
  }
}

export function registerActionTools(): void {
  for (const def of ACTION_TOOLS) {
    register(def)
  }
}
