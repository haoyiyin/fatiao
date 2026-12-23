// Shared todo types (host-owned, issue #117). On-disk shape stays 100%
// compatible with the previous todo pack snapshot.

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'

export interface Task {
  id: number
  subject: string
  status: TaskStatus
  description?: string
  activeForm?: string
  owner?: string
  blockedBy?: number[]
  metadata?: Record<string, unknown>
}

export interface TaskState {
  tasks: Task[]
  nextId: number
}

export interface TaskMutationParams {
  id?: number
  subject?: string
  description?: string
  activeForm?: string
  status?: TaskStatus
  blockedBy?: number[]
  addBlockedBy?: number[]
  removeBlockedBy?: number[]
  owner?: string
  metadata?: Record<string, unknown>
  includeDeleted?: boolean
}

export type TaskOp =
  | { kind: 'create'; taskId: number }
  | {
      kind: 'update'
      id: number
      fromStatus: TaskStatus
      toStatus: TaskStatus
      changed: boolean
    }
  | { kind: 'delete'; id: number; subject: string }
  | { kind: 'clear'; count: number }
  | { kind: 'list'; includeDeleted: boolean; statusFilter?: string }
  | { kind: 'get'; task: Task }
  | { kind: 'error'; message: string }

export interface TaskMutationResult {
  state: TaskState
  op: TaskOp
}
