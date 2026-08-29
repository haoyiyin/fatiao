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
  | 'user_message'
  | 'queue_update'
  | 'ask_user_answered'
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
  activity?: string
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
  /** queue_update: current steering + follow-up prompts (Phase 2 / Slice 2.1) */
  steering?: string[]
  followUp?: string[]
  /**
   * Turn identity (Slice 1): stable, ordered marker within (sessionId, runId) so
   * the same runId can distinguish ordered user/assistant turns WITHOUT text/hash
   * dedupe. Optional — old consumers (and legacy events) tolerate absence.
   * Format: `${sessionId}:${runId}#${seq}`. Two logical turns with identical text
   * get distinct turnId; the resident forwarder's echo of the host's initial
   * user_message reuses turn #1 so it collapses into one logical turn.
   */
  turnId?: string
  /** 1-based turn sequence within the run (ordering). Optional. */
  turnSeq?: number
  /**
   * Assistant delta identity (Slice 1b): 1-based monotonic sequence of assistant
   * text/thinking deltas WITHIN one logical turn (sessionId, runId, turnId). Lets
   * the renderer replay/live-dedupe distinguish *legitimate* repeated deltas
   * (e.g. a model re-emitting identical tokens, or an "a,b,b" stream) that share
   * the same turnId + text — the text-overlap reconcile can no longer collapse
   * them. The counter is per-turn and common across thinking/text events (not
   * derived from text), reset on each turn_start. Optional — old events and
   * consumers without deltaSeq remain valid.
   */
  deltaSeq?: number
}
