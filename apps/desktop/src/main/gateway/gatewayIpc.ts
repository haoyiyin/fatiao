import { ipcMain, type BrowserWindow } from 'electron'
import { z } from 'zod'
import {
  initGatewayManager,
  status,
  ensureRunning,
  stop,
  getRecentLogs,
} from './gatewayManager'
import { isTrustedSender } from '../agentIpc'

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

const LogsSchema = z.object({
  lines: z.number().int().min(1).max(1000).optional(),
})

type IpcEvent = { senderFrame?: unknown; sender?: unknown }

function gate(e: IpcEvent, getMainWindow: () => BrowserWindow | null): Err | null {
  if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
    return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
  }
  return null
}

// ponytail: config writing is plugin-layer main-side later; v1 exposes
// secret-free stub shapes so the renderer can render the (empty) channels UI.
export function registerGatewayIpc(getMainWindow: () => BrowserWindow | null): void {
  ipcMain.handle('gateway:status', async (e: IpcEvent): Promise<Result<unknown>> => {
    const blocked = gate(e, getMainWindow)
    if (blocked) return blocked
    try {
      return success(status())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('gateway:start', async (e: IpcEvent): Promise<Result<unknown>> => {
    const blocked = gate(e, getMainWindow)
    if (blocked) return blocked
    try {
      await ensureRunning()
      return success(status())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('gateway:stop', async (e: IpcEvent): Promise<Result<unknown>> => {
    const blocked = gate(e, getMainWindow)
    if (blocked) return blocked
    try {
      await stop()
      return success(status())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('gateway:logs', async (e: IpcEvent, params: unknown): Promise<Result<string[]>> => {
    const blocked = gate(e, getMainWindow)
    if (blocked) return blocked
    try {
      const parsed = LogsSchema.safeParse(params ?? {})
      if (!parsed.success) {
        return failure(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
      }
      const lines = parsed.data.lines ?? 200
      return success(getRecentLogs(lines))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // v1 stub — secret-free shape; config writing lands in the plugin layer later.
  ipcMain.handle('gateway:configGet', async (e: IpcEvent): Promise<Result<unknown>> => {
    const blocked = gate(e, getMainWindow)
    if (blocked) return blocked
    return success({ channels: [], hasSecrets: false })
  })

  // ponytail: v1 no-op stub — config writing lands in the plugin layer later.
  ipcMain.handle('gateway:configSet', async (e: IpcEvent): Promise<Result<unknown>> => {
    const blocked = gate(e, getMainWindow)
    if (blocked) return blocked
    return failure('尚未支持', 'E_NOT_IMPLEMENTED')
  })
}

export { initGatewayManager }
