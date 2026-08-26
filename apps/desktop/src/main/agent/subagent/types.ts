import { Type } from 'typebox'
import type { Model } from '@earendil-works/pi-ai/compat'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { SubagentAgentView, SubagentStatus } from '../types'
import type { PermissionMode } from '../approvalQueue'

export type SubagentRunDeps = {
  sessionCwd: string
  dataRoot: string
  /** RPC path uses `modelOverride`; in-process path uses `model`+`modelRuntime`. */
  model?: Model<any>
  /** Parent runtime reference; children create their own in runChildSession. */
  modelRuntime?: ModelRuntime
  permissionMode: PermissionMode
  shellPath?: string
  sandbox?: boolean
  modelOverride?: { providerId: string; modelId: string }
  /** Sandbox: same bridge factories/tools as parent worker session */
  childExtensionFactories?: Array<(pi: any) => void>
  childActiveToolNames?: string[]
}

export type { SubagentAgentView, SubagentStatus }

export const AGENT_TOOL_NAME = 'Agent'
export const GET_SUBAGENT_RESULT_TOOL_NAME = 'get_subagent_result'
export const STEER_SUBAGENT_TOOL_NAME = 'steer_subagent'

export const SUBAGENT_TOOL_NAMES = [
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
] as const

export function isSubagentToolName(name: string): boolean {
  return (SUBAGENT_TOOL_NAMES as readonly string[]).includes(name)
}

export const TEXT_CAP = 8000
/** Default max parallel running children **per parent session** (each SubagentManager). Plugin-configurable via resolveSubagentPolicy; not global. */
export const MAX_CONCURRENT = 10
export const EMIT_THROTTLE_MS = 200

export type SubagentRecord = SubagentAgentView & {
  waiters: Array<(r: SubagentAgentView) => void>
  controller: AbortController
  session?: { abort: () => Promise<void>; dispose: () => void; steer?: (m: string) => Promise<void> | void }
  runPromise?: Promise<void>
}

export type { PermissionMode }

export const AgentParamsSchema = Type.Object({
  name: Type.String({
    description:
      'Personified UI nickname from the subtask nature, matching user language (e.g. research→小研/Scout). Required.',
    minLength: 1,
  }),
  prompt: Type.String({
    description: 'Full task brief for the subagent. Required.',
    minLength: 1,
  }),
  description: Type.String({
    description: 'Short UI label, 3–5 words. Required.',
    minLength: 1,
  }),
  run_in_background: Type.Optional(
    Type.Boolean({
      description: 'Default true. false = block until subagent finishes.',
    }),
  ),
  // ponytail: model override omitted until resolve+pass is wired (was silently ignored)
})

export const GetResultParamsSchema = Type.Object({
  agent_id: Type.String({ description: 'Subagent id from Agent tool', minLength: 1 }),
  wait: Type.Optional(
    Type.Boolean({
      description: 'If true, wait until queued/running finishes before returning.',
    }),
  ),
})

export const SteerParamsSchema = Type.Object({
  agent_id: Type.String({ description: 'Subagent id', minLength: 1 }),
  message: Type.String({ description: 'Steering message injected mid-run', minLength: 1 }),
})

export function appendCapped(prev: string, delta: string, cap = TEXT_CAP): string {
  const next = prev + delta
  if (next.length <= cap) return next
  return next.slice(next.length - cap)
}

/** Map internal cancel/error codes to user-facing copy (UI + tool results). */
export function friendlySubagentError(error: string | undefined, localeHint?: 'zh' | 'en'): string | undefined {
  if (!error) return undefined
  const raw = error.trim()
  if (!raw) return undefined
  const key = raw.toLowerCase()
  const zh = localeHint !== 'en'
  if (
    key === 'parent_abort' ||
    key === 'cancelled' ||
    key === 'parent_end' ||
    key === 'session_delete' ||
    key === 'superseded'
  ) {
    if (key === 'session_delete') return zh ? '会话已删除' : 'Session deleted'
    if (key === 'superseded') return zh ? '已被新任务取代' : 'Replaced by a newer run'
    // parent stop / normal cancel
    return zh ? '已停止' : 'Stopped'
  }
  return raw
}
