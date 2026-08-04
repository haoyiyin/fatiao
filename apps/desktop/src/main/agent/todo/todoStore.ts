// vendored/adapted from @juicesharp/rpiv-todo@2.4.0 — pure logic only; no pi-tui
import { AsyncLocalStorage } from 'node:async_hooks'
import type { AgentEvent } from '../types'
import type { TaskState } from './types'
import { EMPTY_STATE } from './types'

type RunCtx = {
  sessionId: string
  runId: string
  emit: (e: AgentEvent) => void
}

const states = new Map<string, TaskState>()
const contexts = new Map<string, RunCtx>()
const als = new AsyncLocalStorage<RunCtx>()

export function beginTodoRunContext(
  sessionId: string,
  runId: string,
  emit: (e: AgentEvent) => void,
): void {
  contexts.set(sessionId, { sessionId, runId, emit })
}

/** Run fn under ALS so concurrent host sessions don't clobber getCurrentTodoSessionId. */
export function runWithTodoContext<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const ctx = contexts.get(sessionId)
  if (!ctx) return fn()
  return als.run(ctx, fn)
}

export function endTodoRunContext(sessionId: string): void {
  contexts.delete(sessionId)
}

export function getCurrentTodoSessionId(): string | null {
  const fromAls = als.getStore()?.sessionId
  if (fromAls) return fromAls
  // single-context fallback (worker / non-wrapped paths)
  if (contexts.size === 1) {
    return contexts.keys().next().value ?? null
  }
  return null
}

export function getTodoState(sessionId: string): TaskState {
  return states.get(sessionId) ?? { ...EMPTY_STATE, tasks: [...EMPTY_STATE.tasks] }
}

export function setTodoState(sessionId: string, state: TaskState): void {
  states.set(sessionId, state)
}

export function clearTodoSession(sessionId: string): void {
  states.delete(sessionId)
  contexts.delete(sessionId)
}

export function emitTodoSnapshot(sessionId: string): void {
  const ctx = contexts.get(sessionId)
  if (!ctx) return
  const state = states.get(sessionId)
  if (!state) return

  const tasks = state.tasks
    .filter((t) => t.status !== 'deleted')
    .map((t) => ({
      id: t.id,
      subject: t.subject,
      status: t.status as 'pending' | 'in_progress' | 'completed',
      ...(t.activeForm ? { activeForm: t.activeForm } : {}),
      ...(t.blockedBy?.length ? { blockedBy: t.blockedBy } : {}),
    }))

  ctx.emit({
    sessionId: ctx.sessionId,
    runId: ctx.runId,
    kind: 'todo',
    ts: Date.now(),
    tasks,
    nextId: state.nextId,
  })
}
