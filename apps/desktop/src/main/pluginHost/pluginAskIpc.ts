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
const pending = new Map<string, PendingAsk>()
const answers = new Map<string, PluginAskAnswer>()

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
      const timer = timeoutMs
        ? setTimeout(() => {
            if (pending.has(askId)) {
              const cancelled: PluginAskAnswer = { indices: [], values: [], multiSelect }
              answers.set(askId, cancelled)
              clearPending(askId)
              resolveFn(cancelled)
            }
          }, timeoutMs)
        : undefined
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
    (_e: IpcMainInvokeEvent, params: unknown): Result<{ askId: string }> => {
      const parsed = AskAnswerSchema.safeParse(params ?? {})
      if (!parsed.success) return deny('E_INVALID', formatZodError(parsed.error))
      const { askId, indices } = parsed.data
      const p = pending.get(askId)
      if (!p) {
        // Already answered or expired: idempotent no-op if cached, else unknown.
        if (answers.has(askId)) return success({ askId })
        return deny('E_ASK_UNKNOWN', 'unknown or expired ask')
      }
      const bad = validateIndices(p.options, p.multiSelect, indices)
      if (bad) return bad
      const values = indices.map((i) => p.options[i])
      const answer: PluginAskAnswer = { indices, values, multiSelect: p.multiSelect }
      answers.set(askId, answer)
      clearPending(askId)
      p.resolve(answer)
      return success({ askId })
    },
  )

  // Renderer (plugin caller) awaits the answer by askId.
  ipcMain.handle(
    'pluginAsk:result',
    async (_e: IpcMainInvokeEvent, params: unknown): Promise<Result<PluginAskAnswer>> => {
      const parsed = AskResultSchema.safeParse(params ?? {})
      if (!parsed.success) return deny('E_INVALID', formatZodError(parsed.error))
      const { askId } = parsed.data
      const cached = answers.get(askId)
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
