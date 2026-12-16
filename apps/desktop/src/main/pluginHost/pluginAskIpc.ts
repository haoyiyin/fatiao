// pluginAskIpc.ts — plugin UI custom ask_user (capability-gated: askUser).
//
// Fail-closed: `pluginAsk:raise` is allowed only when SOME enabled plugin
// declares `askUser: true` in its capabilities. Otherwise denied with
// E_ASK_DISABLED. (Never trust the renderer — the gate lives in MAIN.)
//
// Round-trip:
//   renderer (plugin client) ──pluginAsk:raise──▶ MAIN
//     MAIN validates + gates, mints askId, stores a pending promise, and
//     forwards the prompt to the SAME renderer via 'pluginAsk:show'.
//   renderer modal ──pluginAsk:answer {askId, indices}──▶ MAIN
//     MAIN validates the indices, resolves the pending promise, and caches
//     the answer in a Map<askId, answer>.
//   renderer (plugin caller) ──pluginAsk:result {askId}──▶ MAIN
//     MAIN returns the cached answer, or awaits the pending promise if the
//     user has not answered yet.
//
// ipcMain + WebContents are injected (not imported at top level) so this
// module stays free of a runtime electron import and remains unit-testable
// under plain node.

import { randomUUID } from 'crypto'
import { z } from 'zod'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { capabilityEnabled } from './capabilityRegistry'
import { isTrustedSenderForEvent } from '../ipcSender'

type WebContents = import('electron').WebContents

export type PluginAskPrompt = {
  askId: string
  title: string
  message?: string
  options: string[]
  multiSelect: boolean
}

export type PluginAskAnswer = {
  indices: number[]
  values: string[]
  multiSelect: boolean
}

type PendingAsk = {
  promise: Promise<PluginAskAnswer>
  resolve: (a: PluginAskAnswer) => void
  options: string[]
  multiSelect: boolean
  timer?: ReturnType<typeof setTimeout>
}

// ── Result types (mirrors todoIpc) ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

// ── State ──
// One real pair of maps for the running app; the selfcheck imports the module
// state directly (module-level maps, reset between scenarios).
export const DEFAULT_ASK_TIMEOUT_MS = 5 * 60 * 1000
export const ANSWERS_TTL_MS = 10 * 60 * 1000
export const ANSWERS_MAX = 200

const pending = new Map<string, PendingAsk>()
type CachedAnswer = { answer: PluginAskAnswer; at: number }
const answers = new Map<string, CachedAnswer>()

let defaultAskTimeoutMs = DEFAULT_ASK_TIMEOUT_MS
let answersTtlMs = ANSWERS_TTL_MS
let answersMax = ANSWERS_MAX

function pruneAnswers(now = Date.now()): void {
  for (const [id, entry] of answers) {
    if (now - entry.at >= answersTtlMs) answers.delete(id)
  }
  while (answers.size > answersMax) {
    const oldest = answers.keys().next().value
    if (oldest === undefined) break
    answers.delete(oldest)
  }
}

function cacheAnswer(askId: string, answer: PluginAskAnswer): void {
  pruneAnswers()
  if (answers.has(askId)) answers.delete(askId)
  answers.set(askId, { answer, at: Date.now() })
  pruneAnswers()
}

function getCachedAnswer(askId: string): PluginAskAnswer | undefined {
  pruneAnswers()
  return answers.get(askId)?.answer
}

function clearPending(askId: string): void {
  const p = pending.get(askId)
  if (p?.timer) clearTimeout(p.timer)
  pending.delete(askId)
}

/** Fail-closed askUser capability gate. */
export function pluginAskGateAllows(dataRoot: string | undefined): boolean {
  return capabilityEnabled(dataRoot, 'askUser')
}

// ── Zod schemas ──
export const AskRaiseSchema = z.object({
  title: z.string().min(1).max(200),
  message: z.string().max(2000).optional(),
  options: z.array(z.string().min(1).max(500)).min(2).max(20),
  multiSelect: z.boolean().optional(),
  timeoutMs: z.number().int().min(1000).max(600000).optional(),
})

const AskAnswerSchema = z.object({
  askId: z.string().min(1),
  indices: z.array(z.number().int().min(0)).max(20),
})

const AskResultSchema = z.object({ askId: z.string().min(1) })

function deny(code: string, msg: string): Err {
  return failure(msg, code)
}

function validateIndices(options: string[], multiSelect: boolean, indices: number[]): Err | null {
  if (indices.length === 0) return null // treated as cancel/dismiss
  if (indices.some((i) => !Number.isInteger(i) || i < 0 || i >= options.length)) {
    return deny('E_BAD_ARG', 'index out of range')
  }
  if (!multiSelect && indices.length !== 1) {
    return deny('E_BAD_ARG', 'single-select needs exactly one index')
  }
  return null
}

export function registerPluginAskIpc(dataRoot: string, ipcMain: IpcMain): void {
  // Renderer (plugin client) raises a custom ask.
  ipcMain.handle(
    'pluginAsk:raise',
    (event: IpcMainInvokeEvent, params: unknown): Result<{ askId: string }> => {
      if (!isTrustedSenderForEvent(event)) {
        return deny('E_UNTRUSTED_SENDER', 'Untrusted sender')
      }
      if (!pluginAskGateAllows(dataRoot)) {
        return deny('E_ASK_DISABLED', 'askUser capability disabled')
      }
      const parsed = AskRaiseSchema.safeParse(params ?? {})
      if (!parsed.success) return deny('E_INVALID', formatZodError(parsed.error))
      const { title, message, options, multiSelect = false, timeoutMs } = parsed.data

      const askId = randomUUID()
      let resolveFn!: (a: PluginAskAnswer) => void
      const promise = new Promise<PluginAskAnswer>((res) => {
        resolveFn = res
      })
      const timer = setTimeout(() => {
        if (pending.has(askId)) {
          const cancelled: PluginAskAnswer = { indices: [], values: [], multiSelect }
          cacheAnswer(askId, cancelled)
          clearPending(askId)
          resolveFn(cancelled)
        }
      }, timeoutMs ?? defaultAskTimeoutMs)
      pending.set(askId, { promise, resolve: resolveFn, options, multiSelect, timer })

      ;(event.sender as WebContents).send('pluginAsk:show', {
        askId,
        title,
        message,
        options,
        multiSelect,
      } satisfies PluginAskPrompt)

      return success({ askId })
    },
  )

  // Renderer (modal) submits the chosen indices.
  ipcMain.handle(
    'pluginAsk:answer',
    (event: IpcMainInvokeEvent, params: unknown): Result<{ askId: string }> => {
      if (!isTrustedSenderForEvent(event)) {
        return deny('E_UNTRUSTED_SENDER', 'Untrusted sender')
      }
      const parsed = AskAnswerSchema.safeParse(params ?? {})
      if (!parsed.success) return deny('E_INVALID', formatZodError(parsed.error))
      const { askId, indices } = parsed.data
      const p = pending.get(askId)
      if (!p) {
        // Already answered or expired: idempotent no-op if cached, else unknown.
        if (getCachedAnswer(askId)) return success({ askId })
        return deny('E_ASK_UNKNOWN', 'unknown or expired ask')
      }
      const bad = validateIndices(p.options, p.multiSelect, indices)
      if (bad) return bad
      const values = indices.map((i) => p.options[i])
      const answer: PluginAskAnswer = { indices, values, multiSelect: p.multiSelect }
      cacheAnswer(askId, answer)
      clearPending(askId)
      p.resolve(answer)
      return success({ askId })
    },
  )

  // Renderer (plugin caller) awaits the answer by askId.
  ipcMain.handle(
    'pluginAsk:result',
    async (event: IpcMainInvokeEvent, params: unknown): Promise<Result<PluginAskAnswer>> => {
      if (!isTrustedSenderForEvent(event)) {
        return deny('E_UNTRUSTED_SENDER', 'Untrusted sender')
      }
      const parsed = AskResultSchema.safeParse(params ?? {})
      if (!parsed.success) return deny('E_INVALID', formatZodError(parsed.error))
      const { askId } = parsed.data
      const cached = getCachedAnswer(askId)
      if (cached) return success(cached)
      const p = pending.get(askId)
      if (!p) return deny('E_ASK_UNKNOWN', 'unknown or expired ask')
      const answer = await p.promise
      return success(answer)
    },
  )
}

/** Test helper: drop all in-flight + cached asks. */
export function resetPluginAskState(): void {
  for (const id of [...pending.keys()]) clearPending(id)
  answers.clear()
}

/** Test helper: reset state + override bounds for deterministic selfchecks. */
export function configurePluginAskForTest(opts: {
  defaultTimeoutMs?: number
  answersTtlMs?: number
  answersMax?: number
} = {}): void {
  resetPluginAskState()
  defaultAskTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS
  answersTtlMs = opts.answersTtlMs ?? ANSWERS_TTL_MS
  answersMax = opts.answersMax ?? ANSWERS_MAX
}

/** Test helper: inspect current map sizes (after pruning expired answers). */
export function pluginAskStateForTest(): { pending: number; answers: number } {
  pruneAnswers()
  return { pending: pending.size, answers: answers.size }
}
