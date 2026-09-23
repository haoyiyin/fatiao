// todo/backend.js — pack backend services for the todo dock UI.
//
// Plain ESM. Ports the four host IPC ops (src/main/pluginHost/todoIpc.ts —
// pluginTodo:list/add/update/remove) onto the pack's own session store; the
// renderer reaches them through PORT A (`ctx.host.call` → plugins:call →
// registerService). Failure = throw (the IPC layer turns it into {ok:false}),
// so the UI's catch/refresh behaviour is unchanged.
//
// Session: the dock always passes the occupant sessionId. The host's
// "active session" fallback does not exist in a pack backend (no agent ALS
// here), so a missing sessionId fails closed with the host's own wording.

import {
  readState,
  setState,
  persistState,
  emitSnapshot,
  withStateLock,
} from './todo-store.js'
import { applyTaskMutation } from './state-reducer.js'

const SESSION_ID_RE = /^[^/\\\x00-\x1f]{1,200}$/
const STATUSES = ['pending', 'in_progress', 'completed', 'deleted']

function requireSessionId(params) {
  const raw = params && typeof params === 'object' ? params.sessionId : undefined
  if (raw === undefined) throw new Error('no active todo session')
  if (typeof raw !== 'string' || !SESSION_ID_RE.test(raw)) {
    throw new Error('invalid sessionId')
  }
  return raw
}

function requireObject(params) {
  if (params === undefined || params === null) return {}
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('params must be an object')
  }
  return params
}

function checkString(value, path, max) {
  if (typeof value !== 'string') throw new Error(`${path}: must be a string`)
  if (value.length > max) throw new Error(`${path}: too long (max ${max})`)
}

function checkIdList(value, path) {
  if (!Array.isArray(value) || value.some((n) => !Number.isInteger(n))) {
    throw new Error(`${path}: must be an array of integers`)
  }
  if (value.length > 256) throw new Error(`${path}: too many entries (max 256)`)
}

function checkStatus(value) {
  if (!STATUSES.includes(value)) throw new Error('status: invalid status')
}

function checkMetadata(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('metadata: must be an object')
  }
}

// ── ops (same shapes as todoIpc's exported ops) ──

export async function todoListOp(hapi, params) {
  const sessionId = requireSessionId(params)
  const p = requireObject(params)
  if (p.includeDeleted !== undefined && typeof p.includeDeleted !== 'boolean') {
    throw new Error('includeDeleted: must be a boolean')
  }
  if (p.status !== undefined) checkStatus(p.status)

  const state = await readState(sessionId, hapi)
  let tasks = state.tasks
  if (p.status !== undefined) tasks = tasks.filter((t) => t.status === p.status)
  if (!p.includeDeleted) tasks = tasks.filter((t) => t.status !== 'deleted')
  return { tasks, nextId: state.nextId }
}

export async function todoAddOp(hapi, params) {
  const sessionId = requireSessionId(params)
  const p = requireObject(params)
  if (typeof p.subject !== 'string' || p.subject.length < 1 || p.subject.length > 2000) {
    throw new Error('subject: must be a non-empty string (max 2000)')
  }
  if (p.description !== undefined) checkString(p.description, 'description', 8000)
  if (p.activeForm !== undefined) checkString(p.activeForm, 'activeForm', 200)
  if (p.owner !== undefined) checkString(p.owner, 'owner', 200)
  if (p.blockedBy !== undefined) checkIdList(p.blockedBy, 'blockedBy')
  if (p.metadata !== undefined) checkMetadata(p.metadata)

  // read-modify-write under the seat lock (the model tool lives in another process)
  const result = await withStateLock(sessionId, hapi, async () => {
    const state = await readState(sessionId, hapi)
    const r = applyTaskMutation(state, 'create', p)
    if (r.op.kind === 'error') throw new Error(r.op.message)
    setState(sessionId, r.state)
    await persistState(sessionId, r.state, hapi)
    return r
  })
  emitSnapshot(sessionId)
  const task = result.state.tasks.find((t) => t.id === result.op.taskId)
  if (!task) throw new Error('internal: created task not found')
  return { task }
}

export async function todoUpdateOp(hapi, params) {
  const sessionId = requireSessionId(params)
  const p = requireObject(params)
  if (!Number.isInteger(p.id)) throw new Error('id: must be an integer')
  if (p.subject !== undefined && (typeof p.subject !== 'string' || p.subject.length < 1 || p.subject.length > 2000)) {
    throw new Error('subject: must be a non-empty string (max 2000)')
  }
  if (p.description !== undefined) checkString(p.description, 'description', 8000)
  if (p.activeForm !== undefined) checkString(p.activeForm, 'activeForm', 200)
  if (p.owner !== undefined) checkString(p.owner, 'owner', 200)
  if (p.status !== undefined) checkStatus(p.status)
  if (p.metadata !== undefined) checkMetadata(p.metadata)
  if (p.addBlockedBy !== undefined) checkIdList(p.addBlockedBy, 'addBlockedBy')
  if (p.removeBlockedBy !== undefined) checkIdList(p.removeBlockedBy, 'removeBlockedBy')

  const result = await withStateLock(sessionId, hapi, async () => {
    const state = await readState(sessionId, hapi)
    const r = applyTaskMutation(state, 'update', p)
    if (r.op.kind === 'error') throw new Error(r.op.message)
    setState(sessionId, r.state)
    await persistState(sessionId, r.state, hapi)
    return r
  })
  emitSnapshot(sessionId)
  const task = result.state.tasks.find((t) => t.id === result.op.id)
  if (!task) throw new Error('internal: updated task not found')
  return { task }
}

export async function todoRemoveOp(hapi, params) {
  const sessionId = requireSessionId(params)
  const p = requireObject(params)
  if (!Number.isInteger(p.id)) throw new Error('id: must be an integer')

  await withStateLock(sessionId, hapi, async () => {
    const state = await readState(sessionId, hapi)
    const result = applyTaskMutation(state, 'delete', p)
    if (result.op.kind === 'error') throw new Error(result.op.message)
    setState(sessionId, result.state)
    await persistState(sessionId, result.state, hapi)
  })
  emitSnapshot(sessionId)
  return { id: p.id }
}

/** Registers every service the todo UI half calls via ctx.host.call. */
export function register(bridge) {
  const hapi = { hostCall: (name, args) => bridge.host.call(name, args) }
  bridge.registerService('todoList', (args) => todoListOp(hapi, args))
  bridge.registerService('todoAdd', (args) => todoAddOp(hapi, args))
  bridge.registerService('todoUpdate', (args) => todoUpdateOp(hapi, args))
  bridge.registerService('todoRemove', (args) => todoRemoveOp(hapi, args))
}
