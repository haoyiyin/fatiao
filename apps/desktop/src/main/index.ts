import { app, BrowserWindow, shell } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { registerAutomationIpc } from './automationIpc'
import * as AutomationBackend from './automation/backend'
import { registerCoreTools } from './tools'
import { registerToolsIpc } from './toolsIpc'
import { registerAgentIpc } from './agentIpc'
import { setSettingsDataRoot } from './settings/store'
import { registerSettingsIpc } from './settingsIpc'
import './automation/native/input' // fires INPUT size assert at startup

// macOS 26 + Electron 33: Chromium Fontations compositor SEGV → blank window.
// CLI wrapper (scripts/electron-with-font-fix.mjs) prepends --disable-features (before entry).
// appendSwitch here covers packaged / non-wrapper launches. Windows product path: no-op.
if (process.platform === 'darwin') {
  app.commandLine.appendSwitch(
    'disable-features',
    'FontationsFontBackend,FontationsForSelectedFormats'
  )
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

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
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

    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    const dataRoot = join(app.getPath('appData'), 'Fatiao')
    AutomationBackend.setDataRoot(dataRoot)
    setSettingsDataRoot(dataRoot)
    // Register IPC handlers
    registerAutomationIpc(AutomationBackend)
    registerCoreTools()
    registerToolsIpc()
    registerAgentIpc(() => mainWindow)
    registerSettingsIpc()

    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
