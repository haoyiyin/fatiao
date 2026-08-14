export interface ToolCall {
  name: string
  args?: unknown
}

export interface AgentStepResult {
  call: ToolCall
  ok: boolean
  message?: string
  value?: unknown
}

export interface AgentResult {
  ok: boolean
  goal: string
  steps: AgentStepResult[]
  message?: string
}

export type ToolRisk = 'none' | 'input' | 'mutate' | 'network' | 'secret'

export type AgentEventKind =
  | 'assistant_text'
  | 'assistant_thinking'
  | 'tool_start'
  | 'tool_end'
  | 'done'
  | 'error'
  | 'cancelled'
  | 'ask_user'
  | 'approval'
  | 'approval-expired'
  | 'todo'
  | 'follow_ups'
  | 'subagent'

export type SubagentStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type SubagentAgentView = {
  id: string
  name: string
  description: string
  status: SubagentStatus
  text: string
  activeTool?: string
  error?: string
  startedAt?: number
  endedAt?: number
}

export type AgentEvent = {
  sessionId: string
  runId: string
  kind: AgentEventKind
  ts: number
  text?: string
  call?: ToolCall
  ok?: boolean
  result?: unknown
  message?: string
  fatiaoCode?: string
  /** ask_user / approval HITL */
  requestId?: string
  risk?: ToolRisk
  askKind?: 'select' | 'input' | 'confirm'
  title?: string
  options?: string[]
  placeholder?: string
  /** P7.2a: escalation approval payload */
  reason?: string
  escalation?: {
    requestedMode: 'read-only' | 'workspace-write' | 'danger-full-access'
    justification: string
    argsHash: string
  }
  /** todo snapshot */
  tasks?: Array<{
    id: number
    subject: string
    status: 'pending' | 'in_progress' | 'completed'
    activeForm?: string
    blockedBy?: number[]
  }>
  nextId?: number
  /** subagent panel snapshot (parent sessionId+runId) */
  agents?: SubagentAgentView[]
}
