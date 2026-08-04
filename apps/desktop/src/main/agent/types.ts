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

export type AgentEventKind =
  | 'assistant_text'
  | 'assistant_thinking'
  | 'tool_start'
  | 'tool_end'
  | 'done'
  | 'error'
  | 'cancelled'
  | 'ask_user'
  | 'todo'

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
  /** ask_user HITL */
  requestId?: string
  askKind?: 'select' | 'input' | 'confirm'
  title?: string
  options?: string[]
  placeholder?: string
  /** todo snapshot */
  tasks?: Array<{
    id: number
    subject: string
    status: 'pending' | 'in_progress' | 'completed'
    activeForm?: string
    blockedBy?: number[]
  }>
  nextId?: number
}
