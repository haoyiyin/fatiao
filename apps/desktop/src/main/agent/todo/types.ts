// vendored/adapted from @juicesharp/rpiv-todo@2.4.0 — pure logic only; no pi-tui
import { Type, type Static } from 'typebox'

// ---------------------------------------------------------------------------
// Tool identity
// ---------------------------------------------------------------------------

export const TODO_TOOL_NAME = 'todo'

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'

export type TaskAction = 'create' | 'update' | 'list' | 'get' | 'delete' | 'clear'

export interface Task {
  id: number
  subject: string
  description?: string
  activeForm?: string
  status: TaskStatus
  blockedBy?: number[]
  owner?: string
  metadata?: Record<string, unknown>
}

export interface TaskState {
  tasks: Task[]
  nextId: number
}

export const EMPTY_STATE: TaskState = { tasks: [], nextId: 1 }

export interface TaskDetails {
  action: TaskAction
  params: Record<string, unknown>
  tasks: Task[]
  nextId: number
  error?: string
}

export interface TaskMutationParams {
  [key: string]: unknown
  subject?: string
  description?: string
  activeForm?: string
  status?: TaskStatus
  blockedBy?: number[]
  addBlockedBy?: number[]
  removeBlockedBy?: number[]
  owner?: string
  metadata?: Record<string, unknown>
  id?: number
  includeDeleted?: boolean
}

// ---------------------------------------------------------------------------
// TypeBox parameter schema
// ---------------------------------------------------------------------------

export const TodoParamsSchema = Type.Object({
  action: Type.Union([
    Type.Literal('create'),
    Type.Literal('update'),
    Type.Literal('list'),
    Type.Literal('get'),
    Type.Literal('delete'),
    Type.Literal('clear'),
  ]),
  subject: Type.Optional(
    Type.String({ description: 'Task subject line (required for create)' }),
  ),
  description: Type.Optional(
    Type.String({ description: 'Long-form task description' }),
  ),
  activeForm: Type.Optional(
    Type.String({
      description:
        "Present-continuous spinner label shown while status is in_progress (e.g. 'writing tests')",
    }),
  ),
  status: Type.Optional(
    Type.Union([
      Type.Literal('pending'),
      Type.Literal('in_progress'),
      Type.Literal('completed'),
      Type.Literal('deleted'),
    ]),
  ),
  blockedBy: Type.Optional(
    Type.Array(Type.Number(), {
      description: 'Initial blockedBy ids (create only)',
    }),
  ),
  addBlockedBy: Type.Optional(
    Type.Array(Type.Number(), {
      description: 'Task ids to add to blockedBy (update only, additive merge)',
    }),
  ),
  removeBlockedBy: Type.Optional(
    Type.Array(Type.Number(), {
      description: 'Task ids to remove from blockedBy (update only, additive merge)',
    }),
  ),
  owner: Type.Optional(
    Type.String({ description: 'Agent/owner assigned to this task' }),
  ),
  metadata: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      description:
        'Arbitrary metadata; pass null value for a key to delete that key on update',
    }),
  ),
  id: Type.Optional(
    Type.Number({
      description: 'Task id (required for update, get, delete)',
    }),
  ),
  includeDeleted: Type.Optional(
    Type.Boolean({
      description:
        'If true, list action returns deleted (tombstoned) tasks as well. Default: false.',
    }),
  ),
})

export type TodoParams = Static<typeof TodoParamsSchema>

// ---------------------------------------------------------------------------
// Prompt guidance
// ---------------------------------------------------------------------------

export const DEFAULT_PROMPT_SNIPPET =
  'Manage a task list to track multi-step progress'

export const DEFAULT_PROMPT_GUIDELINES: string[] = [
  'Use `todo` for complex work with 3+ steps, when the user gives you a list of tasks, or immediately after receiving new instructions to capture requirements. Skip it for single trivial tasks and purely conversational requests.',
  'When starting any task, mark it in_progress BEFORE beginning work. Mark it completed IMMEDIATELY when done — never batch completions. Exactly one task should be in_progress at a time.',
  'Never mark a task completed if tests are failing, the implementation is partial, or you hit unresolved errors — keep it in_progress and create a new task for the blocker instead.',
  'Task status is a 4-state machine: pending → in_progress → completed, plus deleted as a tombstone. Pass activeForm (present-continuous label, e.g. \'researching existing tool\') when marking in_progress.',
  'To change a task\'s status, call update with the task id and the target status, e.g. {"action":"update","id":3,"status":"completed"} or {"action":"update","id":3,"status":"in_progress","activeForm":"writing tests"}. status is the field that changes the task; an update without a mutable field (status or another) is rejected.',
  'Use blockedBy to express dependencies (A is blocked by B). On create, pass blockedBy as the initial set. On update, use addBlockedBy / removeBlockedBy (additive merge — do not resend the full array). Cycles are rejected.',
  'list hides tombstoned (deleted) tasks by default; pass includeDeleted:true to see them. Pass status to filter by a single status.',
  'Subject must be short and imperative (e.g. \'Research existing tool\'); description is for long-form detail. activeForm is a present-continuous label shown while in_progress.',
]
