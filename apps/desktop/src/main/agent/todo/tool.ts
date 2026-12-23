// todo/tool.ts — host-owned todo tool, UI ops, IPC handlers and pi extension
// (port of the pack's backend.js, issue #117).

import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { applyTaskMutation } from './reducer'
import { buildToolResult } from './envelope'
import {
  readState,
  setState,
  persistState,
  emitSnapshot,
  withStateLock,
  type TodoStoreApi,
} from './store'
import type { TaskMutationParams } from './types'
import { ensureSessionDir as ensureHostSessionDir } from '../../session/store'
import { getCurrentAgentSessionId } from '../runContext'
import { isTrustedSenderForEvent } from '../../ipcSender'

export const TODO_TOOL_NAME = 'todo'

export const TODO_TOOL_DESCRIPTION =
  'Manage a task list for tracking multi-step progress. Actions: create, update, list, get, delete, clear. Status: pending → in_progress → completed, plus deleted tombstone. Use as the default workflow for multi-step tasks: break the task into steps first, mark one in_progress at a time, complete it immediately when done.'

export const TODO_PROMPT_SNIPPET = 'Manage a task list to track multi-step progress'

export const TODO_PROMPT_GUIDELINES: string[] = [
  'Use `todo` for complex work with 3+ steps, when the user gives you a list of tasks, or immediately after receiving new instructions to capture requirements. Skip it for single trivial tasks and purely conversational requests.',
  'When starting any task, mark it in_progress BEFORE beginning work. Mark it completed IMMEDIATELY when done — never batch completions. Exactly one task should be in_progress at a time.',
  'Never mark a task completed if tests are failing, the implementation is partial, or you hit unresolved errors — keep it in_progress and create a new task for the blocker instead.',
  'Task status is a 4-state machine: pending → in_progress → completed, plus deleted as a tombstone. Pass activeForm (present-continuous label, e.g. \'researching existing tool\') when marking in_progress.',
  'To change a task\'s status, call update with the task id and the target status, e.g. {"action":"update","id":3,"status":"completed"} or {"action":"update","id":3,"status":"in_progress","activeForm":"writing tests"}. status is the field that changes the task; an update without a mutable field (status or another) is rejected.',
  'Use blockedBy to express dependencies (A is blocked by B). On create, pass blockedBy as the initial set. On update, use addBlockedBy / removeBlockedBy (additive merge — do not resend the full array). Cycles are rejected.',
  'list hides tombstoned (deleted) tasks by default; pass includeDeleted:true to see them. Pass status to filter by a single status.',
  'Subject must be short and imperative (e.g. \'Research existing tool\'); description is for long-form detail. activeForm is a present-continuous label shown while in_progress.',
]

export const TODO_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['create', 'update', 'list', 'get', 'delete', 'clear'],
    },
    subject: { type: 'string', description: 'Task subject line (required for create)' },
    description: { type: 'string', description: 'Long-form task description' },
    activeForm: {
      type: 'string',
      description:
        "Present-continuous spinner label shown while status is in_progress (e.g. 'writing tests')",
    },
    status: {
      type: 'string',
      enum: ['pending', 'in_progress', 'completed', 'deleted'],
    },
    blockedBy: {
      type: 'array',
      items: { type: 'number' },
      description: 'Initial blockedBy ids (create only)',
    },
    addBlockedBy: {
      type: 'array',
      items: { type: 'number' },
      description: 'Task ids to add to blockedBy (update only, additive merge)',
    },
    removeBlockedBy: {
      type: 'array',
      items: { type: 'number' },
      description: 'Task ids to remove from blockedBy (update only, additive merge)',
    },
    owner: { type: 'string', description: 'Agent/owner assigned to this task' },
    metadata: {
      type: 'object',
      additionalProperties: true,
      description:
        'Arbitrary metadata; pass null value for a key to delete that key on update',
    },
    id: { type: 'number', description: 'Task id (required for update, get, delete)' },
    includeDeleted: {
      type: 'boolean',
      description:
        'If true, list action returns deleted (tombstoned) tasks as well. Default: false.',
    },
  },
  required: ['action'],
}

const SESSION_ID_RE = /^[^/\\\x00-\x1f]{1,200}$/
const STATUSES = ['pending', 'in_progress', 'completed', 'deleted']

function requireSessionId(params: unknown): string {
  const raw = params && typeof params === 'object' ? (params as Record<string, unknown>).sessionId : undefined
  if (raw === undefined) throw new Error('no active todo session')
  if (typeof raw !== 'string' || !SESSION_ID_RE.test(raw)) {
    throw new Error('invalid sessionId')
  }
  return raw
}

function requireObject(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {}
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('params must be an object')
  }
  return params as Record<string, unknown>
}

function checkString(value: unknown, path: string, max: number): void {
  if (typeof value !== 'string') throw new Error(`${path}: must be a string`)
  if (value.length > max) throw new Error(`${path}: too long (max ${max})`)
}

function checkIdList(value: unknown, path: string): void {
  if (!Array.isArray(value) || value.some((n) => !Number.isInteger(n))) {
    throw new Error(`${path}: must be an array of integers`)
  }
  if (value.length > 256) throw new Error(`${path}: too many entries (max 256)`)
}

function checkStatus(value: unknown): void {
  if (!STATUSES.includes(value as string)) throw new Error('status: invalid status')
}

function checkMetadata(value: unknown): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('metadata: must be an object')
  }
}

function isHapi(v: unknown): v is TodoStoreApi {
  return Boolean(
    v &&
      typeof v === 'object' &&
      (typeof (v as TodoStoreApi).hostCall === 'function' ||
        typeof (v as TodoStoreApi).ensureSessionDir === 'function'),
  )
}

function normalizeOpsArgs(
  a: unknown,
  b: unknown,
): { hapi: TodoStoreApi; params: Record<string, unknown> } {
  if (isHapi(a)) return { hapi: a, params: requireObject(b) }
  if (isHapi(b)) return { hapi: b, params: requireObject(a) }
  throw new Error('todo op requires a store api')
}

export async function todoListOp(
  hapiOrParams: TodoStoreApi | Record<string, unknown>,
  paramsOrHapi?: Record<string, unknown> | TodoStoreApi,
): Promise<{ tasks: import('./types').Task[]; nextId: number }> {
  const { hapi, params } = normalizeOpsArgs(hapiOrParams, paramsOrHapi)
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

export async function todoAddOp(
  hapiOrParams: TodoStoreApi | Record<string, unknown>,
  paramsOrHapi?: Record<string, unknown> | TodoStoreApi,
): Promise<{ task: import('./types').Task }> {
  const { hapi, params } = normalizeOpsArgs(hapiOrParams, paramsOrHapi)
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

  const result = await withStateLock(sessionId, hapi, async () => {
    const state = await readState(sessionId, hapi)
    const r = applyTaskMutation(state, 'create', p as TaskMutationParams)
    if (r.op.kind === 'error') throw new Error(r.op.message)
    setState(sessionId, r.state)
    await persistState(sessionId, r.state, hapi)
    return r
  })
  emitSnapshot(sessionId, hapi)
  const task = result.state.tasks.find((t) => t.id === (result.op as { taskId: number }).taskId)
  if (!task) throw new Error('internal: created task not found')
  return { task }
}

export async function todoUpdateOp(
  hapiOrParams: TodoStoreApi | Record<string, unknown>,
  paramsOrHapi?: Record<string, unknown> | TodoStoreApi,
): Promise<{ task: import('./types').Task }> {
  const { hapi, params } = normalizeOpsArgs(hapiOrParams, paramsOrHapi)
  const sessionId = requireSessionId(params)
  const p = requireObject(params)
  if (!Number.isInteger(p.id)) throw new Error('id: must be an integer')
  if (
    p.subject !== undefined &&
    (typeof p.subject !== 'string' || p.subject.length < 1 || p.subject.length > 2000)
  ) {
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
    const r = applyTaskMutation(state, 'update', p as TaskMutationParams)
    if (r.op.kind === 'error') throw new Error(r.op.message)
    setState(sessionId, r.state)
    await persistState(sessionId, r.state, hapi)
    return r
  })
  emitSnapshot(sessionId, hapi)
  const id = (result.op as { id: number }).id
  const task = result.state.tasks.find((t) => t.id === id)
  if (!task) throw new Error('internal: updated task not found')
  return { task }
}

export async function todoRemoveOp(
  hapiOrParams: TodoStoreApi | Record<string, unknown>,
  paramsOrHapi?: Record<string, unknown> | TodoStoreApi,
): Promise<{ id: number }> {
  const { hapi, params } = normalizeOpsArgs(hapiOrParams, paramsOrHapi)
  const sessionId = requireSessionId(params)
  const p = requireObject(params)
  if (!Number.isInteger(p.id)) throw new Error('id: must be an integer')

  await withStateLock(sessionId, hapi, async () => {
    const state = await readState(sessionId, hapi)
    const result = applyTaskMutation(state, 'delete', p as TaskMutationParams)
    if (result.op.kind === 'error') throw new Error(result.op.message)
    setState(sessionId, result.state)
    await persistState(sessionId, result.state, hapi)
  })
  emitSnapshot(sessionId, hapi)
  return { id: p.id as number }
}

function storePortsFromCtx(ctx: unknown): TodoStoreApi {
  if (!ctx || typeof ctx !== 'object') return createHostTodoApi(process.env['FATIAO_DATA_ROOT'] ?? '')
  const c = ctx as Record<string, unknown>
  const api: TodoStoreApi = {}
  if (typeof c.hostCall === 'function') {
    api.hostCall = (name, args) => (c.hostCall as (n: string, a: unknown) => unknown)(name, args)
  } else if (c.host && typeof c.host === 'object' && typeof (c.host as Record<string, unknown>).call === 'function') {
    const host = c.host as { call: (n: string, a: unknown) => unknown }
    api.hostCall = (name, args) => host.call(name, args)
  } else if (typeof c.ensureSessionDir === 'function') {
    api.ensureSessionDir = (sid) => (c.ensureSessionDir as (s: string) => unknown)(sid)
  }
  if (!api.hostCall && !api.ensureSessionDir) {
    const dataRoot = typeof c.dataRoot === 'string' ? c.dataRoot : process.env['FATIAO_DATA_ROOT'] ?? ''
    const fallback = createHostTodoApi(dataRoot)
    api.hostCall = fallback.hostCall
    api.ensureSessionDir = fallback.ensureSessionDir
  }
  if (typeof c.log === 'function') api.log = (m) => (c.log as (s: string) => void)(m)
  if (typeof c.emitAgentEvent === 'function') {
    api.emit = (e) => (c.emitAgentEvent as (ev: unknown) => void)(e)
  } else if (typeof c.emit === 'function') {
    api.emit = (e) => (c.emit as (ev: unknown) => void)(e)
  }
  return api
}

/**
 * Executes one todo tool call. Accepts the legacy bridge ctx + run toolCtx as
 * well as a host `{ sessionId, emitAgentEvent?, ... }` context.
 */
export async function executeHostTodo(
  params: TaskMutationParams & Record<string, unknown>,
  ctx?: unknown,
  toolCtx?: { sessionId?: string | null } | null,
): Promise<string> {
  const action = params ? params.action : undefined
  let sessionId: string | null | undefined
  if (toolCtx !== undefined) {
    sessionId = toolCtx?.sessionId ?? null
  } else if (ctx && typeof ctx === 'object' && 'sessionId' in (ctx as Record<string, unknown>)) {
    sessionId = (ctx as { sessionId?: string | null }).sessionId ?? null
  } else {
    sessionId = getCurrentAgentSessionId() ?? null
  }
  if (!sessionId) {
    return 'Error: no active run context for todo'
  }
  const hapi = storePortsFromCtx(ctx)
  const result = await withStateLock(sessionId, hapi, async () => {
    const prev = await readState(sessionId, hapi)
    const r = applyTaskMutation(prev, action as string, params as TaskMutationParams)
    setState(sessionId, r.state)
    await persistState(sessionId, r.state, hapi)
    return r
  })
  emitSnapshot(sessionId, hapi)
  return buildToolResult(action as string, params as TaskMutationParams, result.state, result.op).content[0].text
}

// ── Host IPC (todo:list/add/update/remove) ──

function createHostTodoApi(
  dataRoot: string,
  emitEvent?: (event: unknown) => void,
): TodoStoreApi {
  const api: TodoStoreApi = {
    hostCall: async (name, args) => {
      if (name !== 'ensureSessionDir') throw new Error(`unexpected hostCall: ${name}`)
      const a = (args ?? {}) as { sessionId?: unknown }
      const sid = typeof a.sessionId === 'string' ? a.sessionId : ''
      if (!sid || !SESSION_ID_RE.test(sid)) throw new Error('invalid sessionId')
      try {
        const r = ensureHostSessionDir(sid)
        return {
          sessionId: r.sessionId,
          absolutePath: r.absolutePath,
          relativeDir: r.relativeDir,
          createdDate: r.createdDate,
          folderName: r.folderName,
          recreated: r.recreated,
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        // Headless tests / pre-boot calls may not have initialized the session
        // index global yet; fall back to the canonical per-session folder.
        if (!dataRoot || !/not initialized/i.test(msg)) throw err
        const dir = join(dataRoot, 'sessions', sid)
        mkdirSync(dir, { recursive: true })
        return { sessionId: sid, absolutePath: dir, relativeDir: sid, createdDate: '', folderName: sid, recreated: false }
      }
    },
  }
  if (emitEvent) api.emit = emitEvent
  return api
}

type IpcRegistrar = { handle: (channel: string, listener: (...args: any[]) => unknown) => void }

const registeredIpc = new WeakSet<object>()

export type TodoIpcResult<T = unknown> = { ok: true; value: T } | { ok: false; message: string; fatiaoCode?: string }

function todoSuccess<T>(value: T): TodoIpcResult<T> {
  return { ok: true, value }
}
function todoFailure(message: string, fatiaoCode?: string): TodoIpcResult<never> {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

function resolveTodoIpcArgs(
  second?: unknown,
  third?: unknown,
): { ipc: IpcRegistrar; getWindow?: () => unknown } {
  let ipc: IpcRegistrar | undefined
  let getWindow: (() => unknown) | undefined
  for (const v of [second, third]) {
    if (!v) continue
    if (typeof v === 'function') getWindow = v as () => unknown
    else if (typeof v === 'object' && typeof (v as IpcRegistrar).handle === 'function') {
      ipc = v as IpcRegistrar
    }
  }
  if (!ipc) {
    try {
      const req = createRequire(import.meta.url)
      const mod = req('electron') as { ipcMain?: IpcRegistrar }
      if (mod && typeof mod.ipcMain?.handle === 'function') ipc = mod.ipcMain
    } catch {
      /* ignore; caller should inject a registrar under plain node */
    }
  }
  if (!ipc) throw new Error('registerTodoIpc requires an ipc registrar')
  return { ipc, getWindow }
}

/**
 * Registers trusted-sender IPC handlers `todo:list`, `todo:add`, `todo:update`,
 * `todo:remove`. Idempotent per registrar.
 */
export function registerTodoIpc(
  dataRoot: string,
  second?: IpcRegistrar | (() => unknown),
  third?: IpcRegistrar | (() => unknown),
): void {
  const { ipc, getWindow } = resolveTodoIpcArgs(second, third)
  if (registeredIpc.has(ipc)) return
  registeredIpc.add(ipc)

  const handle = async (
    op: 'list' | 'add' | 'update' | 'remove',
    event: unknown,
    payload: unknown,
  ): Promise<TodoIpcResult> => {
    if (
      !isTrustedSenderForEvent(
        event as { sender?: unknown; senderFrame?: unknown } | null | undefined,
        getWindow as (() => { webContents?: unknown } | null | undefined) | undefined,
      )
    ) {
      return todoFailure('Untrusted sender', 'E_UNTRUSTED_SENDER')
    }
    let emitEvent: ((e: unknown) => void) | undefined
    const win = getWindow?.() as { webContents?: { send?: (ch: string, ev: unknown) => void } } | undefined
    if (win?.webContents && typeof win.webContents.send === 'function') {
      emitEvent = (e) => {
        const ev = e as Record<string, unknown>
        win.webContents!.send!('agent:log', {
          ...ev,
          sessionId: (payload as { sessionId?: unknown })?.sessionId,
          runId: '',
          ts: typeof ev.ts === 'number' ? ev.ts : Date.now(),
        })
      }
    }
    const hapi = createHostTodoApi(dataRoot, emitEvent)
    try {
      if (op === 'list') return todoSuccess(await todoListOp(hapi, payload as Record<string, unknown>))
      if (op === 'add') return todoSuccess(await todoAddOp(hapi, payload as Record<string, unknown>))
      if (op === 'update') return todoSuccess(await todoUpdateOp(hapi, payload as Record<string, unknown>))
      return todoSuccess(await todoRemoveOp(hapi, payload as Record<string, unknown>))
    } catch (err) {
      return todoFailure(err instanceof Error ? err.message : String(err))
    }
  }

  ipc.handle('todo:list', (event: unknown, payload: unknown) => handle('list', event, payload))
  ipc.handle('todo:add', (event: unknown, payload: unknown) => handle('add', event, payload))
  ipc.handle('todo:update', (event: unknown, payload: unknown) => handle('update', event, payload))
  ipc.handle('todo:remove', (event: unknown, payload: unknown) => handle('remove', event, payload))
}

// ── pi extension ──

export interface HostTodoExtensionOptions {
  sessionId?: string
  dataRoot?: string
  ctx?: unknown
  emitAgentEvent?: (event: unknown) => void
  hostCall?: TodoStoreApi['hostCall']
  ensureSessionDir?: TodoStoreApi['ensureSessionDir']
}

function todoPiResult(text: string): {
  content: Array<{ type: 'text'; text: string }>
  toString(): string
} {
  return { content: [{ type: 'text' as const, text }], toString: () => text }
}

export function createHostTodoExtension(
  optsOrPi: HostTodoExtensionOptions | { registerTool?: (tool: unknown) => void } = {},
) {
  const directPi =
    optsOrPi && typeof (optsOrPi as { registerTool?: unknown }).registerTool === 'function'
      ? (optsOrPi as { registerTool: (tool: unknown) => void })
      : null
  const opts = (directPi ? {} : optsOrPi) as HostTodoExtensionOptions

  const execute = async (
    arg1: unknown,
    arg2?: unknown,
    arg3?: unknown,
    arg4?: unknown,
  ): Promise<unknown> => {
    const piStyle = typeof arg1 === 'string'
    const params = (piStyle ? arg2 : arg1) as TaskMutationParams & Record<string, unknown>
    const candidates = piStyle ? [arg3, arg4] : [arg2]
    const toolCtx = candidates.find(
      (v) =>
        v &&
        typeof v === 'object' &&
        !(v instanceof AbortSignal) &&
        ('sessionId' in (v as Record<string, unknown>) ||
          'runId' in (v as Record<string, unknown>) ||
          'cwd' in (v as Record<string, unknown>) ||
          'seat' in (v as Record<string, unknown>)),
    ) as { sessionId?: string | null } | undefined
    const ctx = {
      ...opts,
      ...(opts.ctx && typeof opts.ctx === 'object' ? (opts.ctx as Record<string, unknown>) : {}),
    }
    const sid =
      toolCtx && typeof toolCtx === 'object' && 'sessionId' in toolCtx
        ? toolCtx.sessionId
        : opts.sessionId ?? getCurrentAgentSessionId() ?? null
    const text = await executeHostTodo(params, ctx, { sessionId: sid ?? null })
    return piStyle ? todoPiResult(text) : text
  }

  const tool = {
    name: TODO_TOOL_NAME,
    label: TODO_TOOL_NAME,
    description: TODO_TOOL_DESCRIPTION,
    parameters: TODO_TOOL_PARAMETERS,
    promptSnippet: TODO_PROMPT_SNIPPET,
    promptGuidelines: TODO_PROMPT_GUIDELINES,
    fn: execute,
    execute,
  }

  if (directPi) {
    directPi.registerTool(tool)
    return
  }
  return (pi: { registerTool?: (tool: unknown) => void }): void => {
    if (typeof pi?.registerTool === 'function') pi.registerTool(tool)
  }
}
