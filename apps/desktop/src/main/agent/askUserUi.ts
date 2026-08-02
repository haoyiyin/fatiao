/**
 * Electron host UI for ask_user_question HITL.
 * select/input/confirm → renderer Modal via agent:log kind=ask_user + agent:answer.
 * Package @juicesharp/rpiv-ask-user-question kept as dep/schema reference;
 * runtime uses native askUserTool (package TLA+pi-tui not loadable in Electron CJS).
 */
import { randomUUID } from 'crypto'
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
}

const pending = new Map<string, PendingAsk>()

let getMainWindow: (() => BrowserWindow | null) | null = null
let currentSession: { sessionId: string; runId: string } | null = null
let emitFn: ((e: AgentEvent) => void) | null = null

export function setAskUserWindowGetter(fn: () => BrowserWindow | null): void {
  getMainWindow = fn
}

export function beginAskUserRunContext(
  sessionId: string,
  runId: string,
  emit: (e: AgentEvent) => void,
): void {
  currentSession = { sessionId, runId }
  emitFn = emit
}

export function endAskUserRunContext(): void {
  // Reject any leftover prompts for this run
  for (const [id, p] of pending) {
    if (currentSession && p.runId === currentSession.runId) {
      p.resolve(undefined)
      pending.delete(id)
    }
  }
  currentSession = null
  emitFn = null
}

export function answerAskUser(
  requestId: string,
  value: string | boolean | null | undefined,
): { ok: boolean; message?: string } {
  const p = pending.get(requestId)
  if (!p) return { ok: false, message: 'unknown or expired ask request' }
  pending.delete(requestId)
  // null / undefined from cancel → undefined (dialog dismiss)
  if (value === null || value === undefined) {
    p.resolve(undefined)
  } else {
    p.resolve(value)
  }
  return { ok: true }
}

function emitPrompt(p: PendingAsk): void {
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
  if (emitFn) {
    emitFn(event)
    return
  }
  // fallback if mid-run context missing
  getMainWindow?.()?.webContents.send('agent:log', event)
}

function waitPrompt<T extends string | boolean | undefined>(
  kind: AskUserPromptKind,
  title: string,
  extra: { options?: string[]; placeholder?: string; message?: string } = {},
): Promise<T> {
  const ctx = currentSession
  if (!ctx || !emitFn) {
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
 */
export function createFatiaoExtensionUIContext(): {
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
    select: (title, options) => waitPrompt<string | undefined>('select', title, { options }),
    confirm: async (title, message) => {
      const v = await waitPrompt<boolean | undefined>('confirm', title, { message })
      return v === true
    },
    input: (title, placeholder) =>
      waitPrompt<string | undefined>('input', title, { placeholder: placeholder ?? '' }),
    notify: (message, type) => {
      const ctx = currentSession
      if (!ctx || !emitFn) return
      emitFn({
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

