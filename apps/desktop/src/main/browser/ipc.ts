import { ipcMain, BrowserWindow } from 'electron'
import { z } from 'zod'
import { browserViewHost, type BrowserState } from './browserViewHost'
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

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

let getMainWindow: (() => BrowserWindow | null) | null = null

function trusted(e: Electron.IpcMainInvokeEvent): boolean {
  return isTrustedSender(e.senderFrame ?? e.sender, getMainWindow?.()?.webContents)
}

export function registerBrowserIpc(getWin: () => BrowserWindow | null): void {
  getMainWindow = getWin

  browserViewHost.setGetWindow(getWin)
  browserViewHost.setReveal(() => {
    const wnd = getMainWindow?.()
    if (wnd && !wnd.isDestroyed()) {
      wnd.webContents.send('browser:reveal')
    }
  })

  browserViewHost.setBroadcast((state) => {
    const wnd = getMainWindow?.()
    if (wnd && !wnd.isDestroyed()) {
      wnd.webContents.send('browser:state', state)
    }
  })

  ipcMain.handle('browser:attach', async (e): Promise<Result<BrowserState>> => {
    if (!trusted(e)) return failure('Untrusted sender')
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

  ipcMain.handle('browser:setBounds', async (e, params: unknown): Promise<Result<BrowserState>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = BoundsParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(browserViewHost.setBounds(parsed.data))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  const NavigateParams = z.object({ url: z.string() })

  ipcMain.handle('browser:navigate', async (e, params: unknown): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = NavigateParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const attached = browserViewHost.ensureAttached()
      if (!attached.ok) return failure(attached.message)
      if (attached.created) {
        // Newly created view needs a tick to wire before navigate.
        await new Promise((r) => setTimeout(r, 0))
      }
      const res = browserViewHost.navigate(parsed.data.url)
      if (!res.ok) return failure(res.message)
      browserViewHost.reveal()
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:back', async (e): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      browserViewHost.goBack()
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:forward', async (e): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      browserViewHost.goForward()
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:reload', async (e): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      browserViewHost.reload()
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:stop', async (e): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      browserViewHost.stop()
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle(
    'browser:openLocalFile',
    async (e): Promise<Result<{ canceled: true } | { url: string; fileName: string }>> => {
      if (!trusted(e)) return failure('Untrusted sender')
      try {
        return await browserViewHost.openLocalFile()
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    }
  )

  ipcMain.handle('browser:getState', async (e): Promise<Result<BrowserState>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      return success(browserViewHost.getState())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
