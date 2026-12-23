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
import type { AgentEvent, AskUserOptionItem } from './types'
import { isRunAttended } from './toolApproval'

/**
 * Returned by `raisePromptIntent` for genuinely unattended runs (issue #7 N4): a
 * scheduled automation / plugin / scheduler run has nobody to answer a card, so
 * the run must not park on one — the model gets an instruction it can act on
 * instead. Keyed on attendance, NOT the approval mode: a composer 跳过/yolo run
 * still has a human present and is allowed to ask. Exported so the selfcheck can
 * pin the text.
 */
export const UNATTENDED_ASK =
  'unattended run (no human attached): nobody can answer this question. Decide yourself, state the assumption you made, or stop and report what you need from the user.'

export type AskUserPromptKind = 'select' | 'multi_select' | 'input' | 'confirm'
export type AskUserAnswerValue = string | string[] | boolean | null | undefined

export type PendingAsk = {
  requestId: string
  sessionId: string
  runId: string
  kind: AskUserPromptKind
  title: string
  options?: string[]
  askOptions?: AskUserOptionItem[]
  allowCustom?: boolean
  placeholder?: string
  message?: string
  resolve: (value: AskUserAnswerValue) => void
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
  value: AskUserAnswerValue,
): { ok: boolean; message?: string; sessionId?: string } {
  const p = pending.get(requestId)
  if (!p) return { ok: false, message: 'unknown or expired ask request' }
  pending.delete(requestId)
  const sessionId = p.sessionId
  const isArray = Array.isArray(value)
  // null / undefined / empty multi-select array from cancel → undefined (dialog dismiss)
  const cancelled = value === null || value === undefined || (isArray && value.length === 0)
  if (cancelled) {
    p.resolve(undefined)
  } else {
    p.resolve(value)
  }
  const traceText = cancelled
    ? '已取消'
    : isArray
      ? value.join(', ')
      : String(value)
  // Stream-trace row via the request-scoped emitter (captured on the pending
  // prompt) so it survives even if the run context was already torn down.
  p.emit?.({ sessionId, runId: p.runId, kind: 'ask_user_answered', ts: Date.now(), requestId, title: p.title, ok: !cancelled, text: traceText })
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
    askOptions: p.askOptions,
    allowCustom: p.allowCustom,
    placeholder: p.placeholder,
    message: p.message,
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
): Promise<{ event: AgentEvent; answer: AskUserAnswerValue }> {
  const sid = sessionId ?? getCurrentAskUserSessionId()
  const raised = raisePromptIntent(sid, payload)
  if (!raised.ok) throw new Error(`askRaise failed: ${raised.error}`)
  return { event: raised.event, answer: await raised.promise }
}

export type AskUserResult =
  | { ok: true; event: AgentEvent; promise: Promise<AskUserAnswerValue> }
  | { ok: false; error: string }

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

  // A genuinely unattended run (scheduled automation / plugin / scheduler — no
  // human at all) has nobody to answer a card, so fail closed *immediately* with
  // an instruction the model can act on instead of parking the run (issue #7 N4).
  // Attendance is its own marker, NOT the approval mode: a composer run in
  // 跳过/yolo still has a human present, so it MUST be allowed to ask. Keying
  // this on `approvals` was the bug: it disabled asking in exactly the
  // interactive case where the user wanted to answer.
  if (!isRunAttended(ctx.runId)) {
    return { ok: false, error: UNATTENDED_ASK }
  }

  const rec =
    payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const rawKind = rec.kind ?? rec.askKind
  const kind: AskUserPromptKind =
    rawKind === 'input' ||
    rawKind === 'confirm' ||
    rawKind === 'select' ||
    rawKind === 'multi_select'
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
  let askOptions: AskUserOptionItem[] | undefined
  if (Array.isArray(rec.askOptions)) {
    const list: AskUserOptionItem[] = []
    for (const item of rec.askOptions) {
      if (!item || typeof item !== 'object') {
        return { ok: false, error: 'askOptions must be an array of option objects' }
      }
      const raw = item as Record<string, unknown>
      if (typeof raw.label !== 'string' || !raw.label) {
        return { ok: false, error: 'askOptions entries require a label' }
      }
      const opt: AskUserOptionItem = { label: raw.label }
      if (typeof raw.description === 'string') opt.description = raw.description
      if (typeof raw.preview === 'string') opt.preview = raw.preview
      list.push(opt)
    }
    askOptions = list
    if (!options) options = list.map((o) => o.label)
  }
  const allowCustom = typeof rec.allowCustom === 'boolean' ? rec.allowCustom : undefined
  if ((kind === 'select' || kind === 'multi_select') && (!options || options.length < 2)) {
    return { ok: false, error: `${kind} requires at least 2 options` }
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
    askOptions,
    allowCustom,
    placeholder: typeof rec.placeholder === 'string' ? rec.placeholder : undefined,
    message: typeof rec.message === 'string' ? rec.message : undefined,
  }

  const p: PendingAsk = {
    requestId,
    sessionId: ctx.sessionId,
    runId: ctx.runId,
    kind,
    title,
    options,
    askOptions,
    allowCustom,
    placeholder: event.placeholder,
    message: event.message,
    resolve: () => {},
  }
  // Bind the resolver after constructing p so the pending record shape stays a
  // single literal (answer/cancel call p.resolve).
  const promise = new Promise<AskUserAnswerValue>((resolve) => {
    p.resolve = (v) => resolve(v)
  })
  pending.set(requestId, p)
  emitPrompt(p)

  return { ok: true, event, promise }
}

function waitPrompt<T extends AskUserAnswerValue>(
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
