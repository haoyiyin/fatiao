import { ipcMain, BrowserWindow } from 'electron'
import { isTrustedSender } from './agentIpc'

// Maximize-state sync: forward native maximize/unmaximize to the renderer so the
// fake title bar's icon stays correct even when the OS maximizes the window
// (snap, double-click title area) without going through our toggle button.
// WeakSet makes hook idempotent per window; recreated windows re-hook on next use.
const hooked = new WeakSet<BrowserWindow>()

function hookMaximizeEvents(win: BrowserWindow | null): void {
  if (!win || hooked.has(win)) return
  hooked.add(win)
  const notify = (): void => {
    if (win.isDestroyed()) return
    win.webContents.send('window:maximized-changed', { maximized: win.isMaximized() })
  }
  win.on('maximize', notify)
  win.on('unmaximize', notify)
}

export function registerWindowIpc(getMainWindow: () => BrowserWindow | null): void {
  hookMaximizeEvents(getMainWindow())
  ipcMain.handle('window:minimize', async (e) => {
    const win = getMainWindow()
    if (!win || !isTrustedSender(e.senderFrame ?? e.sender, win.webContents)) {
      return { ok: false }
    }
    win.minimize()
    return { ok: true }
  })

  ipcMain.handle('window:maximizeToggle', async (e) => {
    const win = getMainWindow()
    if (!win || !isTrustedSender(e.senderFrame ?? e.sender, win.webContents)) {
      return { ok: false }
    }
    hookMaximizeEvents(win)
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return { ok: true, maximized: win.isMaximized() }
  })

  ipcMain.handle('window:close', async (e) => {
    const win = getMainWindow()
    if (!win || !isTrustedSender(e.senderFrame ?? e.sender, win.webContents)) {
      return { ok: false }
    }
    // Close-to-tray interceptor in index.ts hides instead of destroying.
    win.close()
    return { ok: true }
  })

  ipcMain.handle('window:isMaximized', async (e) => {
    const win = getMainWindow()
    if (!win || !isTrustedSender(e.senderFrame ?? e.sender, win.webContents)) {
      return { ok: false }
    }
    hookMaximizeEvents(win)
    return { ok: true, maximized: win.isMaximized() }
  })
}
