/**
 * Approval queue (kept for back-compat; no tool currently gated — ask_user HITL is separate).
 *
 * Mirrors askUserUi pending Map pattern: every gated tool call parks here
 * and blocks until the renderer emits an approval decision via resolveApproval().
 * Fails closed: no context → rejection.
 */
import { randomUUID } from 'crypto'
import type { BrowserWindow } from 'electron'
import type { AgentEvent, ToolRisk } from './types'
import type { PermissionConfig, ApprovalPolicy } from '@fatiao/shared'

// Shim: legacy string type kept so subagent/types.ts compiles during rollback.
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
  timer: ReturnType<typeof setTimeout> | null
}

const pending = new Map<string, ApprovalItem>()

/** Pending approval lifetime before it auto-resolves 'rejected'. */
export const APPROVAL_TTL_MS = 10 * 60 * 1000

let nowFn: () => number = Date.now

/** Test hook: inject a controllable clock. */
export function __setNowFnForTest(fn: () => number): void {
  nowFn = fn
}

let getMainWindow: (() => BrowserWindow | null) | null = null

type ApprovalRunContext = {
  sessionId: string
  runId: string
  permissionConfig: PermissionConfig
  emitFn: ((e: AgentEvent) => void) | null
}

const contexts = new Map<string, ApprovalRunContext>()

// Legacy singleton rollback (FATIAO_LEGACY_PERMISSIONS=1): restores the
// pre-P0.1 module-global context. One branch only, no duplicated logic.
let legacyContext: ApprovalRunContext | null = null

const useLegacyContext = (): boolean =>
  process.env.FATIAO_LEGACY_PERMISSIONS === '1'

export function setApprovalWindowGetter(fn: () => BrowserWindow | null): void {
  getMainWindow = fn
}

let notifyPending: (() => void) | null = null

/** Tray hook: invoked after each approval request is emitted (additive, no-op when null). */
export function setApprovalPendingNotify(fn: (() => void) | null): void {
  notifyPending = fn
}

let notifyResolved: (() => void) | null = null

/**
 * Tray hook: invoked after an approval leaves the pending set — resolved,
 * bulk-resolved, expired, or dropped when its run context ends. Additive: a
 * no-op when null. Symmetric with setApprovalPendingNotify so the Darwin Dock
 * bounce raised on pending can be cancelled the moment the decision is in.
 */
export function setApprovalResolvedNotify(fn: (() => void) | null): void {
  notifyResolved = fn
}

/** Fire the resolved hook at most once per batch of removals. Never throws. */
function afterResolved(): void {
  try {
    notifyResolved?.()
  } catch {
    // a listener must never break approval resolution
  }
}

export function beginApprovalRunContext(
  sessionId: string,
  runId: string,
  emit: (e: AgentEvent) => void,
  permissionConfig: PermissionConfig,
): void {
  const ctx: ApprovalRunContext = { sessionId, runId, permissionConfig, emitFn: emit }
  if (useLegacyContext()) {
    legacyContext = ctx
    return
  }
  contexts.set(runId, ctx)
}

export function endApprovalRunContext(runId: string): void {
  if (useLegacyContext()) {
    // Reject any pending approvals for the legacy singleton run
    if (legacyContext) {
      let resolvedAny = false
      for (const [id, item] of pending) {
        if (item.runId === legacyContext.runId) {
          if (item.timer) clearTimeout(item.timer)
          item.resolve('rejected')
          pending.delete(id)
          resolvedAny = true
        }
      }
      legacyContext = null
      if (resolvedAny) afterResolved()
    }
    return
  }

  // Reject any pending approvals for this run
  let resolvedAny = false
  for (const [id, item] of pending) {
    if (item.runId === runId) {
      if (item.timer) clearTimeout(item.timer)
      item.resolve('rejected')
      pending.delete(id)
      resolvedAny = true
    }
  }
  contexts.delete(runId)
  if (resolvedAny) afterResolved()
}

export function requestApproval(
  runId: string,
  opts: {
    toolName: string
    args: unknown
    risk: ToolRisk
  },
): Promise<'approved' | 'rejected'> {
  sweepExpired()
  const ctx = useLegacyContext() ? legacyContext : contexts.get(runId)
  if (!ctx || !ctx.emitFn) {
    // Fail closed: no context means no-one can approve
    return Promise.resolve('rejected' as const)
  }

  // Dead branch: evaluateTool already maps approval 'never' → 'allow' (auto-approve),
  // so no run reaches requestApproval with approval==='never'. Kept as a
  // defense-in-depth guard; do NOT remove without changing evaluateTool semantics.
  if (ctx.permissionConfig.approval === 'never') {
    return Promise.resolve('rejected' as const)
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
      createdAt: nowFn(),
      resolve,
      timer: null,
    }
    pending.set(id, item)
    item.timer = setTimeout(() => expireApproval(id), APPROVAL_TTL_MS)

    const event: AgentEvent = {
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      kind: 'approval',
      ts: nowFn(),
      requestId: id,
      call: { name: opts.toolName, args: opts.args },
      risk: opts.risk,
      title: '批准工具调用',
    }

    if (ctx.emitFn) {
      ctx.emitFn(event)
    } else {
      getMainWindow?.()?.webContents.send('agent:log', event)
    }

    notifyPending?.()
  })
}

export function getRunApproval(runId: string): ApprovalPolicy | undefined {
  if (useLegacyContext()) return undefined
  return contexts.get(runId)?.permissionConfig.approval
}

function expireApproval(id: string): void {
  const item = pending.get(id)
  if (!item) return
  pending.delete(id)
  if (item.timer) clearTimeout(item.timer)
  item.resolve('rejected')
  emitExpired(item)
  afterResolved()
}

/** Lazy sweep: resolve+clean any item past APPROVAL_TTL_MS. */
function sweepExpired(): void {
  const now = nowFn()
  let resolvedAny = false
  for (const [id, item] of pending) {
    if (now - item.createdAt >= APPROVAL_TTL_MS) {
      pending.delete(id)
      if (item.timer) clearTimeout(item.timer)
      item.resolve('rejected')
      emitExpired(item)
      resolvedAny = true
    }
  }
  if (resolvedAny) afterResolved()
}

function emitExpired(item: ApprovalItem): void {
  const ctx = useLegacyContext() ? legacyContext : contexts.get(item.runId)
  if (!ctx?.emitFn) return
  // kind not yet in the AgentEventKind union; P6.2 (renderer) adds it to
  // types.ts. Assert here so this change stays within approvalQueue.ts.
  const event: AgentEvent = {
    sessionId: item.sessionId,
    runId: item.runId,
    kind: 'approval-expired' as unknown as AgentEvent['kind'],
    ts: nowFn(),
    requestId: item.id,
  }
  ctx.emitFn(event)
}

export function resolveApproval(
  requestId: string,
  approved: boolean,
): { ok: boolean; message?: string } {
  sweepExpired()
  const item = pending.get(requestId)
  if (!item) return { ok: false, message: 'unknown or expired approval request' }
  pending.delete(requestId)
  if (item.timer) clearTimeout(item.timer)

  item.resolve(approved ? 'approved' : 'rejected')
  afterResolved()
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
      if (item.timer) clearTimeout(item.timer)
      item.resolve(approved ? 'approved' : 'rejected')
      pending.delete(id)
      count++
    }
  }
  if (count > 0) afterResolved()
  return count
}

/** Public view of pending items, without the resolve function. */
export function listPending(
  sessionId?: string,
): Array<Omit<ApprovalItem, 'resolve' | 'timer'>> {
  const out: Array<Omit<ApprovalItem, 'resolve' | 'timer'>> = []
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

