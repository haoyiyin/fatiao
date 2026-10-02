/**
 * Electron host UI for ask_user_question HITL.
 * select/input/confirm → renderer Modal via agent:log kind=ask_user + agent:answer.
 * Runtime: the ask_user_question tool lives in the ask pack (extension.js);
 * this module is the shared host HITL plumbing (pending registry + run
 * contexts) every ask surface uses, including the pack's api.askRaise.
 *
 * Multi-session by Map<sessionId, RunCtx> + AsyncLocalStorage.
 */
import { randomUUID } from 'crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { BrowserWindow } from 'electron'
import type { AgentEvent, ApprovalAskRecoverability, ApprovalAskView } from './types'
import { approvalModeForRun } from './toolApproval'
import { rememberApproval, type ApprovalMemoryRequest } from './approvalMemory'

/**
 * Returned by `raisePromptIntent` for unattended runs (issue #7 N4): the composer's
 * 「跳过」/yolo mode and every scheduled automation job (`approvals:'skip'`) have
 * nobody to answer a card, so the run must not park on one — the model gets an
 * instruction it can act on instead. Exported so the selfcheck can pin the text.
 */
export const UNATTENDED_ASK =
  'unattended run (approvals=skip): no human can answer this question. Decide yourself, state the assumption you made, or stop and report what you need from the user.'

export type AskUserPromptKind = 'select' | 'input' | 'confirm' | 'approval'

export type PendingAsk = {
  requestId: string
  sessionId: string
  runId: string
  kind: AskUserPromptKind
  title: string
  options?: string[]
  placeholder?: string
  message?: string
  /**
   * M1b — the tool call this card is asking about. Kept SERVER-SIDE (never
   * emitted): an `approve` / `always` answer writes it into the approval memory
   * so the same shape is not asked again.
   */
  memory?: ApprovalMemoryRequest
  /** M1b — the display view for an approval card (re-emitted on the event). */
  approval?: ApprovalAskView
  resolve: (value: string | boolean | undefined) => void
  /** Request-scoped emitter, captured at prompt time so the answer/cancel trace survives context deletion. */
  emit?: (e: AgentEvent) => void
}

type RunCtx = { sessionId: string; runId: string; emit: (e: AgentEvent) => void }

const pending = new Map<string, PendingAsk>()
const contexts = new Map<string, RunCtx>() // key = sessionId
const als = new AsyncLocalStorage<RunCtx>()

let getMainWindow: (() => BrowserWindow | null) | null = null

export function setAskUserWindowGetter(fn: () => BrowserWindow | null): void {
  getMainWindow = fn
}

export function beginAskUserRunContext(
  sessionId: string,
  runId: string,
  emit: (e: AgentEvent) => void,
): void {
  contexts.set(sessionId, { sessionId, runId, emit })
}

export function endAskUserRunContext(sessionId: string): void {
  // Any still-pending prompt is a cancellation: emit one trace (request-scoped
  // emitter survives context deletion) then reject. Already-answered prompts were
  // removed from `pending` by answerAskUser, so they never reach here (no double trace).
  for (const [id, p] of pending) {
    if (p.sessionId === sessionId) {
      p.emit?.({
        sessionId,
        runId: p.runId,
        kind: 'ask_user_answered',
        ts: Date.now(),
        requestId: id,
        title: p.title,
        ok: false,
        text: '已取消',
      })
      p.resolve(undefined)
      pending.delete(id)
    }
  }
  contexts.delete(sessionId)
}

/** Run fn under ALS so concurrent host sessions don't clobber getCurrentAskUserSessionId. */
export function runWithAskUserContext<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const ctx = contexts.get(sessionId)
  if (!ctx) return fn()
  return als.run(ctx, fn)
}

/** How many cards are waiting for an answer (diagnostics + selfchecks). */
export function pendingAskCount(): number {
  return pending.size
}

export function getCurrentAskUserSessionId(): string | undefined {
  const fromAls = als.getStore()?.sessionId
  if (fromAls) return fromAls
  // single-context fallback (worker / non-wrapped paths)
  if (contexts.size === 1) {
    return contexts.keys().next().value
  }
  return undefined
}

export function answerAskUser(
  requestId: string,
  value: string | boolean | null | undefined,
): { ok: boolean; message?: string; sessionId?: string } {
  const p = pending.get(requestId)
  if (!p) return { ok: false, message: 'unknown or expired ask request' }
  pending.delete(requestId)
  const sessionId = p.sessionId
  // null / undefined from cancel → undefined (dialog dismiss)
  const cancelled = value === null || value === undefined
  if (cancelled) {
    p.resolve(undefined)
  } else {
    p.resolve(value)
  }
  // M1b — an approval card answer feeds the approval memory: approve once is
  // remembered for the session, "这类以后别问" persists for the project. A deny
  // (or a cancel) remembers nothing. rememberApproval itself refuses anything
  // that is not recoverable + in-workspace, so this can never persist a
  // dangerous shape.
  if (!cancelled && p.memory) {
    const choice = String(value)
    if (choice === 'always') rememberApproval(p.memory, 'project')
    else if (choice === 'approve') rememberApproval(p.memory, 'session')
  }
  // Stream-trace row via the request-scoped emitter (captured on the pending
  // prompt) so it survives even if the run context was already torn down.
  p.emit?.({ sessionId, runId: p.runId, kind: 'ask_user_answered', ts: Date.now(), requestId, title: p.title, ok: !cancelled, text: cancelled ? '已取消' : String(value) })
  return { ok: true, sessionId }
}

function emitPrompt(p: PendingAsk): void {
  const ctx = contexts.get(p.sessionId)
  const event: AgentEvent = {
    sessionId: p.sessionId,
    runId: p.runId,
    kind: 'ask_user',
    ts: Date.now(),
    requestId: p.requestId,
    askKind: p.kind,
    title: p.title,
    options: p.options,
    placeholder: p.placeholder,
    message: p.message,
    ...(p.approval ? { approval: p.approval } : {}),
  }
  if (ctx) {
    // Capture the emitter on the prompt so answer/cancel traces survive even if
    // the run context is deleted before the prompt resolves.
    p.emit = ctx.emit
    ctx.emit(event)
    return
  }
  // fallback if mid-run context missing for this session
  getMainWindow?.()?.webContents.send('agent:log', event)
}

/**
 * Phase B — push the AI-generated copy onto an ALREADY-RAISED approval card.
 *
 * The explanation is produced asynchronously (approvalExplain.ts) so the card
 * appears immediately with the static rule view and upgrades in place once the
 * model answers. Mirrors emitPrompt's transport choice: the session run context
 * when present, otherwise the agent:log channel on the main window. A missing or
 * already-answered request is a silent no-op: this is display-only and must never
 * affect the decision.
 */
export function emitAskUserExplain(
  sessionId: string,
  requestId: string,
  what: string,
  why: string,
): void {
  if (!sessionId || !requestId) return
  const p = pending.get(requestId)
  // Only for a card that is still waiting on the human AND belongs to this
  // session (defends against a stale/foreign requestId).
  if (!p || p.sessionId !== sessionId) return
  const event: AgentEvent = {
    sessionId: p.sessionId,
    runId: p.runId,
    kind: 'ask_user_explain',
    ts: Date.now(),
    requestId,
    what,
    why,
  }
  const ctx = contexts.get(p.sessionId)
  if (ctx) {
    ctx.emit(event)
    return
  }
  getMainWindow?.()?.webContents.send('agent:log', event)
}

/**
 * Convenience entry point for callers that only need the user's answer (pack
 * pi extensions, the host-side 'askRaise' service). Rejects with a clear error
 * when no run context is active; otherwise resolves with the answer, or with
 * undefined when the user cancels or the run tears the prompt down — so it can
 * never hang. Lives AFTER emitPrompt so answerAskUser stays free of any
 * run-context lookup (the trace uses the request-scoped emitter, never
 * contexts.get): raising a prompt is a separate concern from answering one.
 */
export async function raiseAskUser(
  payload: unknown,
  sessionId?: string,
): Promise<{ event: AgentEvent; answer: string | boolean | undefined }> {
  const sid = sessionId ?? getCurrentAskUserSessionId()
  const raised = raisePromptIntent(sid, payload)
  if (!raised.ok) throw new Error(`askRaise failed: ${raised.error}`)
  return { event: raised.event, answer: await raised.promise }
}

export type AskUserResult =
  | { ok: true; event: AgentEvent; promise: Promise<string | boolean | undefined> }
  | { ok: false; error: string }

const APPROVAL_RECOVERABILITY: readonly string[] = ['recoverable', 'irreversible', 'unknown']

/** Coerce a client-supplied approval view into the emitted (display) shape. */
function coerceApprovalView(raw: unknown): ApprovalAskView | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const rec =
    typeof o['recoverability'] === 'string' && APPROVAL_RECOVERABILITY.includes(o['recoverability'])
      ? (o['recoverability'] as ApprovalAskRecoverability)
      : 'unknown'
  const view: ApprovalAskView = {
    action: typeof o['action'] === 'string' ? o['action'] : '',
    recoverability: rec,
    inWorkspace: o['inWorkspace'] === true,
  }
  // Wave 5 — carry the "这type以后别问" persistability flag through the re-emit
  // (approvalAsk builds it; this function re-coerces the same view for the
  // event). Absent stays absent so an older/raw event keeps the recoverability
  // fallback in the card.
  if (typeof o['canRemember'] === 'boolean') view.canRemember = o['canRemember']
  if (typeof o['ruleId'] === 'string') view.ruleId = o['ruleId']
  if (typeof o['ruleLabel'] === 'string') view.ruleLabel = o['ruleLabel']
  if (typeof o['rationale'] === 'string') view.rationale = o['rationale']
  if (typeof o['modelReason'] === 'string') view.modelReason = o['modelReason']
  if (Array.isArray(o['paths'])) view.paths = (o['paths'] as unknown[]).filter((p): p is string => typeof p === 'string')
  if (Array.isArray(o['hosts'])) view.hosts = (o['hosts'] as unknown[]).filter((h): h is string => typeof h === 'string')
  return view
}

/**
 * Coerce the SERVER-SIDE memory descriptor. It is never emitted; it exists so an
 * approve / always answer can write the approval into the memory tiers.
 */
function coerceMemoryRequest(raw: unknown, sessionId: string): ApprovalMemoryRequest | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (typeof o['toolName'] !== 'string' || !o['toolName']) return null
  const rec =
    typeof o['recoverability'] === 'string' && APPROVAL_RECOVERABILITY.includes(o['recoverability'])
      ? (o['recoverability'] as ApprovalMemoryRequest['recoverability'])
      : 'unknown'
  return {
    toolName: o['toolName'],
    ...(o['args'] !== undefined ? { args: o['args'] } : {}),
    ...(typeof o['shapeId'] === 'string' ? { shapeId: o['shapeId'] } : {}),
    ...(typeof o['label'] === 'string' ? { label: o['label'] } : {}),
    recoverability: rec,
    inWorkspace: o['inWorkspace'] === true,
    sessionId,
    ...(typeof o['projectPath'] === 'string' ? { projectPath: o['projectPath'] } : {}),
  }
}

/**
 * Raise a HITL prompt in the session's active run context. Shared entry point for
 * ask_user_question (which drives it through the fake ExtensionUIContext below)
 * and for pack pi extensions (api.askRaise / the host-side 'askRaise' service).
 *
 * Fail-closed, never throws: a missing run context, wrong prompt kind, or
 * malformed options resolve to { ok:false, error }. The caller owns the
 * returned promise; the request is cancelled (resolve undefined) by answerAskUser
 * or by endAskUserRunContext when the session tears down, so a caller can never
 * hang once the run ends.
 */
export function raisePromptIntent(
  sessionId: string | undefined,
  payload: unknown,
): AskUserResult {
  if (!sessionId) return { ok: false, error: 'no active ask-user session context' }
  const ctx = contexts.get(sessionId)
  if (!ctx) return { ok: false, error: 'no active ask-user run context for this session' }

  // Unattended runs have nobody to answer a card. The composer's 「跳过」/yolo mode
  // says so explicitly, and every scheduled automation job runs that way
  // (automation.fireAgentJob sends approvals:'skip' — "无人值守没有人类可审", see
  // AGENTS.md). Raising the prompt there parked the run until it was killed, and
  // the transcript just stopped growing (issue #7 N4). Fail closed *immediately*
  // with an instruction the model can act on instead of hanging.
  if (approvalModeForRun(ctx.runId) === 'skip') {
    return { ok: false, error: UNATTENDED_ASK }
  }

  const rec =
    payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const rawKind = rec.kind ?? rec.askKind
  const kind: AskUserPromptKind =
    rawKind === 'input' || rawKind === 'confirm' || rawKind === 'select' || rawKind === 'approval'
      ? rawKind
      : 'select'
  const title = typeof rec.title === 'string' ? rec.title : ''
  let options: string[] | undefined
  if (Array.isArray(rec.options)) {
    if (!rec.options.every((o) => typeof o === 'string')) {
      return { ok: false, error: 'options must be an array of strings' }
    }
    options = rec.options as string[]
  }
  if (kind === 'select' && (!options || options.length < 2)) {
    return { ok: false, error: 'select requires at least 2 options' }
  }

  // M1b — an approval card carries the display view (label/impact) and, kept
  // server-side, the memory descriptor an approve/always answer writes.
  let approvalView: ApprovalAskView | undefined
  let memory: ApprovalMemoryRequest | null = null
  if (kind === 'approval') {
    approvalView = coerceApprovalView(rec.approval) ?? undefined
    if (!approvalView) return { ok: false, error: 'approval prompt requires an approval view' }
    memory = coerceMemoryRequest(rec.memory, ctx.sessionId)
  }

  const requestId = randomUUID()
  const event: AgentEvent = {
    sessionId: ctx.sessionId,
    runId: ctx.runId,
    kind: 'ask_user',
    ts: Date.now(),
    requestId,
    askKind: kind,
    title,
    options,
    placeholder: typeof rec.placeholder === 'string' ? rec.placeholder : undefined,
    message: typeof rec.message === 'string' ? rec.message : undefined,
    ...(approvalView ? { approval: approvalView } : {}),
  }

  const p: PendingAsk = {
    requestId,
    sessionId: ctx.sessionId,
    runId: ctx.runId,
    kind,
    title,
    options,
    placeholder: event.placeholder,
    message: event.message,
    ...(approvalView ? { approval: approvalView } : {}),
    ...(memory ? { memory } : {}),
    resolve: () => {},
  }
  // Bind the resolver after constructing p so the pending record shape stays a
  // single literal (answer/cancel call p.resolve).
  const promise = new Promise<string | boolean | undefined>((resolve) => {
    p.resolve = (v) => resolve(v)
  })
  pending.set(requestId, p)
  emitPrompt(p)

  return { ok: true, event, promise }
}

function waitPrompt<T extends string | boolean | undefined>(
  sessionId: string,
  kind: AskUserPromptKind,
  title: string,
  extra: { options?: string[]; placeholder?: string; message?: string } = {},
): Promise<T> {
  const raised = raisePromptIntent(sessionId, { kind, title, ...extra })
  if (!raised.ok) return Promise.resolve(undefined as T)
  return raised.promise as Promise<T>
}

/**
 * Minimal ExtensionUIContext: real select/input/confirm; stubs for the rest.
 * Pair with mode: 'rpc' so ask_user_question uses dialog walker (no TUI).
 * sessionId closes over the context so concurrent sessions don't cross-wire.
 */
export function createFatiaoExtensionUIContext(
  sessionId: string,
): {
  select: (title: string, options: string[]) => Promise<string | undefined>
  confirm: (title: string, message: string) => Promise<boolean>
  input: (title: string, placeholder?: string) => Promise<string | undefined>
  notify: (message: string, type?: 'info' | 'warning' | 'error') => void
  onTerminalInput: () => () => void
  setStatus: () => void
  setWorkingMessage: () => void
  setWorkingVisible: () => void
  setWorkingIndicator: () => void
  setHiddenThinkingLabel: () => void
  setWidget: () => void
  setFooter: () => void
  setHeader: () => void
  setEditorState: () => void
  getEditorState: () => undefined
  setAutocompleteProvider: () => void
  /** custom always undefined → package falls back to RPC walker when mode!==rpc too */
  custom: () => Promise<undefined>
} {
  return {
    select: (title, options) => waitPrompt<string | undefined>(sessionId, 'select', title, { options }),
    confirm: async (title, message) => {
      const v = await waitPrompt<boolean | undefined>(sessionId, 'confirm', title, { message })
      return v === true
    },
    input: (title, placeholder) =>
      waitPrompt<string | undefined>(sessionId, 'input', title, { placeholder: placeholder ?? '' }),
    notify: (message, type) => {
      const ctx = contexts.get(sessionId)
      if (!ctx) return
      ctx.emit({
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        kind: 'assistant_text',
        ts: Date.now(),
        text: type && type !== 'info' ? `\n[${type}] ${message}\n` : `\n${message}\n`,
      })
    },
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setEditorState: () => {},
    getEditorState: () => undefined,
    setAutocompleteProvider: () => {},
    custom: async () => undefined,
  }
}
