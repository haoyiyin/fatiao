// bots/a2aIpc.ts — the bot-to-bot A2A bus on the wire (#253).
//
//   a2a:traces ({ limit?, botId?, parentSessionId? })  → Result<A2aTrace[]>
//   a2a:invoke ({ callerBotId, targetBotId, … })        → Result<…>
//
// Split out of the retired group-chat IPC when group chat was removed (#276): the
// bus is single-chat infrastructure (`@bot` delegation, `a2a.list_bots` /
// `a2a.send`) and has nothing to do with groups.
//
// Shape copied from `bots/ipc.ts`: async `ipcMain.handle`, the shared
// `{ ok, value } | { ok: false, message, fatiaoCode }` envelope, the main-window
// sender gate, zod params, try/catch so the renderer never sees a thrown handler.
//
// `a2a:invoke` STARTS A RUN, so it is gated exactly like `agent:run` — trusted
// main window only — and the guards that make that safe (hops, cycles, budgets)
// live in `a2a.ts`, not here.

import { ipcMain, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from '../ipcSender'
import {
  type A2aTrace,
  A2A_DEFAULT_TIMEOUT_MS,
  MAX_A2A_HOPS,
  invokeA2a,
  readA2aTraces,
} from './a2a'

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function failure(message: string, fatiaoCode?: string): Err {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

const BotIdSchema = z.string().min(1).max(64)

const TracesParamsSchema = z
  .object({
    limit: z.number().int().min(1).max(2_000).optional(),
    botId: BotIdSchema.optional(),
    parentSessionId: z.string().min(1).max(128).optional(),
  })
  .strict()
  .optional()

const InvokeParamsSchema = z
  .object({
    callerBotId: BotIdSchema,
    targetBotId: BotIdSchema,
    message: z.string().min(1).max(32_768),
    parentSessionId: z.string().min(1).max(128).optional(),
    hopChain: z.array(BotIdSchema).max(8).optional(),
    maxHops: z.number().int().min(1).max(8).optional(),
    timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  })
  .strict()

function invalidParams(error: z.ZodError): Err {
  const issues = (error.issues as { path: readonly PropertyKey[]; message: string }[])
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path
        .map((part) => (typeof part === 'symbol' ? String(part.description ?? '?') : String(part)))
        .join('.')
      return `${path || '(root)'}: ${issue.message}`
    })
    .join('; ')
  return failure(`拒绝：参数不合法（${issues}）`, 'E_INVALID_PARAMS')
}

const DEFAULT_TIMEOUT_MS = A2A_DEFAULT_TIMEOUT_MS
const DEFAULT_MAX_HOPS = MAX_A2A_HOPS

// ── Host state (injected at registration, like every other feature module) ──

let getMainWindowFn: (() => BrowserWindow | null) | undefined
let getDataRootFn: (() => string) | undefined

function guard(e: { senderFrame?: unknown; sender?: unknown }): boolean {
  return isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)
}
function guardFailure(): Err {
  return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
}
function currentDataRoot(): string {
  try {
    return getDataRootFn?.() ?? ''
  } catch {
    return ''
  }
}
function noDataRoot(): Err {
  return failure('A2A 需要数据根目录，当前不可用', 'E_NO_DATA_ROOT')
}

export function registerA2aIpc(
  getMainWindow: () => BrowserWindow | null,
  getDataRoot: () => string,
): void {
  getMainWindowFn = getMainWindow
  getDataRootFn = getDataRoot

  ipcMain.handle('a2a:traces', async (e, params: unknown): Promise<Result<A2aTrace[]>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = TracesParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      return { ok: true, value: readA2aTraces(dataRoot, parsed.data ?? {}) }
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error))
    }
  })

  ipcMain.handle('a2a:invoke', async (e, params: unknown): Promise<Result<unknown>> => {
    try {
      if (!guard(e)) return guardFailure()
      const dataRoot = currentDataRoot()
      if (!dataRoot) return noDataRoot()
      const parsed = InvokeParamsSchema.safeParse(params)
      if (!parsed.success) return invalidParams(parsed.error)
      const p = parsed.data
      const res = await invokeA2a({
        dataRoot,
        callerBotId: p.callerBotId,
        targetBotId: p.targetBotId,
        message: p.message,
        ...(p.parentSessionId ? { parentSessionId: p.parentSessionId } : {}),
        ...(p.hopChain ? { hopChain: p.hopChain } : {}),
        ...(p.maxHops !== undefined ? { maxHops: p.maxHops } : { maxHops: DEFAULT_MAX_HOPS }),
        ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : { timeoutMs: DEFAULT_TIMEOUT_MS }),
      })
      return res.ok
        ? { ok: true, value: { reply: res.reply, targetBotId: res.targetBotId, trace: res.trace } }
        : { ok: false, message: res.message, fatiaoCode: res.code }
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error))
    }
  })
}
