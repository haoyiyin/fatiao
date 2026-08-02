export type WorkflowEventKind =
  | 'node_start'
  | 'node_end'
  | 'workflow_done'
  | 'workflow_error'
  | 'workflow_cancelled'

export type NodeRunStatus = 'idle' | 'running' | 'ok' | 'fail' | 'skipped'

export type WorkflowEvent = {
  sessionId?: string | null
  workflowId: string
  runId: string
  kind: WorkflowEventKind
  ts: number
  nodeId?: string
  toolId?: string
  ok?: boolean
  result?: unknown
  message?: string
  nodeStatus?: Record<string, NodeRunStatus>
}

export interface WorkflowLogEntry {
  id: string
  kind: WorkflowEventKind
  ts: number
  nodeId?: string
  toolId?: string
  ok?: boolean
  message?: string
  result?: unknown
  durationMs?: number
  dry?: boolean
}
