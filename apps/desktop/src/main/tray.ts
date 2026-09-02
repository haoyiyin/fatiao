import { app, Menu, Tray, nativeImage, Notification } from 'electron'
import type { BrowserWindow } from 'electron'
import { join } from 'path'
import { existsSync } from 'fs'
import { setApprovalPendingNotify } from './agent/approvalQueue'

// Tray owns the native tray. Quit state is owned by index.ts and flows in via
// requestQuit — the tray never imports index.ts (circular reference).
type TrayOptions = {
  getMainWindow: () => BrowserWindow | null
  requestQuit: () => void
}

let tray: Tray | null = null
let locale: string | null = null
let getMainWindowRef: () => BrowserWindow | null = () => null
let requestQuitRef: () => void = () => {}
// Guards against stacking multiple approval notifications while the window stays
// hidden (repeated approving-required events in the hidden state).
let approvalNotified = false

// zh/en mini dictionary — 3 keys, no theme pack. locale is assumed zh-prefixed
// for Chinese, everything else falls back to en; default is app.getLocale().
const dictionary: Record<'zh' | 'en', { show: string; quit: string; approval: string }> = {
  zh: { show: '显示主窗', quit: '退出', approval: '有操作等待审批' },
  en: { show: 'Show', quit: 'Quit', approval: 'Action awaiting approval' },
}

function resolveTrayIcon(): Electron.NativeImage | null {
  const candidates = [
    join(__dirname, '../../build/icon.ico'),
    join(app.getAppPath(), 'build/icon.ico'),
    join(app.getAppPath(), 'build/icon.png'),
  ]
  const path = candidates.find((p) => existsSync(p))
  if (!path) return null
  const img = nativeImage.createFromPath(path)
  return img.isEmpty() ? null : img
}

function resolveLocale(loc?: string | null): 'zh' | 'en' {
  const l = (loc ?? app.getLocale()).toLowerCase()
  return l.startsWith('zh') ? 'zh' : 'en'
}

function showMainWindow(): void {
  const win = getMainWindowRef()
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

// When an approval parks and the window is hidden, the user has no way to see
// the prompt. Fire an OS notification (plus win32 balloon) to recall attention.
function notifyApprovalPending(): void {
  const win = getMainWindowRef()
  if (win && !win.isDestroyed() && win.isVisible()) return
  // OS notifications unsupported (e.g. some headless/CI) → nothing to show.
  if (!Notification.isSupported()) return
  // Notification already on screen for the hidden state; don't stack another.
  if (approvalNotified) return
  const t = dictionary[resolveLocale(locale)]
  const title = 'Fatiao'
  const body = t.approval
  approvalNotified = true
  const n = new Notification({ title, body })
  n.on('click', () => {
    approvalNotified = false
    showMainWindow()
  })
  n.on('close', () => {
    approvalNotified = false
  })
  n.show()
  if (process.platform === 'win32') {
    try {
      tray?.displayBalloon({ title, content: body, iconType: 'info' })
    } catch {
      // balloon unsupported → OS Notification is enough
    }
  }
}

function rebuildMenu(): void {
  if (!tray) return
  const t = dictionary[resolveLocale(locale)]
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: t.show, click: showMainWindow },
      { type: 'separator' },
      { label: t.quit, click: () => requestQuitRef() },
    ]),
  )
}

export function setupTray(opts: TrayOptions): void {
  getMainWindowRef = opts.getMainWindow
  requestQuitRef = opts.requestQuit
  // Register before the icon early-return so headless-to-tray still recalls the
  // hidden window via OS Notification even when no tray icon asset exists.
  setApprovalPendingNotify(notifyApprovalPending)
  const icon = resolveTrayIcon()
  if (!icon) return // no icon asset → no tray; app still runs headless-to-tray
  tray = new Tray(icon)
  tray.setToolTip('Fatiao')
  rebuildMenu()
  // win32 convention: single-click restores/focuses the window.
  tray.on('click', showMainWindow)
}

export function setTrayLocale(loc: string): void {
  locale = loc
  rebuildMenu()
}

export function destroyTray(): void {
  setApprovalPendingNotify(null)
  if (tray) {
    tray.destroy()
    tray = null
  }
}
