import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { SidecarClient } from './sidecarClient'
import { registerAutomationIpc } from './automationIpc'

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

    // Start sidecar after lock acquired
    const dataRoot = join(app.getPath('appData'), 'Fatiao')
    sidecar = new SidecarClient(dataRoot)
    sidecar.start()

    // IPC handler for renderer smoke test (legacy)
    ipcMain.handle('sidecar:ping', async () => {
      return sidecar?.request('sys.ping')
    })

    // Register automation IPC handlers (Zod-validated, error-mapped)
    registerAutomationIpc(sidecar!)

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
