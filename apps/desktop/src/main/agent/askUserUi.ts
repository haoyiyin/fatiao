/**
 * Electron host UI for ask_user_question HITL.
 * select/input/confirm → renderer Modal via agent:log kind=ask_user + agent:answer.
 * Runtime: native askUserTool (no external ask-user package / pi-tui).
 *
 * Multi-session by Map<sessionId, RunCtx> + AsyncLocalStorage (mirrors todoStore pattern).
 */
import { randomUUID } from 'crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { BrowserWindow } from 'electron'
import type { AgentEvent } from './types'

export type AskUserPromptKind = 'select' | 'input' | 'confirm'

export type PendingAsk = {
  requestId: string
  sessionId: string
  runId: string
  kind: AskUserPromptKind
  title: string
  options?: string[]
  placeholder?: string
  message?: string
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

function waitPrompt<T extends string | boolean | undefined>(
  sessionId: string,
  kind: AskUserPromptKind,
  title: string,
  extra: { options?: string[]; placeholder?: string; message?: string } = {},
): Promise<T> {
  const ctx = contexts.get(sessionId)
  if (!ctx) {
    return Promise.resolve(undefined as T)
  }
  const requestId = randomUUID()
  return new Promise<T>((resolve) => {
    const p: PendingAsk = {
      requestId,
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      kind,
      title,
      options: extra.options,
      placeholder: extra.placeholder,
      message: extra.message,
      resolve: (v) => resolve(v as T),
    }
    pending.set(requestId, p)
    emitPrompt(p)
  })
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
