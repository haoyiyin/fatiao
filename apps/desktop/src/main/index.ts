import { app, BrowserWindow, shell } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { SidecarClient } from './sidecarClient'
import { registerAutomationIpc } from './automationIpc'
import * as AutomationBackend from './automation/backend'
import { setDataRoot, ensureRuntimeDirs } from './script/fsStore'
import { registerScriptIpc } from './script/scriptIpc'
import { registerDslIpc } from './dslIpc'
import { registerCoreTools } from './tools'
import { registerToolsIpc } from './toolsIpc'
import { registerAgentIpc } from './agentIpc'
import './automation/native/input' // fires INPUT size assert at startup

// Single-instance lock: quit second instance, enter no-op mode
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
  // Remainder of this module must be guarded so no whenReady handler runs
}

let mainWindow: BrowserWindow | null = null
let sidecar: SidecarClient | null = null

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

    // Start sidecar only when FATIAO_AUTOMATION=sidecar (migration flag)
    const dataRoot = join(app.getPath('appData'), 'Fatiao')
    AutomationBackend.setDataRoot(dataRoot)
    setDataRoot(dataRoot)
    ensureRuntimeDirs()
    if (process.env['FATIAO_AUTOMATION'] === 'sidecar') {
      sidecar = new SidecarClient(dataRoot)
      sidecar.start()
    }

    // Register IPC handlers
    registerAutomationIpc(AutomationBackend, sidecar ?? undefined)
    registerScriptIpc()
    registerDslIpc(AutomationBackend, () => mainWindow)
    registerCoreTools()
    registerToolsIpc()
    registerAgentIpc(() => mainWindow)

    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

app.on('before-quit', () => {
  sidecar?.destroy()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
