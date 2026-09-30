// todo/backend.js — pack backend for the todo dock UI + the native `todo` tool.
//
// Plain ESM. Two halves on one bridge:
//
//   1) UI half (PORT A): ports the four host IPC ops
//      (src/main/pluginHost/todoIpc.ts — pluginTodo:list/add/update/remove) onto
//      the pack's own session store; the renderer reaches them through
//      `ctx.host.call` → plugins:call → registerService. Failure = throw (the
//      IPC layer turns it into {ok:false}), so the UI's catch/refresh behaviour
//      is unchanged.
//   2) Model half (agent-seat tool): `registerTool('todo', (args, toolCtx) => ...)`
//      declared in tools.json (name=todo, kind=native, seat=agent). The tool
//      executes in the agent's seat (main for inproc runs, the sandbox worker for
//      sandbox runs) with a live run ctx; `toolCtx.sessionId` is the session the
//      op applies to. `executeTodo` is the port of the old extension executor
//      (state-reducer/response-envelope unchanged) — the description/schema/
//      prompt fields now live in tools.json, not here.
//
// Session: the UI half always passes the occupant sessionId. A missing sessionId
// in the UI half fails closed with the host's own wording; the tool half
// reproduces the host's exact "no active run context" envelope when there is no
// run.

import { applyTaskMutation } from './state-reducer.js'
import { buildToolResult } from './response-envelope.js'
import {
  readState,
  setState,
  persistState,
  emitSnapshot,
  withStateLock,
} from './todo-store.js'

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

/** The hapi surface todo-store takes: { hostCall, log, emit }. `log` is the
 * worker bridge's log port; the main bridge has none, so fall back to
 * console.warn inside the store (todo-store checks typeof before calling). */
function storePorts(ctx) {
  return {
    hostCall: (name, args) => ctx.host.call(name, args),
    log: typeof ctx.log === 'function' ? (message) => ctx.log(message) : undefined,
    emit: (event) => ctx.emitAgentEvent(event),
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
  emitSnapshot(sessionId, hapi)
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
  emitSnapshot(sessionId, hapi)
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
  emitSnapshot(sessionId, hapi)
  return { id: p.id }
}

// ── model-facing tool executor (moved from extension.js) ──

/**
 * Runs one todo operation against the session store. `toolCtx.sessionId` is the
 * live run's session; null means "no live run context" and reproduces the host's
 * exact failure envelope.
 */
export async function executeTodo(params, ctx, toolCtx) {
  const action = params ? params.action : undefined
  const sessionId = toolCtx ? toolCtx.sessionId : null
  if (!sessionId) {
    return 'Error: no active run context for todo'
  }
  const hapi = storePorts(ctx)
  // The whole read-modify-write runs under the session lock: the worker seat
  // and the main-process backend are separate processes over one file.
  const result = await withStateLock(sessionId, hapi, async () => {
    const prev = await readState(sessionId, hapi)
    const r = applyTaskMutation(prev, action, params)
    setState(sessionId, r.state)
    await persistState(sessionId, r.state, hapi)
    return r
  })
  emitSnapshot(sessionId, hapi)
  // Agent-seat bridges wrap plain values; returning the old pi-shaped result
  // here would JSON-encode its {content,details} as visible tool text.
  return buildToolResult(action, params, result.state, result.op).content[0].text
}

/** Registers every service/tool the pack exposes on the bridge. */
export function register(bridge) {
  bridge.registerService('todoList', (args) => todoListOp(storePorts(bridge), args))
  bridge.registerService('todoAdd', (args) => todoAddOp(storePorts(bridge), args))
  bridge.registerService('todoUpdate', (args) => todoUpdateOp(storePorts(bridge), args))
  bridge.registerService('todoRemove', (args) => todoRemoveOp(storePorts(bridge), args))

  bridge.registerTool('todo', (args, toolCtx) => executeTodo(args, bridge, toolCtx))
}
