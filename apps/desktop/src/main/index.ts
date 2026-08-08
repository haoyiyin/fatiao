import { app, BrowserWindow, Menu, shell } from 'electron'
import { join } from 'path'
import { homedir } from 'os'
import { appendFileSync, mkdirSync } from 'fs'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { registerAutomationIpc } from './automationIpc'
import * as AutomationBackend from './automation/backend'
import { registerCoreTools, registerFileSearchTools } from './tools'
import { registerToolsIpc } from './toolsIpc'
import { registerAgentIpc } from './agentIpc'
import { setSettingsDataRoot } from './settings/store'
import { setWorkflowDataRoot } from './workflow/store'
import { setArtifactDataRoot } from './artifact/store'
import { setModelAuthDataRoot, assertOpenExternalUrl } from './agent/modelAuth'
import { registerModelAuthIpc } from './agent/modelAuthIpc'
import { registerSettingsIpc } from './settingsIpc'
import { registerWorkflowIpc } from './workflow/ipc'
import { registerArtifactIpc } from './artifact/ipc'
import { setAutomationsDataRoot } from './workflow/automationsStore'
import { setSessionsDataRoot } from './session/store'
import { registerAutomationsIpc } from './automationsIpc'
import { registerSessionIpc } from './sessionIpc'
import { registerSkillsIpc } from './skillsIpc'
import { registerMemoryIpc } from './memoryIpc'
import { startScheduler, stopScheduler } from './workflow/scheduler'
import { setHooksDataRoot } from './hooks/hooksStore'
import { setActionsDataRoot } from './actions/actionsStore'
import { startHooksEngine, stopHooksEngine } from './hooks/hooksEngine'
import { registerHooksIpc } from './hooks/hooksIpc'
import { setImapDataRoot } from './hooks/imapConfig'
import { setImapPollerDataRoot } from './hooks/imapPoller'
import './automation/native/input' // fires INPUT size assert at startup

// ── Global error capture ──────────────────────────────────────────────────────
// No handler ⇒ Electron shows the modal "A JavaScript error occurred in the main
// process" dialog and keeps a partially-broken main alive. Network-originated
// errors (ECONNRESET etc.) are transient — log the full stack and continue.
function crashLogPath(): string {
  const dr =
    process.env['FATIAO_DATA_ROOT'] ||
    (process.platform === 'win32'
      ? join(process.env['APPDATA'] || homedir(), 'Fatiao')
      : join(homedir(), '.fatiao'))
  return join(dr, 'logs', 'errors.log')
}
function appendCrash(kind: string, detail: unknown): void {
  try {
    const p = crashLogPath()
    mkdirSync(join(p, '..'), { recursive: true })
    const stack = detail instanceof Error ? (detail.stack ?? detail.message) : String(detail)
    appendFileSync(p, `[${new Date().toISOString()}] ${kind}: ${stack}\n`)
  } catch {
    // never throw from the crash handler
  }
}
process.on('uncaughtException', (err) => {
  appendCrash('uncaughtException', err)
})
process.on('unhandledRejection', (reason) => {
  appendCrash('unhandledRejection', reason)
})

// macOS 26 + Electron 33: renderer SIGSEGV in fontations_ffi → white screen.
// CLI wrapper prepends flags before entry; appendSwitch covers packaged/non-wrapper.
// Windows product path: no-op (GPU stays on).
if (process.platform === 'darwin') {
  app.commandLine.appendSwitch(
    'disable-features',
    'Fontations,FontationsFontBackend,FontationsForSelectedFormats'
  )
  app.commandLine.appendSwitch('disable-gpu')
  app.commandLine.appendSwitch('disable-gpu-compositing')
}

// Single-instance lock: quit second instance, enter no-op mode
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
  // Remainder of this module must be guarded so no whenReady handler runs
}

let mainWindow: BrowserWindow | null = null

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    title: '发条',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // GPU death blanks window; one soft reload (dev HMR / transient compositor crash).
  let reloadAfterCrash = false
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[main] render-process-gone', details.reason, details.exitCode)
    if (!mainWindow || mainWindow.isDestroyed() || reloadAfterCrash) return
    reloadAfterCrash = true
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload()
    }, 300)
  })

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[main] did-fail-load', code, desc, url)
    if (!mainWindow?.isVisible()) mainWindow?.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (assertOpenExternalUrl(details.url)) {
      void shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })

  // HMR in dev, file:// in prod
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// Only register main-process handlers if we hold the instance lock
if (gotLock) {
  // Focus/restore existing window when second instance launched
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    electronApp.setAppUserModelId('com.fatiao.desktop')

    // Default File/Edit menu is noise on Windows desktop apps; keep macOS app menu.
    if (process.platform !== 'darwin') {
      Menu.setApplicationMenu(null)
    }

    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    const dataRoot = join(app.getPath('appData'), 'Fatiao')
    process.env['FATIAO_DATA_ROOT'] = dataRoot
    AutomationBackend.setDataRoot(dataRoot)
    setSettingsDataRoot(dataRoot)
    setWorkflowDataRoot(dataRoot)
    setArtifactDataRoot(dataRoot)
    setAutomationsDataRoot(dataRoot)
    setSessionsDataRoot(dataRoot)
    setModelAuthDataRoot(dataRoot)
    setHooksDataRoot(dataRoot)
    setImapDataRoot(dataRoot)
    setImapPollerDataRoot(dataRoot)
    setActionsDataRoot(dataRoot)
    // Register IPC handlers
    registerAutomationIpc(AutomationBackend)
    registerCoreTools(() => mainWindow)
    registerFileSearchTools()
    registerToolsIpc()
    registerAgentIpc(() => mainWindow)
    registerSettingsIpc()
    registerModelAuthIpc(() => mainWindow)
    registerWorkflowIpc(() => mainWindow)
    registerArtifactIpc(() => mainWindow)
    registerAutomationsIpc()
    registerSessionIpc()
    registerSkillsIpc(dataRoot)
    registerMemoryIpc(dataRoot)
    registerHooksIpc()
    startScheduler()
    startHooksEngine((event) => {
      console.log('[hooks] emit:', event.hookId, event.workflowId, event.source.kind)
    })

    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    stopScheduler()
    stopHooksEngine()
    app.quit()
  }
})
