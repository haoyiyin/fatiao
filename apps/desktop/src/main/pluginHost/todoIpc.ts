// todoIpc.ts — plugin UI → agent todo store bridge.
//
// Capability gated in MAIN (never trust the renderer). Fail-closed: every op
// is allowed only when SOME enabled plugin declares `todo: true` in its
// capabilities. Otherwise denied with E_TODO_DISABLED.
//
// Routes to the existing todo store for the ACTIVE agent session — the same
// sessionId source the host todo panel uses via agent:todo events
// (getCurrentTodoSessionId spans ALS + single-context fallback). All mutations
// emit a fresh snapshot so the todo dock occupant re-renders.
//
// ipcMain is injected (not imported at top level) so this module stays free of
// a runtime electron import and remains unit-testable under plain node.

import { z } from 'zod'
import { capabilityEnabled } from './capabilityRegistry'
import { applyTaskMutation } from '../agent/todo/state-reducer'
import {
  getTodoState,
  setTodoState,
  emitTodoSnapshot,
  getCurrentTodoSessionId,
} from '../agent/todo/todoStore'
import type { Task, TaskState, TaskMutationParams } from '../agent/todo/types'

type IpcMain = import('electron').IpcMain

// ── Result types (mirrors memoryIpc) ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

/** Fail-closed todo capability gate. */
export function todoGateAllows(dataRoot: string | undefined): boolean {
  return capabilityEnabled(dataRoot, 'todo')
}

// ── Explicit sessionId extraction (optional per-session todo dock) ──
// Returns:
//   null     → no sessionId key present (caller falls back to active session)
//   'invalid' → key present but fails validation
//   string   → valid explicit sessionId
const SESSION_ID_RE = /^[^/\\\x00-\x1f]{1,200}$/
export function explicitTodoSessionId(params: unknown): string | null | 'invalid' {
  if (params == null || typeof params !== 'object') return null
  const obj = params as Record<string, unknown>
  if (!('sessionId' in obj)) return null
  const v = obj.sessionId
  if (typeof v !== 'string' || !SESSION_ID_RE.test(v)) return 'invalid'
  return v
}

// Resolve the session to target: explicit param wins; absent → injected resolver
// (defaults to the active ALS/panel session). Exposed for selfcheck.
export function resolveTodoSessionId(
  params: unknown,
  resolver: () => string | null = resolveActiveTodoSessionId,
): string | null | 'invalid' {
  const explicit = explicitTodoSessionId(params)
  if (explicit !== null) return explicit
  return resolver()
}

// ── Store interface: one real impl; mock in selfcheck ──
export interface TodoStore {
  get(sessionId: string): TaskState
  set(sessionId: string, state: TaskState): void
  emit(sessionId: string): void
}

const realTodoStore: TodoStore = {
  get: (sessionId) => getTodoState(sessionId),
  set: (sessionId, state) => setTodoState(sessionId, state),
  emit: (sessionId) => emitTodoSnapshot(sessionId),
}

/** Resolve the active todo session — mirrors the host todo panel source. */
export function resolveActiveTodoSessionId(): string | null {
  return getCurrentTodoSessionId()
}

// ── Zod schemas ──
const AddSchema = z.object({
  subject: z.string().min(1).max(2000),
  description: z.string().max(8000).optional(),
  activeForm: z.string().max(200).optional(),
  blockedBy: z.array(z.number().int()).max(256).optional(),
  owner: z.string().max(200).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

const UpdateSchema = z.object({
  id: z.number().int(),
  subject: z.string().min(1).max(2000).optional(),
  description: z.string().max(8000).optional(),
  activeForm: z.string().max(200).optional(),
  status: z.enum(['pending', 'in_progress', 'completed', 'deleted']).optional(),
  owner: z.string().max(200).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  addBlockedBy: z.array(z.number().int()).max(256).optional(),
  removeBlockedBy: z.array(z.number().int()).max(256).optional(),
})

const RemoveSchema = z.object({ id: z.number().int() })

const ListSchema = z.object({
  includeDeleted: z.boolean().optional(),
  status: z.enum(['pending', 'in_progress', 'completed', 'deleted']).optional(),
})

// ── CRUD ops (pure; store injected for testability) ──
export function todoListOp(
  store: TodoStore,
  sessionId: string,
  params: unknown,
): Result<{ tasks: Task[]; nextId: number }> {
  const parsed = ListSchema.safeParse(params ?? {})
  if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID')
  const state = store.get(sessionId)
  let tasks = state.tasks
  if (parsed.data.status !== undefined) {
    tasks = tasks.filter((t) => t.status === parsed.data.status)
  }
  if (!parsed.data.includeDeleted) {
    tasks = tasks.filter((t) => t.status !== 'deleted')
  }
  return success({ tasks, nextId: state.nextId })
}

export function todoAddOp(
  store: TodoStore,
  sessionId: string,
  params: unknown,
): Result<{ task: Task }> {
  const parsed = AddSchema.safeParse(params)
  if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID')
  const state = store.get(sessionId)
  const result = applyTaskMutation(state, 'create', parsed.data as TaskMutationParams)
  if (result.op.kind === 'error') return failure(result.op.message, 'E_BAD_ARG')
  store.set(sessionId, result.state)
  store.emit(sessionId)
  const op = result.op as { taskId: number }
  const task = result.state.tasks.find((t) => t.id === op.taskId)
  if (!task) return failure('internal: created task not found', 'E_BAD_ARG')
  return success({ task })
}

export function todoUpdateOp(
  store: TodoStore,
  sessionId: string,
  params: unknown,
): Result<{ task: Task }> {
  const parsed = UpdateSchema.safeParse(params)
  if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID')
  const state = store.get(sessionId)
  const result = applyTaskMutation(state, 'update', parsed.data as TaskMutationParams)
  if (result.op.kind === 'error') return failure(result.op.message, 'E_BAD_ARG')
  store.set(sessionId, result.state)
  store.emit(sessionId)
  const op = result.op as { id: number }
  const task = result.state.tasks.find((t) => t.id === op.id)
  if (!task) return failure('internal: updated task not found', 'E_BAD_ARG')
  return success({ task })
}

export function todoRemoveOp(
  store: TodoStore,
  sessionId: string,
  params: unknown,
): Result<{ id: number }> {
  const parsed = RemoveSchema.safeParse(params)
  if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID')
  const state = store.get(sessionId)
  const result = applyTaskMutation(state, 'delete', parsed.data as TaskMutationParams)
  if (result.op.kind === 'error') return failure(result.op.message, 'E_BAD_ARG')
  store.set(sessionId, result.state)
  store.emit(sessionId)
  return success({ id: parsed.data.id })
}

function denyDisabled(): Err {
  return failure('todo capability disabled', 'E_TODO_DISABLED')
}

function denyNoSession(): Err {
  return failure('no active todo session', 'E_TODO_NO_SESSION')
}

export function registerTodoIpc(dataRoot: string, ipcMain: IpcMain): void {
  const withTodoSession = <T>(
    params: unknown,
    fn: (sessionId: string) => Result<T>,
  ): Result<T> => {
    if (!todoGateAllows(dataRoot)) return denyDisabled()
    const sid = resolveTodoSessionId(params)
    if (sid === 'invalid') return failure('invalid sessionId', 'E_INVALID')
    if (!sid) return denyNoSession()
    return fn(sid)
  }

  ipcMain.handle('pluginTodo:list', (_e, params: unknown): Result<{ tasks: Task[]; nextId: number }> =>
    withTodoSession(params, (sid) => todoListOp(realTodoStore, sid, params)),
  )

  ipcMain.handle('pluginTodo:add', (_e, params: unknown): Result<{ task: Task }> =>
    withTodoSession(params, (sid) => todoAddOp(realTodoStore, sid, params)),
  )

  ipcMain.handle('pluginTodo:update', (_e, params: unknown): Result<{ task: Task }> =>
    withTodoSession(params, (sid) => todoUpdateOp(realTodoStore, sid, params)),
  )

  ipcMain.handle('pluginTodo:remove', (_e, params: unknown): Result<{ id: number }> =>
    withTodoSession(params, (sid) => todoRemoveOp(realTodoStore, sid, params)),
  )
}
