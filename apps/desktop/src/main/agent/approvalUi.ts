/**
 * Blocking host approval card registry.
 *
 * Mirrors askUserUi.ts lifecycle (run contexts + pending registry + request
 * scoped emitters), but emits the dedicated approval_request / approval_resolved
 * events and resolves a typed choice with server-side one-shot enforcement.
 *
 * Type-only Electron import keeps this module importable by plain-node
 * selfchecks without an Electron runtime.
 */
import { randomUUID } from 'crypto'
import type { BrowserWindow } from 'electron'
import type {
  AgentEvent,
  ApprovalChoice,
  ApprovalRequestView,
  ApprovalResolveOutcome,
  ApprovalResolvedView,
} from './types'
import { redactSecrets } from '../bots/credentials/redact'

export interface ApprovalPromptInput {
  sessionId: string
  runId?: string
  toolName: string
  title?: string
  command?: string
  target?: string
  description?: string
  ruleId?: string
  guardianVerdict?: 'escalate' | 'deny' | 'skipped'
  guardianReason?: string
  allowSession?: boolean
  allowPermanent?: boolean
  oneShotReason?: string
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ApprovalPromptResult {
  approved: boolean
  outcome: ApprovalResolveOutcome
  requestId: string
  choice?: ApprovalChoice
  reason?: string
}

export type ApprovalPromptHandler = (
  input: ApprovalPromptInput,
) => ApprovalPromptResult | Promise<ApprovalPromptResult>

interface RunCtx {
  sessionId: string
  runId: string
  emit: (e: AgentEvent) => void
}

interface PendingApproval {
  requestId: string
  sessionId: string
  runId: string
  toolName: string
  allowSession: boolean
  allowPermanent: boolean
  emit: (e: AgentEvent) => void
  resolve: (r: ApprovalPromptResult) => void
  timer: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  abortListener?: () => void
}

const pending = new Map<string, PendingApproval>()
const contexts = new Map<string, RunCtx>() // key = sessionId
let getMainWindow: (() => BrowserWindow | null) | null = null
let promptHandler: ApprovalPromptHandler | null = null

export function setApprovalWindowGetter(fn: () => BrowserWindow | null): void {
  getMainWindow = fn
}

export function setApprovalPromptHandlerForTest(fn: ApprovalPromptHandler | null): void {
  promptHandler = fn
}

export function beginApprovalRunContext(
  sessionId: string,
  runId: string,
  emit: (e: AgentEvent) => void,
): void {
  contexts.set(sessionId, { sessionId, runId, emit })
}

export function hasApprovalRunContext(sessionId: string | undefined): boolean {
  if (!sessionId) return false
  return contexts.has(sessionId)
}

/** True when a blocking approval card can reach a human in this process. */
export function hasApprovalChannel(sessionId: string | undefined): boolean {
  return Boolean(promptHandler || (sessionId && contexts.has(sessionId)) || getMainWindow?.())
}

export function pendingApprovalCount(sessionId?: string): number {
  if (sessionId === undefined) return pending.size
  let n = 0
  for (const entry of pending.values()) {
    if (entry.sessionId === sessionId) n++
  }
  return n
}

/** Earliest pending approval for a session, in insertion order; null when none. */
export function getPendingApprovalForSession(
  sessionId: string,
): { requestId: string; toolName: string; allowSession: boolean; allowPermanent: boolean } | null {
  for (const entry of pending.values()) {
    if (entry.sessionId !== sessionId) continue
    return {
      requestId: entry.requestId,
      toolName: entry.toolName,
      allowSession: entry.allowSession,
      allowPermanent: entry.allowPermanent,
    }
  }
  return null
}

function cleanupEntry(entry: PendingApproval): void {
  clearTimeout(entry.timer)
  if (entry.signal && entry.abortListener) {
    try {
      entry.signal.removeEventListener('abort', entry.abortListener)
    } catch {
      /* ignore */
    }
  }
}

function emitResolved(entry: PendingApproval, view: ApprovalResolvedView): void {
  try {
    entry.emit({
      sessionId: entry.sessionId,
      runId: entry.runId,
      kind: 'approval_resolved',
      ts: Date.now(),
      requestId: entry.requestId,
      approvalResolved: view,
    })
  } catch {
    /* emitter must never break resolution */
  }
}

function finishEntry(
  entry: PendingApproval,
  result: ApprovalPromptResult,
  resolved: ApprovalResolvedView,
): boolean {
  if (!pending.has(entry.requestId)) return false
  pending.delete(entry.requestId)
  cleanupEntry(entry)
  emitResolved(entry, resolved)
  entry.resolve(result)
  return true
}

export function endApprovalRunContext(sessionId: string): void {
  for (const [id, entry] of [...pending]) {
    if (entry.sessionId !== sessionId) continue
    finishEntry(
      entry,
      { approved: false, outcome: 'cancelled', requestId: id },
      { requestId: id, toolName: entry.toolName, outcome: 'cancelled' },
    )
  }
  contexts.delete(sessionId)
}

export function __resetApprovalUiForTest(): void {
  for (const [id, entry] of [...pending]) {
    finishEntry(
      entry,
      { approved: false, outcome: 'cancelled', requestId: id },
      { requestId: id, toolName: entry.toolName, outcome: 'cancelled' },
    )
  }
  pending.clear()
  contexts.clear()
  promptHandler = null
  getMainWindow = null
}

// ── redaction ───────────────────────────────────────────────────────────────

const REDACTED = '[REDACTED]'

export function redactApprovalDisplay(
  text: string,
  maxChars = 2000,
  activeSecrets: readonly string[] = [],
): string {
  if (typeof text !== 'string') return ''
  if (maxChars <= 0) return ''
  let out = text
  if (Array.isArray(activeSecrets) && activeSecrets.length > 0) {
    out = redactSecrets(out, activeSecrets)
  }

  // PEM private key blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    REDACTED,
  )

  // URL embedded credentials: scheme://user:pass@host -> scheme://***@host
  out = out.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    '$1***@',
  )

  // Authorization headers (including Bearer/Basic scheme value)
  out = out.replace(
    /\b(authorization\s*[:=]\s*)(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    `$1${REDACTED}`,
  )

  // Standalone Bearer / Basic auth tokens
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/gi, `$1 ${REDACTED}`)

  // Key-value assignments for secrets (covers camelCase apiKey / sealedSecret)
  out = out.replace(
    /\b(password|passwd|token|secret|api_key|apikey|apiKey|sealedSecret)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    `$1=${REDACTED}`,
  )

  // Common token/key prefixes
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, REDACTED)
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, REDACTED)
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED)
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]+/g, REDACTED)
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED)

  if (out.length > maxChars) out = out.slice(0, maxChars)
  return out
}

export function canonicalApprovalChoice(raw: unknown): ApprovalChoice | '' {
  if (typeof raw !== 'string') return ''
  const s = raw.trim().toLowerCase()
  if (s === 'once' || s === 'approve' || s === 'approved' || s === 'allow') return 'once'
  if (s === 'session') return 'session'
  if (s === 'always') return 'always'
  if (s === 'deny') return 'deny'
  return ''
}

const OUTCOME_BY_CHOICE: Record<ApprovalChoice, ApprovalResolveOutcome> = {
  once: 'approved_once',
  session: 'approved_session',
  always: 'approved_always',
  deny: 'denied',
}

export async function requestUserApproval(input: ApprovalPromptInput): Promise<ApprovalPromptResult> {
  if (promptHandler) {
    return await promptHandler(input)
  }
  const requestId = randomUUID()
  if (input.signal?.aborted) {
    return { approved: false, outcome: 'cancelled', requestId }
  }

  const ctx = contexts.get(input.sessionId)
  const window = ctx ? null : getMainWindow?.() ?? null
  if (!ctx && !window) {
    return {
      approved: false,
      outcome: 'cancelled',
      reason: 'no approval UI channel available',
      requestId,
    }
  }

  const runId = ctx?.runId ?? input.runId ?? ''
  const emit: (e: AgentEvent) => void = ctx
    ? ctx.emit
    : (e) => {
        try {
          getMainWindow?.()?.webContents.send('agent:log', e)
        } catch {
          /* window may have closed */
        }
      }

  const timeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? input.timeoutMs
      : 300_000
  const expiresAt = Date.now() + timeoutMs
  const toolName = input.toolName
  const title = input.title ?? toolName
  const allowSession = !!input.allowSession
  const allowPermanent = !!input.allowPermanent

  const view: ApprovalRequestView = {
    requestId,
    toolName,
    title,
    command: input.command !== undefined ? redactApprovalDisplay(input.command) : undefined,
    target: input.target !== undefined ? redactApprovalDisplay(input.target) : undefined,
    description: redactApprovalDisplay(input.description ?? ''),
    ruleId: input.ruleId,
    guardianVerdict: input.guardianVerdict,
    guardianReason:
      input.guardianReason !== undefined ? redactApprovalDisplay(input.guardianReason) : undefined,
    allowSession,
    allowPermanent,
    oneShotReason: input.oneShotReason,
    expiresAt,
  }

  let resolveFn: (r: ApprovalPromptResult) => void = () => {}
  const promise = new Promise<ApprovalPromptResult>((resolve) => {
    resolveFn = resolve
  })

  const entry: PendingApproval = {
    requestId,
    sessionId: input.sessionId,
    runId,
    toolName,
    allowSession,
    allowPermanent,
    emit,
    resolve: resolveFn,
    timer: setTimeout(() => {}, 0), // replaced immediately below
    signal: input.signal,
  }
  clearTimeout(entry.timer)

  entry.timer = setTimeout(() => {
    finishEntry(
      entry,
      { approved: false, outcome: 'timeout', requestId },
      { requestId, toolName, outcome: 'timeout' },
    )
  }, timeoutMs)
  ;(entry.timer as { unref?: () => void }).unref?.()

  if (input.signal) {
    const listener = (): void => {
      finishEntry(
        entry,
        { approved: false, outcome: 'cancelled', requestId },
        { requestId, toolName, outcome: 'cancelled' },
      )
    }
    entry.abortListener = listener
    input.signal.addEventListener('abort', listener, { once: true })
  }

  pending.set(requestId, entry)

  try {
    emit({
      sessionId: input.sessionId,
      runId,
      kind: 'approval_request',
      ts: Date.now(),
      requestId,
      approvalRequest: view,
    })
  } catch {
    finishEntry(
      entry,
      { approved: false, outcome: 'cancelled', reason: 'approval UI delivery failed', requestId },
      { requestId, toolName, outcome: 'cancelled', reason: 'approval UI delivery failed' },
    )
  }

  return await promise
}

export function respondToApproval(params: {
  requestId: string
  choice: unknown
  reason?: string
}): { ok: boolean; message?: string; sessionId?: string } {
  const entry = pending.get(params.requestId)
  if (!entry) {
    return { ok: false, message: 'Approval request not found or already resolved' }
  }
  const canonical = canonicalApprovalChoice(params.choice)
  if (!canonical) {
    return { ok: false, message: 'Invalid approval choice' }
  }

  let effectiveChoice: ApprovalChoice = canonical
  if (effectiveChoice === 'session' && !entry.allowSession) effectiveChoice = 'once'
  if (effectiveChoice === 'always' && !entry.allowPermanent) effectiveChoice = 'once'

  let reason: string | undefined
  if (effectiveChoice === 'deny' && typeof params.reason === 'string') {
    const trimmed = params.reason.trim()
    if (trimmed) reason = trimmed.slice(0, 500)
  }

  const approved = effectiveChoice !== 'deny'
  const outcome = OUTCOME_BY_CHOICE[effectiveChoice]
  finishEntry(
    entry,
    { approved, outcome, requestId: entry.requestId, choice: effectiveChoice, reason },
    {
      requestId: entry.requestId,
      toolName: entry.toolName,
      outcome,
      choice: effectiveChoice,
      reason,
    },
  )
  return { ok: true, sessionId: entry.sessionId }
}
