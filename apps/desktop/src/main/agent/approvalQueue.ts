/**
 * Approval queue for gated agent tools (Stage-2 mutators / Stage-3 injectors).
 *
 * Mirrors askUserUi pending Map pattern: every gated tool call parks here
 * and blocks until the renderer emits an approval decision via resolveApproval().
 * Fails closed: no context → rejection.
 */
import { randomUUID } from 'crypto'
import type { BrowserWindow } from 'electron'
import type { AgentEvent, ToolRisk } from './types'

export type PermissionMode = 'default' | 'full'

type ApprovalItem = {
  id: string
  sessionId: string
  runId: string
  toolName: string
  args: unknown
  risk: ToolRisk
  createdAt: number
  resolve: (decision: 'approved' | 'rejected') => void
}

const pending = new Map<string, ApprovalItem>()

let getMainWindow: (() => BrowserWindow | null) | null = null
let currentContext: { sessionId: string; runId: string; permissionMode?: PermissionMode } | null = null
let emitFn: ((e: AgentEvent) => void) | null = null

export function setApprovalWindowGetter(fn: () => BrowserWindow | null): void {
  getMainWindow = fn
}

export function beginApprovalRunContext(
  sessionId: string,
  runId: string,
  emit: (e: AgentEvent) => void,
  permissionMode: PermissionMode = 'default',
): void {
  currentContext = { sessionId, runId, permissionMode }
  emitFn = emit
}

export function endApprovalRunContext(): void {
  // Reject any pending approvals for this run
  for (const [id, item] of pending) {
    if (currentContext && item.runId === currentContext.runId) {
      item.resolve('rejected')
      pending.delete(id)
    }
  }
  currentContext = null
  emitFn = null
}

export function requestApproval(opts: {
  toolName: string
  args: unknown
  risk: ToolRisk
}): Promise<'approved' | 'rejected'> {
  const ctx = currentContext
  if (!ctx || !emitFn) {
    // Fail closed: no context means no-one can approve
    return Promise.resolve('rejected' as const)
  }

  if (ctx.permissionMode === 'full') {
    return Promise.resolve('approved' as const)
  }

  const id = randomUUID()
  return new Promise<'approved' | 'rejected'>((resolve) => {
    const item: ApprovalItem = {
      id,
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      toolName: opts.toolName,
      args: opts.args,
      risk: opts.risk,
      createdAt: Date.now(),
      resolve,
    }
    pending.set(id, item)

    const event: AgentEvent = {
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      kind: 'approval',
      ts: Date.now(),
      requestId: id,
      call: { name: opts.toolName, args: opts.args },
      risk: opts.risk,
      title: '批准工具调用',
    }

    if (emitFn) {
      emitFn(event)
    } else {
      getMainWindow?.()?.webContents.send('agent:log', event)
    }
  })
}

export function resolveApproval(
  requestId: string,
  approved: boolean,
): { ok: boolean; message?: string } {
  const item = pending.get(requestId)
  if (!item) return { ok: false, message: 'unknown or expired approval request' }
  pending.delete(requestId)
  item.resolve(approved ? 'approved' : 'rejected')
  return { ok: true }
}

export function resolveAllForRun(
  sessionId: string,
  runId: string,
  approved: boolean,
): number {
  let count = 0
  for (const [id, item] of pending) {
    if (item.sessionId === sessionId && item.runId === runId) {
      item.resolve(approved ? 'approved' : 'rejected')
      pending.delete(id)
      count++
    }
  }
  return count
}

/** Public view of pending items, without the resolve function. */
export function listPending(
  sessionId?: string,
): Array<Omit<ApprovalItem, 'resolve'>> {
  const out: Array<Omit<ApprovalItem, 'resolve'>> = []
  for (const item of pending.values()) {
    if (sessionId && item.sessionId !== sessionId) continue
    out.push({
      id: item.id,
      sessionId: item.sessionId,
      runId: item.runId,
      toolName: item.toolName,
      args: item.args,
      risk: item.risk,
      createdAt: item.createdAt,
    })
  }
  return out
}
