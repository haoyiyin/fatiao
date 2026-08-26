import { ipcMain, type IpcMainInvokeEvent, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from './agentIpc'
import { capabilityEnabled } from './pluginHost/capabilityRegistry'
import {
  listMemoryEntries,
  removeMemoryEntry,
  replaceMemoryEntry,
  MemoryListResult,
} from './memoryStore'

// ── Result types ──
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

// belt and suspenders: if an error message leaks file-system paths, scrub it
const PATH_LEAK = /[A-Za-z]:\\|[\\/](Users|home|usr|var|tmp|etc|opt)[\\/]/

function sanitize(msg: string, fallback: string): string {
  return PATH_LEAK.test(msg) ? fallback : msg
}

// ── Zod schema ──
const RemoveSchema = z.object({
  target: z.enum(['user', 'memory', 'failure']),
  content: z.string().min(1).max(64000),
})

const ReplaceSchema = z.object({
  target: z.enum(['user', 'memory', 'failure']),
  content: z.string().min(1).max(64000),
  newText: z.string().min(1).max(64000),
})

export function registerMemoryIpc(
  dataRoot: string,
  getMainWindow: () => BrowserWindow | null,
): void {
  ipcMain.handle('memory:list', async (e: IpcMainInvokeEvent): Promise<Result<MemoryListResult>> => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    }
    if (!capabilityEnabled(dataRoot, 'memory')) {
      return failure('memory capability disabled', 'E_DISABLED')
    }
    try {
      return success(listMemoryEntries(dataRoot))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return failure(sanitize(msg, 'Failed to list memory'), 'E_IO')
    }
  })

  ipcMain.handle(
    'memory:remove',
    async (
      _e,
      params: unknown,
    ): Promise<Result<{ removed: boolean; sqliteReconciled?: boolean }>> => {
      if (!isTrustedSender(_e.senderFrame ?? _e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      if (!capabilityEnabled(dataRoot, 'memory')) {
        return failure('memory capability disabled', 'E_DISABLED')
      }
      try {
        const parsed = RemoveSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID')
        const result = removeMemoryEntry(dataRoot, parsed.data.target, parsed.data.content)
        return success(result)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        // map not found → E_NOT_FOUND if message suggests
        const code = /not found|no matching/i.test(msg) ? 'E_NOT_FOUND' : 'E_IO'
        const fallback = code === 'E_NOT_FOUND' ? 'Memory entry not found' : 'Failed to remove memory'
        return failure(sanitize(msg, fallback), code)
      }
    },
  )

  ipcMain.handle(
    'memory:replace',
    async (
      _e,
      params: unknown,
    ): Promise<Result<{ replaced: boolean; sqliteReconciled?: boolean }>> => {
      if (!isTrustedSender(_e.senderFrame ?? _e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      if (!capabilityEnabled(dataRoot, 'memory')) {
        return failure('memory capability disabled', 'E_DISABLED')
      }
      try {
        const parsed = ReplaceSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID')
        const result = replaceMemoryEntry(
          dataRoot,
          parsed.data.target,
          parsed.data.content,
          parsed.data.newText,
        )
        return success(result)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const code = /not found|no matching/i.test(msg) ? 'E_NOT_FOUND' : 'E_IO'
        const fallback =
          code === 'E_NOT_FOUND' ? 'Memory entry not found' : 'Failed to replace memory'
        return failure(sanitize(msg, fallback), code)
      }
    },
  )
}
