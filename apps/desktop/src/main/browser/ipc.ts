import { ipcMain, BrowserWindow } from 'electron'
import { z } from 'zod'
import { browserViewHost, type BrowserState } from './browserViewHost'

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

let getMainWindow: (() => BrowserWindow | null) | null = null

export function registerBrowserIpc(getWin: () => BrowserWindow | null): void {
  getMainWindow = getWin

  browserViewHost.setBroadcast((state) => {
    const wnd = getMainWindow?.()
    if (wnd && !wnd.isDestroyed()) {
      wnd.webContents.send('browser:state', state)
    }
  })

  ipcMain.handle('browser:attach', async (): Promise<Result<BrowserState>> => {
    try {
      return success(browserViewHost.attachToWindow(getMainWindow?.() ?? null))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  const BoundsParams = z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  })

  ipcMain.handle('browser:setBounds', async (_e, params: unknown): Promise<Result<BrowserState>> => {
    try {
      const parsed = BoundsParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(browserViewHost.setBounds(parsed.data))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  const NavigateParams = z.object({ url: z.string() })

  ipcMain.handle('browser:navigate', async (_e, params: unknown): Promise<Result<undefined>> => {
    try {
      const parsed = NavigateParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const res = browserViewHost.navigate(parsed.data.url)
      if (!res.ok) return failure(res.message)
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:back', async (): Promise<Result<undefined>> => {
    try {
      browserViewHost.goBack()
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:forward', async (): Promise<Result<undefined>> => {
    try {
      browserViewHost.goForward()
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:reload', async (): Promise<Result<undefined>> => {
    try {
      browserViewHost.reload()
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:stop', async (): Promise<Result<undefined>> => {
    try {
      browserViewHost.stop()
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle(
    'browser:openLocalFile',
    async (): Promise<Result<{ canceled: true } | { url: string; fileName: string }>> => {
      try {
        return await browserViewHost.openLocalFile()
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    }
  )

  ipcMain.handle('browser:getState', async (): Promise<Result<BrowserState>> => {
    try {
      return success(browserViewHost.getState())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
