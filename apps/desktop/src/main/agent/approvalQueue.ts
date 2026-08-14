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
import type { PermissionConfig, SandboxMode } from '@fatiao/shared'

// Shim: legacy string type kept so subagent/types.ts compiles during rollback.
export type PermissionMode = 'default' | 'full'

/**
 * P7.2a: strict widening order for sandbox escalation.
 * read-only < workspace-write < danger-full-access.
 */
export const WIDER_MODES: Record<SandboxMode, SandboxMode[]> = {
  'read-only': ['workspace-write', 'danger-full-access'],
  'workspace-write': ['danger-full-access'],
  'danger-full-access': [],
}

/** True only when `to` is strictly wider than `from`. */
export function isWiderThan(from: SandboxMode, to: SandboxMode): boolean {
  return WIDER_MODES[from].includes(to)
}

export type EscalationRequest = {
  requestedMode: SandboxMode
  justification: string
  argsHash: string
}

export type EscalationGrant = EscalationRequest & {
  runId: string
  expiresAt: number
  used: boolean
}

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
  escalation?: EscalationRequest
}

const pending = new Map<string, ApprovalItem>()

/** P7.2a: per-run one-shot escalation grants (cap + TTL). */
const grants = new Map<string, EscalationGrant[]>()
const MAX_ESCALATION_GRANTS_PER_RUN = 3

/** Pending approval lifetime before it auto-resolves 'rejected'. */
export const APPROVAL_TTL_MS = 10 * 60 * 1000

let nowFn: () => number = Date.now

/** Test hook: inject a controllable clock. */
export function __setNowFnForTest(fn: () => number): void {
  nowFn = fn
}

let getMainWindow: (() => BrowserWindow | null) | null = null

/**
 * P7.2b: injectable forwarder for approved escalation grants. hostRunner
 * registers it to push grants into the sandboxed worker process. When unset,
 * grants still land in the main-side store (unchanged P7.2a behavior).
 */
let escalationGrantForwarder: ((runId: string, grant: EscalationGrant) => void) | null = null

export function setEscalationGrantForwarder(
  fn: ((runId: string, grant: EscalationGrant) => void) | null,
): void {
  escalationGrantForwarder = fn
}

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
      for (const [id, item] of pending) {
        if (item.runId === legacyContext.runId) {
          if (item.timer) clearTimeout(item.timer)
          item.resolve('rejected')
          pending.delete(id)
        }
      }
      legacyContext = null
    }
    return
  }

  // Reject any pending approvals for this run
  for (const [id, item] of pending) {
    if (item.runId === runId) {
      if (item.timer) clearTimeout(item.timer)
      item.resolve('rejected')
      pending.delete(id)
    }
  }
  contexts.delete(runId)
  grants.delete(runId)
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

  // approval 'never' → deterministic reject before any emit/listener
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
  })
}

export function getRunSandboxMode(runId: string): SandboxMode | undefined {
  if (useLegacyContext()) return undefined
  return contexts.get(runId)?.permissionConfig.sandbox
}

/**
 * P7.2a: request a sandbox-mode escalation for a single bash command.
 * Strict-widening is enforced here; non-widening requests fail closed with no
 * pending item (the worker reconstructs the "not strictly wider" message).
 * Widening requests park in the same pending Map as ordinary approvals and
 * emit an 'approval' event carrying the escalation payload for the modal.
 */
export function requestEscalation(
  runId: string,
  opts: EscalationRequest,
): Promise<'approved' | 'rejected'> {
  sweepExpired()
  const ctx = contexts.get(runId)
  if (!ctx) {
    // Fail closed: no context means no-one can approve
    return Promise.resolve('rejected' as const)
  }
  const emitFn = ctx.emitFn
  if (!emitFn) {
    return Promise.resolve('rejected' as const)
  }

  const currentMode = ctx.permissionConfig.sandbox
  if (!isWiderThan(currentMode, opts.requestedMode)) {
    // Deterministic reject; worker owns the "not strictly wider" message.
    return Promise.resolve('rejected' as const)
  }
  if (ctx.permissionConfig.approval === 'never') {
    // deepseek semantics: 'never' → deterministic rejected, no prompt.
    return Promise.resolve('rejected' as const)
  }

  const id = randomUUID()
  return new Promise<'approved' | 'rejected'>((resolve) => {
    const item: ApprovalItem = {
      id,
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      toolName: 'bash',
      args: { sandbox_permissions: opts.requestedMode, justification: opts.justification },
      risk: 'mutate',
      createdAt: nowFn(),
      resolve,
      timer: null,
      escalation: opts,
    }
    pending.set(id, item)
    item.timer = setTimeout(() => expireApproval(id), APPROVAL_TTL_MS)

    const event: AgentEvent = {
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      kind: 'approval',
      ts: nowFn(),
      requestId: id,
      call: { name: 'bash', args: { sandbox_permissions: opts.requestedMode, justification: opts.justification } },
      risk: 'mutate',
      reason: 'escalation',
      escalation: opts,
      title: '批准权限升级',
    }
    emitFn(event)
  })
}

function expireApproval(id: string): void {
  const item = pending.get(id)
  if (!item) return
  pending.delete(id)
  if (item.timer) clearTimeout(item.timer)
  item.resolve('rejected')
  emitExpired(item)
}

/** Lazy sweep: resolve+clean any item past APPROVAL_TTL_MS. */
function sweepExpired(): void {
  const now = nowFn()
  for (const [id, item] of pending) {
    if (now - item.createdAt >= APPROVAL_TTL_MS) {
      pending.delete(id)
      if (item.timer) clearTimeout(item.timer)
      item.resolve('rejected')
      emitExpired(item)
    }
  }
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

  if (item.escalation && approved) {
    const live = liveGrants(item.runId)
    if (live.length >= MAX_ESCALATION_GRANTS_PER_RUN) {
      const text = `escalation limit reached for this run; the command was not escalated to "${item.escalation.requestedMode}"`
      item.resolve('rejected')
      return { ok: false, message: text }
    }
    const grant: EscalationGrant = {
      runId: item.runId,
      requestedMode: item.escalation.requestedMode,
      justification: item.escalation.justification,
      argsHash: item.escalation.argsHash,
      expiresAt: nowFn() + APPROVAL_TTL_MS,
      used: false,
    }
    grants.set(item.runId, [...live, grant])
    escalationGrantForwarder?.(item.runId, grant)
    item.resolve('approved')
    return { ok: true }
  }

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
    // Escalation items need a one-shot grant + worker forwarder (resolveApproval).
    // Bulk-approve must not fake-grant them; skip so they stay pending.
    if (item.sessionId === sessionId && item.runId === runId && !item.escalation) {
      if (item.timer) clearTimeout(item.timer)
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
      escalation: item.escalation,
    })
  }
  return out
}

/** Lazy purge: drop expired grants for a run, returning the live remainder. */
function liveGrants(runId: string): EscalationGrant[] {
  const list = grants.get(runId)
  if (!list) return []
  const now = nowFn()
  const live = list.filter((g) => g.expiresAt > now)
  if (live.length === 0) {
    grants.delete(runId)
  } else if (live.length !== list.length) {
    grants.set(runId, live)
  }
  return live
}

/**
 * P7.2a: consume the first unconsumed, unexpired grant matching argsHash.
 * Expired grants are purged lazily. Returns undefined when nothing matches.
 */
export function consumeEscalationGrant(
  runId: string,
  argsHash: string,
): EscalationGrant | undefined {
  const live = liveGrants(runId)
  const grant = live.find((g) => !g.used && g.argsHash === argsHash)
  if (!grant) return undefined
  grant.used = true
  return grant
}

/** Public view of stored escalation grants (tests + diagnostics). */
export function listEscalationGrants(runId: string): EscalationGrant[] {
  return grants.get(runId) ?? []
}
