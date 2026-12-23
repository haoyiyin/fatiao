// todo/reducer.ts — port of the pack's state-reducer.js (vendored/adapted from
// @juicesharp/rpiv-todo@2.4.0). Behaviour is byte-for-byte the same: same
// transitions, same error strings, same op shapes.

import type {
  Task,
  TaskMutationParams,
  TaskMutationResult,
  TaskOp,
  TaskState,
  TaskStatus,
} from './types'

export const EMPTY_STATE: TaskState = { tasks: [], nextId: 1 }

const VALID_TRANSITIONS: Record<TaskStatus, Set<TaskStatus>> = {
  pending: new Set(['in_progress', 'completed', 'deleted']),
  in_progress: new Set(['pending', 'completed', 'deleted']),
  completed: new Set(['deleted']),
  deleted: new Set(),
}

function isTransitionValid(from: TaskStatus, to: TaskStatus): boolean {
  if (from === to) return true
  return VALID_TRANSITIONS[from].has(to)
}

function detectCycle(taskList: Task[], taskId: number, newBlockedBy: number[]): boolean {
  const edges = new Map<number, number[]>()
  for (const t of taskList) {
    if (t.id === taskId) {
      edges.set(t.id, [...newBlockedBy])
    } else {
      edges.set(t.id, t.blockedBy ? [...t.blockedBy] : [])
    }
  }

  const visiting = new Set<number>()
  const visited = new Set<number>()
  const hasCycleFrom = (node: number): boolean => {
    if (visiting.has(node)) return true
    if (visited.has(node)) return false
    visiting.add(node)
    for (const nb of edges.get(node) ?? []) {
      if (hasCycleFrom(nb)) return true
    }
    visiting.delete(node)
    visited.add(node)
    return false
  }

  for (const node of edges.keys()) {
    if (hasCycleFrom(node)) return true
  }
  return false
}

export function deriveBlocks(taskList: Task[]): Map<number, number[]> {
  const blocks = new Map<number, number[]>()
  for (const t of taskList) {
    for (const dep of t.blockedBy ?? []) {
      const arr = blocks.get(dep) ?? []
      arr.push(t.id)
      blocks.set(dep, arr)
    }
  }
  return blocks
}

function errorResult(state: TaskState, message: string): TaskMutationResult {
  return { state, op: { kind: 'error', message } }
}

function sameNumberList(a?: number[], b?: number[]): boolean {
  const x = a ?? []
  const y = b ?? []
  return x.length === y.length && x.every((v, i) => v === y[i])
}

function sameRecord(a?: Record<string, unknown>, b?: Record<string, unknown>): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

function taskChanged(before: Task, after: Task): boolean {
  return (
    before.subject !== after.subject ||
    before.status !== after.status ||
    before.description !== after.description ||
    before.activeForm !== after.activeForm ||
    before.owner !== after.owner ||
    !sameNumberList(before.blockedBy, after.blockedBy) ||
    !sameRecord(before.metadata, after.metadata)
  )
}

export function applyTaskMutation(
  state: TaskState,
  action: string,
  params: TaskMutationParams,
): TaskMutationResult {
  const p = (params ?? {}) as TaskMutationParams
  switch (action) {
    case 'create': {
      if (!p.subject?.trim()) {
        return errorResult(state, 'subject required for create')
      }
      if (p.blockedBy?.length) {
        for (const dep of p.blockedBy) {
          const depTask = state.tasks.find((t) => t.id === dep)
          if (!depTask) return errorResult(state, `blockedBy: #${dep} not found`)
          if (depTask.status === 'deleted') return errorResult(state, `blockedBy: #${dep} is deleted`)
        }
      }
      const newTask: Task = {
        id: state.nextId,
        subject: p.subject,
        status: 'pending',
      }
      if (p.description) newTask.description = p.description
      if (p.activeForm) newTask.activeForm = p.activeForm
      if (p.blockedBy?.length) newTask.blockedBy = [...p.blockedBy]
      if (p.owner) newTask.owner = p.owner
      if (p.metadata) newTask.metadata = { ...p.metadata }

      const newTasks = [...state.tasks, newTask]
      return {
        state: { tasks: newTasks, nextId: state.nextId + 1 },
        op: { kind: 'create', taskId: newTask.id },
      }
    }

    case 'update': {
      if (p.id === undefined) return errorResult(state, 'id required for update')
      const idx = state.tasks.findIndex((t) => t.id === p.id)
      if (idx === -1) return errorResult(state, `#${p.id} not found`)
      const current = state.tasks[idx]

      const hasMutation =
        p.subject !== undefined ||
        p.description !== undefined ||
        p.activeForm !== undefined ||
        p.status !== undefined ||
        p.owner !== undefined ||
        p.metadata !== undefined ||
        (p.addBlockedBy && p.addBlockedBy.length > 0) ||
        (p.removeBlockedBy && p.removeBlockedBy.length > 0)
      if (!hasMutation) {
        return errorResult(
          state,
          'update requires at least one mutable field: subject, description, activeForm, status, owner, metadata, addBlockedBy, or removeBlockedBy',
        )
      }

      let newStatus: TaskStatus = current.status
      if (p.status !== undefined) {
        if (!isTransitionValid(current.status, p.status)) {
          return errorResult(state, `illegal transition ${current.status} → ${p.status}`)
        }
        newStatus = p.status
      }

      let newBlockedBy = current.blockedBy ? [...current.blockedBy] : []
      if (p.removeBlockedBy?.length) {
        const toRemove = new Set(p.removeBlockedBy)
        newBlockedBy = newBlockedBy.filter((dep) => !toRemove.has(dep))
      }
      if (p.addBlockedBy?.length) {
        for (const dep of p.addBlockedBy) {
          if (dep === current.id) {
            return errorResult(state, `cannot block #${current.id} on itself`)
          }
          const depTask = state.tasks.find((t) => t.id === dep)
          if (!depTask) return errorResult(state, `addBlockedBy: #${dep} not found`)
          if (depTask.status === 'deleted') return errorResult(state, `addBlockedBy: #${dep} is deleted`)
          if (!newBlockedBy.includes(dep)) newBlockedBy.push(dep)
        }
        if (detectCycle(state.tasks, current.id, newBlockedBy)) {
          return errorResult(state, 'addBlockedBy would create a cycle in the blockedBy graph')
        }
      }

      let newMetadata: Record<string, unknown> | undefined = current.metadata
      if (p.metadata !== undefined) {
        const merged: Record<string, unknown> = { ...(current.metadata ?? {}) }
        for (const [k, v] of Object.entries(p.metadata)) {
          if (v === null) delete merged[k]
          else merged[k] = v
        }
        newMetadata = Object.keys(merged).length ? merged : undefined
      }

      const updated: Task = { ...current, status: newStatus }
      if (p.subject !== undefined) updated.subject = p.subject
      if (p.description !== undefined) updated.description = p.description
      if (p.activeForm !== undefined) updated.activeForm = p.activeForm
      if (p.owner !== undefined) updated.owner = p.owner
      if (newBlockedBy.length) updated.blockedBy = newBlockedBy
      else delete updated.blockedBy
      if (newMetadata === undefined) delete updated.metadata
      else updated.metadata = newMetadata

      const newTasks = [...state.tasks]
      newTasks[idx] = updated
      return {
        state: { tasks: newTasks, nextId: state.nextId },
        op: {
          kind: 'update',
          id: updated.id,
          fromStatus: current.status,
          toStatus: newStatus,
          changed: taskChanged(current, updated),
        },
      }
    }

    case 'list': {
      return {
        state,
        op: {
          kind: 'list',
          includeDeleted: p.includeDeleted === true,
          ...(p.status !== undefined ? { statusFilter: p.status } : {}),
        },
      }
    }

    case 'get': {
      if (p.id === undefined) return errorResult(state, 'id required for get')
      const task = state.tasks.find((t) => t.id === p.id)
      if (!task) return errorResult(state, `#${p.id} not found`)
      return { state, op: { kind: 'get', task } }
    }

    case 'delete': {
      if (p.id === undefined) return errorResult(state, 'id required for delete')
      const idx = state.tasks.findIndex((t) => t.id === p.id)
      if (idx === -1) return errorResult(state, `#${p.id} not found`)
      const current = state.tasks[idx]
      if (current.status === 'deleted') return errorResult(state, `#${current.id} is already deleted`)
      const updated: Task = { ...current, status: 'deleted' }
      const newTasks = [...state.tasks]
      newTasks[idx] = updated
      return {
        state: { tasks: newTasks, nextId: state.nextId },
        op: { kind: 'delete', id: updated.id, subject: updated.subject },
      }
    }

    case 'clear': {
      const count = state.tasks.length
      return {
        state: { tasks: [], nextId: 1 },
        op: { kind: 'clear', count },
      }
    }

    default:
      return errorResult(state, `unknown action: ${action}`)
  }
}
