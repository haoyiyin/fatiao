import { app, Menu, Tray, nativeImage } from 'electron'
import type { BrowserWindow } from 'electron'
import { join } from 'path'
import { existsSync, writeFileSync } from 'fs'

// Tray owns the native tray. Quit state is owned by index.ts and flows in via
// requestQuit — the tray never imports index.ts (circular reference).
type TrayOptions = {
  getMainWindow: () => BrowserWindow | null
  requestQuit: () => void
  requestRestart?: () => void
}

let tray: Tray | null = null
let locale: string | null = null
let getMainWindowRef: () => BrowserWindow | null = () => null
let requestQuitRef: () => void = () => {}
let requestRestartRef: () => void = () => {}
const dictionary: Record<'zh' | 'en', { show: string; restart: string; quit: string }> = {
  zh: { show: '显示主窗', restart: '重启', quit: '退出' },
  en: { show: 'Show', restart: 'Restart', quit: 'Quit' },
}

export function buildTrayMenuTemplate(
  loc: string | null | undefined,
  handlers: { show: () => void; restart: () => void; quit: () => void },
): Electron.MenuItemConstructorOptions[] {
  const t = dictionary[resolveLocale(loc)]
  return [
    { label: t.show, click: handlers.show },
    { type: 'separator' },
    { label: t.restart, click: handlers.restart },
    { label: t.quit, click: handlers.quit },
  ]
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
    // Only template assets may be marked template: a colored build/icon.png
    // fallback marked template would render as a muddy silhouette on macOS.
    if (isMac && /Template[^/\\]*\.png$/.test(path)) img.setTemplateImage(true)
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
  if (process.platform === 'darwin') {
    try {
      app.show()
      app.focus({ steal: true })
    } catch {
      /* guarded for non-Electron runtimes / older Electron typings */
    }
  }
}

/** Whether a system tray icon was actually created (close-to-tray depends on it). */
export function hasTray(): boolean {
  return tray !== null
}

function rebuildMenu(): void {
  if (!tray) return
  tray.setContextMenu(
    Menu.buildFromTemplate(
      buildTrayMenuTemplate(locale, {
        show: showMainWindow,
        restart: () => requestRestartRef(),
        quit: () => requestQuitRef(),
      }),
    ),
  )
}

export function setupTray(opts: TrayOptions): boolean {
  getMainWindowRef = opts.getMainWindow
  requestQuitRef = opts.requestQuit
  if (opts.requestRestart) {
    requestRestartRef = opts.requestRestart
  } else {
    let restarting = false
    requestRestartRef = () => {
      if (restarting) return
      restarting = true
      app.relaunch()
      if (typeof app.releaseSingleInstanceLock === 'function') app.releaseSingleInstanceLock()
      requestQuitRef()
    }
  }
  const icon = resolveTrayIcon()
  if (!icon) return false // no icon asset → no tray; callers must not hide-to-tray
  tray = new Tray(icon)
  tray.setToolTip('Fatiao')
  rebuildMenu()
  // win32 convention: single-click restores/focuses the window. macOS/Linux
  // keep the menu-only behaviour (click toggles differ per DE).
  if (process.platform === 'win32') tray.on('click', showMainWindow)
  return true
}

/** UI locale last pushed by TitleBar (`tray:setLocale`). Default zh. */
export function getTrayLocale(): string {
  return locale ?? process.env.FATIAO_UI_LOCALE ?? 'zh'
}

/**
 * Mirror the UI locale for seats that cannot import this file (sandboxed
 * agentWorker / plain-node selfchecks). bashGuard reads FATIAO_UI_LOCALE and
 * `<dataRoot>/ui-locale` — do not import tray.ts from there (electron).
 */
function persistUiLocale(loc: string): void {
  process.env.FATIAO_UI_LOCALE = loc
  const dr = process.env.FATIAO_DATA_ROOT
  if (!dr) return
  try {
    writeFileSync(join(dr, 'ui-locale'), loc, 'utf8')
  } catch {
    /* inproc still has the env; worker picks it up on the next file write */
  }
}

export function setTrayLocale(loc: string): void {
  locale = loc
  persistUiLocale(loc)
  rebuildMenu()
}

export function destroyTray(): void {
  if (tray) {
    tray.destroy()
    tray = null
  }
}
