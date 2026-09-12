import { app, BrowserWindow, Menu, shell, ipcMain, session, nativeTheme } from 'electron'
import { z } from 'zod'
import { join } from 'path'
import { homedir } from 'os'
import { appendFileSync, mkdirSync, existsSync } from 'fs'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { maybeRelaunchViaSteam } from './workshop/steamClient'
import { registerAutomationIpc } from './automationIpc'
import { invokePluginService, emitHostLifecycle } from './plugins/hostBridge'
import { registerKnowledgeTools, registerSkillTools, registerPluginTools } from './tools'
import { registerArtifactImportTools } from './tools/artifactImportTools'
import { syncFamilyRegistrations } from './tools/familyTools'
import { setBridgeDataRoot, assertBridgedRegistryComplete } from './agent/bridgePolicy'
import { registerToolsIpc } from './toolsIpc'
import { registerAgentIpc, isTrustedSender } from './agentIpc'
import { setSettingsDataRoot } from './settings/store'
import { setArtifactDataRoot } from './artifact/store'
import { setModelAuthDataRoot, assertOpenExternalUrl } from './agent/modelAuth'
import { migrateAgentLayoutIfNeeded } from './agent/agentPaths'
import { registerModelAuthIpc } from './agent/modelAuthIpc'
import { registerSettingsIpc, registerThemeIpc } from './settingsIpc'
import { registerArtifactIpc } from './artifact/ipc'
import { setSessionsDataRoot } from './session/store'
import { registerSessionIpc, broadcastReconciledDeletions } from './sessionIpc'
import { startResidentSessionReaper } from './agent/residentSessions'
import { registerMemoryIpc } from './memoryIpc'
import { registerSkillsIpc } from './skillsIpc'
import { registerPluginsIpc } from './pluginsIpc'
import { registerScheduleIpc } from './pluginHost/scheduleIpc'
import { registerComposerIpc } from './pluginHost/composerIpc'
import { registerMessageIpc } from './pluginHost/messageIpc'
import { registerTodoIpc } from './pluginHost/todoIpc'
import { registerPluginAskIpc } from './pluginHost/pluginAskIpc'
import { mediaGateAllows } from './pluginHost/mediaGate'
import { seedBundledPlugins, migrateLegacySlugPrefixes } from './seedPlugins'
import { startPluginHost, stopPluginHost } from './pluginHost/registry'
import { registerWorkshopIpc } from './workshop/workshopIpc'
import { isFreshInstall } from './workshop/autoSubscribe'
import { registerHarnessIpc } from './agent/harness/harnessIpc'
import { setAutomationsDataRoot } from './pluginHost/purgeJobs'
import { loadEnabledPackBackends } from './pluginRuntime'
import { registerKnowledgeIpc } from './pluginHost/knowledgeShell'
import { knowledgeWanted } from './pluginHost/knowledgePort'
import { registerBrowserIpc } from './browser/ipc'
import { registerWindowIpc } from './windowIpc'
import { setupTray, setTrayLocale, destroyTray } from './tray'
import { browserViewHost } from './browser/browserViewHost'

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

// WebMCP (Chromium M149–M156). Token hypothesized `WebMCP`; verify via
// about://flags #enable-webmcp-testing then about://version flag-switches-begin/end.
// If Chromium spelling differs, replace this string with the recorded token.
app.commandLine.appendSwitch('enable-features', 'WebMCP')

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

// Isolated profile (QA / second instance): honor FATIAO_DATA_ROOT as userData
// BEFORE the single-instance lock, or Electron keys the lock on the default
// AppData\Fatiao path and the second process just quits.
{
  const isolated = process.env['FATIAO_DATA_ROOT']?.trim()
  if (isolated) app.setPath('userData', isolated)
}

// Single-instance lock: quit second instance, enter no-op mode.
// Packaged Steam launches may request a relaunch first — honor it BEFORE
// taking the lock, or the relaunched second process loses the lock and the
// first process keeps running Steam-less forever.
let gotLock = false

if (process.platform === 'win32' && process.arch === 'arm64') {
  // Helper-mode (ARM64 Windows) relaunch check is async — it spawns the x64
  // helper over RPC. Defer the single-instance lock until the check resolves,
  // then bootstrap only if we hold the lock. Fail-open on any error.
  void (async () => {
    try {
      const { maybeRelaunchViaSteamAsync } = await import('./workshop/steamClient')
      if (await maybeRelaunchViaSteamAsync()) {
        app.quit()
        return
      }
    } catch {
      // fail-open: continue normal launch
    }
    gotLock = app.requestSingleInstanceLock()
    if (!gotLock) {
      app.quit()
      return
    }
    bootstrap()
  })()
} else {
  if (maybeRelaunchViaSteam()) {
    app.quit()
    // Remainder of this module must be guarded so no whenReady handler runs
  } else {
    gotLock = app.requestSingleInstanceLock()
    if (!gotLock) {
      app.quit()
      // Remainder of this module must be guarded so no whenReady handler runs
    }
    bootstrap()
  }
}

let mainWindow: BrowserWindow | null = null
let isQuitting = false

function resolveWindowIcon(): string | undefined {
  const candidates = [join(__dirname, '../../build/icon.ico'), join(app.getAppPath(), 'build/icon.ico')]
  return candidates.find((p) => existsSync(p))
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 670,
    minWidth: 800,
    minHeight: 560,
    show: false,
    title: 'Fatiao',
    titleBarStyle: 'hidden',
    titleBarOverlay: false,
    icon: resolveWindowIcon(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  // Mic gate: 'media' only when an enabled plugin declares capabilities.media; other
  // permissions keep pre-handler auto-approve behavior. Browser pools deny-all on their
  // own partitions (browserTabPool/browserFetch) and are untouched. macOS TCC remains OS-level.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(mediaGateAllows(process.env['FATIAO_DATA_ROOT'], permission))
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  // Close-to-tray: hide instead of destroying the window unless quitting.
  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault()
      mainWindow?.hide()
    }
  })

  // Windows: OS session end (logoff/shutdown) must not be blocked by the close
  // interceptor — mark quitting so windows close normally.
  mainWindow.on('session-end', () => {
    isQuitting = true
    app.quit()
  })

  mainWindow.on('closed', () => {
    browserViewHost.destroy()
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

// Only register main-process handlers if we hold the instance lock (invoked once
// the lock is known — see the launch sequence above).
function bootstrap(): void {
  // Focus/restore existing window when second instance launched
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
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

    const dataRoot =
      process.env['FATIAO_DATA_ROOT']?.trim() || join(app.getPath('appData'), 'Fatiao')
    process.env['FATIAO_DATA_ROOT'] = dataRoot
    migrateAgentLayoutIfNeeded(dataRoot)
    setSettingsDataRoot(dataRoot)
    setArtifactDataRoot(dataRoot)
    const droppedGhostIds = setSessionsDataRoot(dataRoot)
    setModelAuthDataRoot(dataRoot)
    setAutomationsDataRoot(dataRoot)
    // Slug prefix migration (2026-09-04): fatiao-<x> → <x> BEFORE seeding so
    // existing installs keep their packs, configs and pins under the new slugs.
    migrateLegacySlugPrefixes(dataRoot)
    // Fresh-install snapshot BEFORE any seed runs (seed creates agent/plugins
    // + agent/skills, which would defeat the fresh-install detector).
    const isFreshFatiaoInstall = isFreshInstall(dataRoot, existsSync)
    // Seed bundled factory plugins to disk FIRST so knowledgeWanted() can read
    // the knowledge pack off disk before the knowledge gate below.
    seedBundledPlugins(dataRoot)
    if (knowledgeWanted(dataRoot)) {
      registerKnowledgeTools()
      registerKnowledgeIpc()
    }
    // Register IPC handlers
    registerAutomationIpc()
    // Fatiao host tools: static STAGE1 skill.* / plugin.* defs — registered once
    // here (was lost when registerCoreTools left the boot path in f91c405).
    registerSkillTools()
    registerPluginTools()
    registerArtifactImportTools()
    // Desktop family tools register from the enabled owner packs (idempotent
    // diff, async). Fail-fast AFTER the sync resolves so the assert never races
    // the family registration.
    void syncFamilyRegistrations(dataRoot)
      .then(() => assertBridgedRegistryComplete(dataRoot))
      .then(() => invokePluginService('windows', 'setDataRoot', { root: dataRoot }).catch(() => {}))
      .then(async () => {
        // S8: load every enabled pack's backend (incl. automation), set
        // its data root, then emit 'app-ready' — this starts the pack-owned 15s
        // tick (automation pack). Idempotent per-slug (family packs already
        // loaded above). Failures are logged, never fatal to the rest of boot.
        try {
          await loadEnabledPackBackends(dataRoot)
          await invokePluginService('automation', 'setDataRoot', { root: dataRoot }).catch(
            (err) => console.error('[boot] automation setDataRoot failed:', err),
          )
          // S11: point the knowledge pack at the data root BEFORE app-ready
          // emits — its app-ready lifecycle inits the store + sidecar and needs it.
          await invokePluginService('knowledge', 'setDataRoot', { root: dataRoot }).catch(
            (err) => console.error('[boot] knowledge setDataRoot failed:', err),
          )
          await emitHostLifecycle({ type: 'app-ready' })
        } catch (err) {
          console.error('[boot] pack backend load / lifecycle failed:', err)
        }
      })
      .catch((err) => {
        console.error('[boot] bridged tool registry incomplete:', err)
        app.exit(1)
      })
    // Startup wiring: bridgePolicy's toolCapability/riskForTool read the
    // module-level dataRoot. app has a single global dataRoot, so set once.
    setBridgeDataRoot(dataRoot)
    registerToolsIpc()
    registerAgentIpc(() => mainWindow)
    registerSettingsIpc()
    registerThemeIpc()
    registerModelAuthIpc(() => mainWindow)
    registerArtifactIpc(() => mainWindow)
    registerSessionIpc(() => mainWindow)
    // Phase 1.3: idle/cap LRU reaper for the resident session cache.
    startResidentSessionReaper()
    registerSkillsIpc(dataRoot)
    startPluginHost(dataRoot)
    registerPluginsIpc(dataRoot, () => mainWindow)
    registerScheduleIpc(dataRoot, () => mainWindow)
    registerComposerIpc(dataRoot, ipcMain)
    registerMessageIpc(dataRoot, ipcMain)
    registerTodoIpc(dataRoot, ipcMain)
    registerPluginAskIpc(dataRoot, ipcMain)
    registerWorkshopIpc(dataRoot)
    registerMemoryIpc(dataRoot, () => mainWindow)
    registerHarnessIpc(dataRoot, () => mainWindow)
    registerBrowserIpc(() => mainWindow)
    // S8: host scheduler removed — the automation pack owns its own 15s
    // tick, started by emitHostLifecycle({ type: 'app-ready' }) above.
    // Workshop: fresh installs auto-subscribe the bundled catalog (strictly
    // once, marker-gated; failures are never retried) BEFORE the opportunistic
    // sync — subscribe→Steam background download→sync lands content in SoR.
    // Both steps are best-effort, fail-closed, never throw.
    setTimeout(() => {
      const run = async () => {
        const auto = await import('./workshop/autoSubscribe')
        if (isFreshFatiaoInstall) {
          await auto
            .autoSubscribeWorkshopCatalog(dataRoot, { freshInstall: true })
            .catch(() => {})
        }
        const inst = await import('./workshop/workshopInstall')
        await inst.syncWorkshopSubscriptions(dataRoot)
      }
      void run().catch(() => {})
    }, 4000)

    createWindow()
    // F (round11): broadcast the startup-reconcile ghost drops to the renderer so
    // its localStorage session list stops showing deleted-then-reappeared sessions.
    // The renderer subscribes via onSessionsChanged on mount, so this must fire
    // AFTER did-finish-load + a short mount delay (React passive effects flush
    // shortly after load). The safety re-broadcast covers slow mounts / HMR — both
    // are idempotent no-ops on the renderer side (session/delete filters by id).
    // Never blocks boot: the timeouts are fire-and-forget and failures only warn.
    if (droppedGhostIds.length > 0 && mainWindow && !mainWindow.isDestroyed()) {
      const broadcastDrops = (): void => {
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            broadcastReconciledDeletions(droppedGhostIds)
          }
        } catch (err) {
          console.warn('[boot] reconcile broadcast failed:', err)
        }
      }
      mainWindow.webContents.once('did-finish-load', () => {
        setTimeout(broadcastDrops, 300)
        setTimeout(broadcastDrops, 1500)
      })
    }
    // B1 preheat: warm artifact/tools chunk off the hot path (idle, after window load).
    // Failure only emits artifact_tools_preheat diag; never blocks boot.
    try {
      const doPreheat = () => {
        import('./tools/artifactImportTools')
          .then((m) => m.preheatArtifactTools().catch(() => {}))
          .catch(() => {})
      }
      if (typeof (globalThis as unknown as { setImmediate?: (fn: () => void) => unknown }).setImmediate === 'function') {
        ;(globalThis as unknown as { setImmediate: (fn: () => void) => unknown }).setImmediate(doPreheat)
      } else {
        setTimeout(doPreheat, 1500)
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.once('ready-to-show', () => setTimeout(doPreheat, 800))
      }
    } catch {}
    // Fake title bar window controls (minimize/maximize/close + maximize-state sync).
    registerWindowIpc(() => mainWindow)

    // System tray: singleton here; quit state stays owned by index.ts.
    setupTray({
      getMainWindow: () => mainWindow,
      requestQuit: () => {
        isQuitting = true
        app.quit()
      },
    })

    ipcMain.handle('tray:setLocale', async (e, params: unknown): Promise<{ ok: boolean; message?: string }> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, mainWindow?.webContents)) {
        return { ok: false, message: '拒绝：IPC 发送方不是主窗口' }
      }
      const parsed = z.object({ locale: z.string().max(16).regex(/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/i) }).safeParse(params)
      if (!parsed.success) {
        return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
      }
      setTrayLocale(parsed.data.locale)
      return { ok: true }
    })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else mainWindow?.show()
    })
  })
}

// CI smoke: FATIAO_CI_SMOKE=1 → boot main (real whenReady chain above already ran),
// log marker, then hard-exit 0. Placed AFTER the if(gotLock) chain so the real boot
// path runs first; app.exit() overrides macOS window-close keep-alive, deterministic
// on all 3 OSes. Skipped when packaged (isPackaged) so a packaged build with the env
// var set never hard-exits itself.
if (process.env.FATIAO_CI_SMOKE && !app.isPackaged) {
  app.whenReady().then(() => {
    console.log('[ci-smoke] main ready, exiting')
    setTimeout(() => app.exit(0), 3000)
  })
}

app.on('before-quit', () => {
  isQuitting = true
  void emitHostLifecycle({ type: 'before-quit' }).catch((err) =>
    console.error('[before-quit] lifecycle emit failed:', err),
  )
  stopPluginHost()
  destroyTray()
})

// Removed the old headless-keep-alive branch: close-to-tray hides the window
// (never destroys it), so window-all-closed only fires during a real quit.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    if (!isQuitting) app.quit()
  }
})
