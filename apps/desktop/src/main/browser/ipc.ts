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
  browserViewHost.setReveal((tabId?: string) => {
    if (!tabId) return
    const wnd = getMainWindow?.()
    if (wnd && !wnd.isDestroyed()) {
      wnd.webContents.send('browser:reveal', { tabId })
    }
  })

  browserViewHost.setBroadcast((state) => {
    const wnd = getMainWindow?.()
    if (wnd && !wnd.isDestroyed()) {
      wnd.webContents.send('browser:state', state)
    }
  })

  const TabIdParams = z.object({ tabId: z.string().min(1) })
  const CreateParams = z.object({ 
    url: z.string().min(1).optional(),
    botId: z.string().min(1).max(128).optional(),
  })
  const BoundsParams = z.object({
    tabId: z.string().min(1),
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  })
  const NavigateParams = z.object({ tabId: z.string().min(1), url: z.string().min(1) })

  ipcMain.handle('browser:create', async (e, params: unknown): Promise<Result<{ tabId: string; state: BrowserState }>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = CreateParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const res = browserViewHost.createTab(parsed.data.url, { botId: parsed.data.botId })
      if (!res.ok) return failure(res.message)
      return success({ tabId: res.tabId, state: res.state })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:close', async (e, params: unknown): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = TabIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      browserViewHost.destroyTab(parsed.data.tabId)
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:focus', async (e, params: unknown): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = TabIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const res = browserViewHost.focusTab(parsed.data.tabId)
      if (!res.ok) return failure(res.message)
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:attach', async (e, params: unknown): Promise<Result<BrowserState>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = TabIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      // Attach does NOT create. setGetWindow already set above; the pool
      // uses getWindowFn for later setBounds, so no attachToWindow call.
      const state = browserViewHost.getState(parsed.data.tabId)
      if (state.tabId !== parsed.data.tabId) return failure('Unknown tab')
      return success(state)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:setBounds', async (e, params: unknown): Promise<Result<BrowserState>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = BoundsParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const { tabId, x, y, width, height } = parsed.data
      const state = browserViewHost.setBoundsTab(tabId, { x, y, width, height })
      return success(state)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:navigate', async (e, params: unknown): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = NavigateParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      // Resolve address bar input (handles plain search keywords)
      const resolved = browserViewHost.resolveAddressBarUrl(parsed.data.url)
      if (!resolved.ok) return failure(resolved.message)
      const res = await browserViewHost.navigateTab(parsed.data.tabId, resolved.url)
      if (!res.ok) return failure(res.message || 'Browser not attached')
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:back', async (e, params: unknown): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = TabIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      if (browserViewHost.getState(parsed.data.tabId).tabId !== parsed.data.tabId) {
        return failure('Unknown tab')
      }
      browserViewHost.goBackTab(parsed.data.tabId)
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:forward', async (e, params: unknown): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = TabIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      if (browserViewHost.getState(parsed.data.tabId).tabId !== parsed.data.tabId) {
        return failure('Unknown tab')
      }
      browserViewHost.goForwardTab(parsed.data.tabId)
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:reload', async (e, params: unknown): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = TabIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      if (browserViewHost.getState(parsed.data.tabId).tabId !== parsed.data.tabId) {
        return failure('Unknown tab')
      }
      browserViewHost.reloadTab(parsed.data.tabId)
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:stop', async (e, params: unknown): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = TabIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      if (browserViewHost.getState(parsed.data.tabId).tabId !== parsed.data.tabId) {
        return failure('Unknown tab')
      }
      browserViewHost.stopTab(parsed.data.tabId)
      return success(undefined)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('browser:getState', async (e, params: unknown): Promise<Result<BrowserState>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = TabIdParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const state = browserViewHost.getState(parsed.data.tabId)
      if (state.tabId !== parsed.data.tabId) return failure('Unknown tab')
      return success(state)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
