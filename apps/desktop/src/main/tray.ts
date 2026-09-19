import { app, Menu, Tray, nativeImage, Notification } from 'electron'
import type { BrowserWindow } from 'electron'
import { join } from 'path'
import { existsSync } from 'fs'
import { setApprovalPendingNotify, setApprovalResolvedNotify } from './agent/approvalQueue'
import { bounce, cancelBounce, setBadge } from './dock'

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

// macOS Dock attention: a bounce id from dock.bounce() (-1 when none) so the
// bounce can be cancelled once the user actually sees the window. Off darwin
// the helpers are no-ops and this stays -1.
let dockBounceId = -1

// zh/en mini dictionary — 3 keys, no theme pack. locale is assumed zh-prefixed
// for Chinese, everything else falls back to en; default is app.getLocale().
const dictionary: Record<'zh' | 'en', { show: string; quit: string; approval: string }> = {
  zh: { show: '显示主窗', quit: '退出', approval: '有操作等待审批' },
  en: { show: 'Show', quit: 'Quit', approval: 'Action awaiting approval' },
}

// Platform-explicit tray icon candidates, in priority order.
//
// macOS: a monochrome *template* PNG is what the menu bar needs (the OS
// re-tints it for light/dark bars). It must be tried FIRST — an .ico decodes to
// an EMPTY nativeImage on darwin, so the old .ico-first order made setupTray
// early-return and left a close-to-tray app reachable only from the Dock
// (audit P15). Packaged assets live in extraResources at
// process.resourcesPath/tray/ (nativeImage cannot reliably read a .png from
// inside app.asar); the dev tree keeps them under <appPath>/build/.
//
// win32: the shipped multi-resolution .ico stays first (unchanged behaviour);
// the template PNG is only a fallback and is never marked as a template.
//
// Pure on purpose so tray.selfcheck.mjs can assert the ordering without
// loading Electron.
export function trayIconCandidates(
  platform: NodeJS.Platform,
  resourcesPath: string,
  appPath: string,
): string[] {
  if (platform === 'win32') {
    return [
      join(appPath, 'build/icon.ico'),
      join(resourcesPath, 'tray/trayTemplate.png'),
      join(appPath, 'build/trayTemplate.png'),
      join(appPath, 'build/icon.png'),
    ]
  }
  if (platform === 'darwin') {
    return [
      join(resourcesPath, 'tray/trayTemplate.png'),
      join(appPath, 'build/trayTemplate.png'),
      join(resourcesPath, 'tray/trayTemplate@2x.png'),
      join(appPath, 'build/trayTemplate@2x.png'),
      join(appPath, 'build/icon.png'),
    ]
  }
  // linux/other: any working image is fine.
  return [
    join(appPath, 'build/icon.png'),
    join(resourcesPath, 'tray/trayTemplate.png'),
    join(appPath, 'build/trayTemplate.png'),
  ]
}

function resolveTrayIcon(): Electron.NativeImage | null {
  const isMac = process.platform === 'darwin'
  for (const path of trayIconCandidates(process.platform, process.resourcesPath, app.getAppPath())) {
    if (!existsSync(path)) continue
    const img = nativeImage.createFromPath(path)
    // Skip paths that exist but fail to decode (e.g. .ico on darwin) so a later
    // candidate can still win. An all-empty result is still a soft failure.
    if (img.isEmpty()) continue
    if (isMac) img.setTemplateImage(true)
    return img
  }
  return null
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
  clearDockAttention()
}

// Dock attention is the reliable recall channel on macOS: an unsigned/ad-hoc
// bundle has an unstable TCC identity, so the OS Notification above can be
// silently dropped. A 'critical' bounce keeps going until the app is active
// (or cancelled) and the badge marks that a decision is waiting. Both are
// no-ops off darwin and never throw (see dock.ts).
function signalDockAttention(): void {
  dockBounceId = bounce('critical')
  setBadge('1')
}

function clearDockAttention(): void {
  if (dockBounceId >= 0) cancelBounce(dockBounceId)
  dockBounceId = -1
  setBadge('')
}

// When an approval parks and the window is hidden, the user has no way to see
// the prompt. Fire an OS notification (plus win32 balloon) to recall attention.
function notifyApprovalPending(): void {
  const win = getMainWindowRef()
  if (win && !win.isDestroyed() && win.isVisible()) return
  // Notification already on screen for the hidden state; don't stack another.
  if (approvalNotified) return
  // Dock attention first and unconditionally: it must fire even when OS
  // notifications are unsupported, and it is the fallback when they are dropped.
  signalDockAttention()
  // OS notifications unsupported (e.g. some headless/CI) → Dock is all we have.
  if (!Notification.isSupported()) return
  // Latch only once a Notification actually shows: the unsupported branch above
  // must not consume the one-shot guard (win32 parity — pre-Dock behaviour).
  approvalNotified = true
  const t = dictionary[resolveLocale(locale)]
  const title = 'Fatiao'
  const body = t.approval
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
  // Darwin Dock attention is raised on pending; cancel it the moment the
  // approval leaves the queue (approved / rejected / expired / run ended) so a
  // 'critical' bounce never outlives the decision. No-op off darwin.
  setApprovalResolvedNotify(clearDockAttention)
  // Dock-icon click (macOS) activates the app without going through
  // showMainWindow, so clear the attention badge here too. Harmless off darwin
  // (setBadge is a no-op) and at launch (nothing set yet).
  app.on('activate', clearDockAttention)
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
  setApprovalResolvedNotify(null)
  app.removeListener('activate', clearDockAttention)
  clearDockAttention()
  if (tray) {
    tray.destroy()
    tray = null
  }
}
