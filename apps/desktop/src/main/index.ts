import { app, BrowserWindow, Menu, shell, ipcMain, screen, session, nativeTheme, powerSaveBlocker, powerMonitor } from 'electron'
import * as nodeModule from 'node:module'
const { createRequire } = nodeModule
import { z } from 'zod'
import { join, resolve } from 'path'
import { homedir } from 'os'
import { appendFileSync, mkdirSync, existsSync, readFileSync, writeFileSync } from 'fs'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import {
  describePresentationMode,
  gpuDevicesAreAllSoftware,
  gpuInfoIsSoftwareRendering,
  readWinPresentationMarker,
  shouldEscalateToSoftwareGpu,
  winGpuOverride,
  winPresentationMarkerPath,
  winPresentationSwitches,
  writeWinPresentationMarker,
} from './winPresentation'
import { installAsarNativePathRewrite } from './tools/asarNativePath'
import { installVcRuntimePath, vcRuntimeDirs } from './tools/vcRuntime'
import { registerAutomationIpc } from './automationIpc'
import {
  configureHostAutomation,
  startHostAutomation,
  stopHostAutomation,
  registerAutomationTools,
} from './automation/index'
import { invokePluginService, callHostService, emitHostLifecycle } from './plugins/hostBridge'
import { registerKnowledgeTools, registerSkillTools, registerSkillAuthorTool, registerPluginTools, registerBrowserTools, registerFileSearchTools } from './tools'
import { registerArtifactImportTools } from './tools/artifactImportTools'
import { registerVaultTools } from './tools/vaultTools'
import { registerCustomModelTools } from './agent/customModels/tools'
import { syncFamilyRegistrations } from './tools/familyTools'
import { setBridgeDataRoot, assertBridgedRegistryComplete } from './agent/bridgePolicy'
import { registerToolsIpc } from './toolsIpc'
import { registerAgentIpc, isTrustedSender } from './agentIpc'
import { registerTodoIpc } from './agent/todo/tool'
import { registerSubagentIpc } from './agent/subagent/presets'
import { isTrustedAppUrl } from './ipcSender'
import { setSettingsDataRoot } from './settings/store'
import { setArtifactDataRoot, setArtifactIndexHook, sweepOrphanArtifactBlobs } from './artifact/store'
import { registerLibraryIpc } from './library/ipc'
import { openSearchIndex, indexArtifactDocument, removeArtifactFromIndex } from './search'
import { registerSearchIpc } from './search/ipc'
import { setModelAuthDataRoot, assertOpenExternalUrl } from './agent/modelAuth'
import { migrateAgentLayoutIfNeeded } from './agent/agentPaths'
import { registerModelAuthIpc } from './agent/modelAuthIpc'
import { registerSettingsIpc, registerThemeIpc } from './settingsIpc'
import { askForMicrophoneAccess } from './permissions'
import { registerArtifactIpc } from './artifact/ipc'
import { setSessionsDataRoot } from './session/store'
import { setSessionArtifactBase, pickSessionArtifactBase } from './session/sessionLayout'
import { registerSessionIpc, broadcastReconciledDeletions, broadcastSessionChanged } from './sessionIpc'
import { registerActivityIpc } from './activityIpc'
import { registerIdeasIpc } from './ideas/ipc'
import { migrateAuthJsonToEncryptedSafe } from './agent/credentials/migrate'
import { startResidentSessionReaper } from './agent/residentSessions'
import { registerSkillsIpc } from './skillsIpc'
import { seedDefaultSkills } from './skillsStore'
import { registerPluginsIpc } from './pluginsIpc'
// MCP servers (agent/mcp.json): the host owns one client per ENABLED user entry.
// `startMcpRuntime` only creates the singleton + queues the boot sync; it never
// waits for a server, so a slow stdio child cannot delay the window below.
import { startMcpRuntime, shutdownMcpRuntime } from './mcp/runtime'
import { registerMcpIpc } from './mcp/ipc'
import { registerComposerIpc } from './pluginHost/composerIpc'
import { registerMessageIpc } from './pluginHost/messageIpc'
import { registerPluginAskIpc } from './pluginHost/pluginAskIpc'
import { registerPluginCallIpc } from './pluginHost/pluginCallIpc'
import { mediaGateAllows } from './pluginHost/mediaGate'
import { seedBundledPlugins, seedBundledPluginsBoot, migratePackDataDirs } from './seedPlugins'
import { startPluginHost, stopPluginHost } from './pluginHost/registry'
import { registerWorkshopIpc } from './workshop/workshopIpc'
import { registerSteamProfileIpc } from './steamProfileIpc'
import { registerSteamMicrotxnIpc } from './steamMicrotxnIpc'
import { isFreshInstall } from './workshop/autoSubscribe'
import { setAutomationsDataRoot } from './pluginHost/purgeJobs'
import { loadEnabledPackBackends, setHostRuntimeHooks } from './pluginRuntime'
import { registerKnowledgeIpc } from './pluginHost/knowledgeShell'
import { knowledgeWanted } from './pluginHost/knowledgePort'
import { registerBrowserIpc } from './browser/ipc'
// #248 多 Bot：bots/ 注册表（<dataRoot>/bots/bots.json）+ 有序级联删除。boot 时
// 先登记 IPC 并物化 `default`（= 老用户的唯一那个 bot，磁盘上什么都不搬）。
import { registerBotsIpc } from './bots/ipc'
import { listBots } from './bots/store'
import { emitBotChangeEvent } from './bots/botTools'
import { closeMemoryDb, startConsolidationScheduler, stopConsolidationScheduler } from './memory/index'
// #255 — cross-bot management tools (`bot_list` / `bot_get` / `bot_create` / …):
// any bot may create, configure and delete OTHER bots during a run, behind the
// approval gate / quota caps / audit trail in `bots/botTools.ts`.
import { registerBotTools } from './bots/botTools'
// #256 — virtual desktop host tool (desktop.use): controls X11 inside an isolated container.
import { registerDesktopTools, registerChatReactionTools } from './tools'
// #253 — bot-to-bot A2A bus (`bots/a2a.ts`): the `a2a:*` channels
// (`bots/a2aIpc.ts`) plus the two agent tools.
import { registerA2aTools } from './bots/a2a'
import { registerA2aIpc } from './bots/a2aIpc'
// #251 — the retired `agents` pack's channels are host code under `bots/channels/`.
import { registerChannelsIpc } from './bots/channels/ipc'
import { registerChannelTools } from './bots/channels/agentBridge'
import { shutdownChannelManager } from './bots/channels/manager'
import {
  registerDesktopViewIpc,
  disposeDesktopView,
  disposeContainerDesktop,
} from './desktopView/ipc'
import { registerWorkspaceIpc } from './workspace/ipc'
import { stopAllWorkspaces } from './workspace/registry'
import { registerWindowIpc } from './windowIpc'
import {
  computeInitialBounds,
  readWindowState,
  writeWindowState,
  type WindowBounds,
} from './windowState'
import { setupTray, setTrayLocale, destroyTray, getTrayLocale, hasTray } from './tray'
import { browserViewHost } from './browser/browserViewHost'
import { setRunActivityObserver } from './agent/runRegistry'
import { applyDarwinPathAugmentation } from './agent/pathAugment'
import { applyOfficeCliEnv } from './artifact/officeCli'
import { configureOAuthHost, initOAuthHost, disposeOAuthHost, pauseSharingForSuspend, resumeSharingAfterSuspend } from './agent/oauth/index'
import { getCredentialStore } from './agent/modelAuth'

// BEGIN dataroot-helper
/**
 * Canonical data-root resolver — the single source of truth for where Fatiao
 * keeps user data. Pure on purpose: dataroot.selfcheck.mjs extracts and
 * exercises this block without importing electron. Precedence:
 *   1. explicit FATIAO_DATA_ROOT (trimmed; blank counts as unset)
 *   2. an appData dir supplied by the caller (Electron app.getPath('appData'))
 *      -> <appData>/Fatiao
 *   3. the platform-default appData layout
 *      (darwin ~/Library/Application Support, win32 %APPDATA%\Roaming)
 *   4. legacy ~/.fatiao — last resort only, when nothing else resolves
 * Keep the BEGIN/END markers stable: the selfcheck parses between them.
 */
export function resolveDataRoot(
  env: Record<string, string | undefined>,
  platform: string,
  homedirValue: string,
  appDataPath?: string | undefined
): string {
  const explicit = env['FATIAO_DATA_ROOT']?.trim()
  if (explicit) return explicit
  const supplied = appDataPath?.trim()
  if (supplied) return join(supplied, 'Fatiao')
  if (platform === 'win32') {
    const appData = env['APPDATA']?.trim() || join(homedirValue, 'AppData', 'Roaming')
    return join(appData, 'Fatiao')
  }
  if (platform === 'darwin') {
    return join(homedirValue, 'Library', 'Application Support', 'Fatiao')
  }
  return join(homedirValue, '.fatiao')
}
// END dataroot-helper

// ── Global error capture ──────────────────────────────────────────────────────
// No handler ⇒ Electron shows the modal "A JavaScript error occurred in the main
// process" dialog and keeps a partially-broken main alive. Network-originated
// errors (ECONNRESET etc.) are transient — log the full stack and continue.
/**
 * Electron's appData root, guarded: the crash path runs this before
 * whenReady(), where app.getPath() may throw or return an unusable value.
 * undefined lets resolveDataRoot() fall back to the identical platform default.
 */
function electronAppDataPath(): string | undefined {
  try {
    const p = app.getPath('appData')
    return typeof p === 'string' && p.trim() ? p : undefined
  } catch {
    return undefined
  }
}

function crashLogPath(): string {
  const dr = resolveDataRoot(process.env, process.platform, homedir(), electronAppDataPath())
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

// Child process deaths (GPU/utility/renderer). A GPU-process death is the other
// known cause of "the window shows a stale/old frame for a moment" on Windows
// (the compositor restarts and presents whatever the DWM surface still holds),
// so record it: without this line such a report is undebuggable from a user's
// machine.
// GPU-process crash counter for the current launch, fed by the
// child-process-gone handler below and consumed by the crash-driven escalation.
let winGpuCrashCount = 0

app.on('child-process-gone', (_event, details) => {
  appendCrash(
    `child-process-gone:${details.type}`,
    `${details.reason} (exitCode=${details.exitCode} serviceName=${details.serviceName ?? '-'} name=${details.name ?? '-'})`,
  )
  // Crash-driven escalation (win32): a GPU-process crash is a symptom, not
  // necessarily a verdict — one crash on a healthy machine is transient and must
  // NOT write the marker. Count crashes per launch and re-probe the GPU state
  // after each; two or more crashes with software rendering afterwards escalate.
  if (process.platform !== 'win32') return
  if (details.type !== 'GPU' || details.reason !== 'crashed') return
  winGpuCrashCount += 1
  const crashes = winGpuCrashCount
  void (async () => {
    try {
      const info = (await app.getGPUInfo('basic')) as {
        gpuDevice?: Array<{ deviceString?: string }>
      }
      // Hardware-only signal: the transient gpu_compositing/software_rendering
      // status flips software after ANY crash and must not drive a permanent
      // downgrade of a machine that has a real GPU.
      const postCrashSoftwareRendering = gpuInfoIsSoftwareRendering(info)
      const marker = readWinPresentationMarker(winMarkerPath())
      const override = winGpuOverride(process.env)
      const escalate = shouldEscalateToSoftwareGpu({
        gpuCrashes: crashes,
        postCrashSoftwareRendering,
        overrideActive: override !== '',
        markerGpu: marker?.gpu,
      })
      appendCrash(
        'gpu-info',
        `post-GPU-crash probe (crash #${crashes}): escalate=${escalate} software=${postCrashSoftwareRendering} marker=${marker?.gpu ?? 'none'} override=${override === '' ? 'none' : override}`,
      )
      if (escalate) {
        writeWinPresentationMarker(winMarkerPath(), { gpu: 'off' })
        appendCrash(
          'gpu-info',
          `GPU process crashed ${crashes}x with software rendering after → software rendering (--disable-gpu) applies from the next launch`,
        )
      }
    } catch (err) {
      appendCrash(
        'gpu-info',
        `post-GPU-crash probe failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  })()
})

// Self-healing presentation fallback (win32) — the decision table lives in
// ./winPresentation.ts (electron-free, unit-tested). Summary of the measured
// evidence and the flag A/B is in that file's header + AGENTS.md.
//   FATIAO_WIN_GPU=<any> → an explicit choice wins over the marker
//   delete <dataRoot>/agent/win-presentation.json → revert the fallback
function winMarkerPath(): string {
  return winPresentationMarkerPath(
    resolveDataRoot(process.env, process.platform, homedir(), electronAppDataPath()),
  )
}



// WebMCP (Chromium M149–M156). Token hypothesized `WebMCP`; verify via
// about://flags #enable-webmcp-testing then about://version flag-switches-begin/end.
// If Chromium spelling differs, replace this string with the recorded token.
app.commandLine.appendSwitch('enable-features', 'WebMCP')

// Windows presentation workarounds. Two independent Chromium-on-Windows paths
// are known to present STALE window surfaces (an old page, a previously used
// dialog, or the window underneath bleeding through) — exactly what a user hit
// on a GPU-less cloud VM when a new DOM popup opened or when the window was
// re-focused:
//   1. the OS occlusion tracker (CalculateNativeWinOcclusion, M120+) stops frame
//      submission and DWM keeps compositing the stale surface. The flash is
//      triggered by focus changes, so this path is implicated directly.
//   2. the GPU/present path itself (ANGLE D3D11 + DirectComposition on a
//      software renderer). Measured: --disable-direct-composition and
//      --disable-gpu-compositing still glitched, --disable-gpu was stable.
// The table is pure (./winPresentation.ts); both are switchable at runtime so a
// bad machine can be worked around without a rebuild (Chromium also parses these
// from argv):
//   FATIAO_WIN_OCCLUSION=keep    → leave the occlusion tracker alone
//   FATIAO_WIN_GPU=dc            → --disable-direct-composition
//   FATIAO_WIN_GPU=compositing   → --disable-gpu-compositing (software compositing)
//   FATIAO_WIN_GPU=off           → --disable-gpu (+ compositing): software rendering
//   FATIAO_WIN_GPU=keep          → no extra switches (also disables the
//                                  self-healing marker below)
// Effective presentation mode for THIS launch, computed where the switches are
// applied and logged once app-ready (logs/errors.log). Without it a support
// engineer cannot tell whether the fallback was active when a GPU process still
// crashed afterwards.
let winPresentationMode: string | null = null
if (process.platform === 'win32') {
  const marker = readWinPresentationMarker(winMarkerPath())
  const switches = winPresentationSwitches({
    platform: process.platform,
    env: process.env,
    marker,
  })
  for (const parts of switches) {
    if (parts.length === 2) app.commandLine.appendSwitch(parts[0], parts[1])
    else app.commandLine.appendSwitch(parts[0])
  }
  winPresentationMode = describePresentationMode({
    marker,
    override: winGpuOverride(process.env),
    switches,
  })
}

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

// macOS source-run identity (QA10 W1-B). Electron's application name comes from
// the app's package.json, preferring `productName` over `name`: in a PACKAGED
// build electron-builder injects `productName: Fatiao`, but apps/desktop/
// package.json only has `name: fatiao-desktop` and NO productName — so a source
// run (`electron out/main/index.js`) presents as a foreign app: the menu-bar
// items derived from the app name (About / Services / Hide / Quit) and the
// default userData/sessionData directories say "fatiao-desktop"/"Electron".
// setName() is the only in-process override. It MUST run before the userData
// pin below: Electron derives the DEFAULT userData as `appData` + app.name, so
// naming first keeps the intended ONE directory (<appData>/Fatiao) — the
// explicit pin then re-asserts the identical path byte-for-byte.
// Accept-and-note: the macOS dock label and the bold app-menu title are drawn
// by the OS from the .app bundle (CFBundleName) — Electron documents that
// setName "does not affect the name that the OS uses", so the stock Electron
// binary keeps showing "Electron" there; that part is not fixable in repo code.
app.setName('Fatiao')

// One directory per user, always. Electron derives the default userData path
// from package.json `name` ("fatiao-desktop"), so the Chromium profile (cookies
// and localStorage backing the built-in browser) landed in a SECOND directory
// next to the app's own data root ("Fatiao"). Pin userData to the product name
// before the single-instance lock keys on it, so dev and packaged builds agree
// and only one directory exists.
{
  const appData = electronAppDataPath()
  if (appData) app.setPath('userData', join(appData, 'Fatiao'))
}

// Isolated profile (QA / second instance): honor FATIAO_DATA_ROOT as userData
// BEFORE the single-instance lock, or Electron keys the lock on the default
// AppData\Fatiao path and the second process just quits.
{
  const isolated = process.env['FATIAO_DATA_ROOT']?.trim()
  if (isolated) app.setPath('userData', isolated)
}

// Phase 0.6 fix (not macOS-only): @ff-labs/fff-node resolves its native library
// via require.resolve into a virtual app.asar path; a raw dlopen/LoadLibrary on
// that path fails (errno=20 on darwin, same class of failure on win32), so
// file.search/file.grep break in ANY packaged build. Install the narrow
// @ff-labs-only resolver rewrite at the earliest main-process point — before the
// `file` pack lazily loads fff-node (which only dlopens on first tool use).
// Provable no-op in dev: no path here contains app.asar.
installAsarNativePathRewrite()

// VC++ runtime for the host's native loads: fff_c.dll imports VCRUNTIME140.dll,
// and a machine without the redistributable fails file.search/file.grep with an
// opaque "os error 126" (measured on an ARM64 Windows box, 2026-10-10). The
// host stages the official 9 DLLs under resources/msvc/<platform>/ (#31:
// decoupled from the workshop-only knowledge pack; legacy vendor/msvc is a
// fallback in vcRuntimeDirs); prepend that dir once, before the lazy fff load.
// No-op on non-win32 and when the staged dir is absent (dev tree intact).
installVcRuntimePath(vcRuntimeDirs({ dirname: __dirname, resourcesPath: process.resourcesPath }))

// Single-instance lock: quit second instance, enter no-op mode.
//
// Steam launch gate first (packaged builds only). No launch path is checked:
// a direct exe/.app, a copied install, and a Steam-library launch (SteamAppId
// set) all continue. The old probe quit Steam launches with a not-logged-in
// dialog even when the account owned Fatiao. The call stays so a future gate
// has one wiring point; today it never probes and never quits. Dev builds and
// the test-only bypass (owned by steamLaunchGate) are no-ops.
let gotLock = false


// ── P0-B5 · packaged E2E entry hook ─────────────────────────────────────────
//
// WHY THIS EXISTS
// A PACKAGED Electron app ignores an app-path argument: launching
//   <packaged>/fatiao-desktop <resources>/app.asar/out/main/packagedExportE2e.js
// silently boots the REAL product (Steam init, main window, …) instead of the requested entry
// (measured on the linux `--linux dir` build). The dev-time trick used by
// scripts/run-e2e-all.mjs — `electron <entryPath>` — therefore stops working the moment the app
// is packaged, and the P0-B5 smoke has to run the PACKAGED binary. This environment variable is
// the only channel left.
//
// FAIL-CLOSED, AND WHY THAT IS THE POINT
// The requested name is looked up in a hard-coded allowlist; nothing a caller supplies ever reaches
// a path or a require(). An unknown value exits NON-ZERO instead of being ignored: silently
// ignoring it would boot the product GUI inside the smoke run, which then looks like a pass (exit
// 0) while the exports were never exercised. A loud failure is the only outcome that cannot be
// misread as green — the same reason the smoke script refuses to SKIP a missing artifact directory.
const PACKAGED_E2E_ENTRIES: Record<string, string> = {
  packagedExportE2e: './packagedExportE2e',
  // Kept so the packaged smoke can also drive an already-existing entry; harmless in the product
  // because it is only reachable through this opt-in variable.
  rendererClicksE2e: './rendererClicksE2e',
  // QA-1028 #6: packaged probe for the macOS background-run notice. Drives the
  // PRODUCT's notifier so `notified/delivered/degraded` is its own verdict.
  noticeE2e: './noticeE2e',
}

/** `undefined` when unset; the allowlisted relative bundle name, or `null` for an unknown value. */
function resolvePackagedE2eEntry(raw: string | undefined): string | undefined | null {
  const name = (raw ?? '').trim()
  if (!name) return undefined
  return PACKAGED_E2E_ENTRIES[name] ?? null
}

const packagedE2eEntryName = (process.env['FATIAO_E2E_ENTRY'] ?? '').trim()
const packagedE2eEntryFile = resolvePackagedE2eEntry(process.env['FATIAO_E2E_ENTRY'])

if (packagedE2eEntryFile === null) {
  // Unknown value → fail closed (exit 2). Never fall through to the product boot.
  console.error(
    `[e2e-entry] refusing FATIAO_E2E_ENTRY=${JSON.stringify(packagedE2eEntryName)}: not in the allowlist ` +
      `[${Object.keys(PACKAGED_E2E_ENTRIES).join(', ')}]. Unknown values fail closed; the product GUI is NOT started.`,
  )
  app.exit(2)
} else if (packagedE2eEntryFile) {
  // Load the entry from its own bundle next to index.js (out/main/<name>.js, inside app.asar when
  // packaged). The path is built ONLY from `__dirname` plus the allowlist value — the env var itself
  // never reaches a path or a require, so it cannot select an arbitrary module.
  console.log(`[e2e-entry] running packaged E2E entry ${packagedE2eEntryName} (product boot skipped)`)
  try {
    createRequire(__filename)(join(__dirname, packagedE2eEntryFile))
  } catch (err) {
    console.error(`[e2e-entry] failed to load entry ${packagedE2eEntryName}:`, err)
    app.exit(2)
  }
} else {
  // Normal product launch. Unchanged when FATIAO_E2E_ENTRY is unset: the whole launch sequence below
  // is byte-identical to before this hook.
  void (async () => {
    try {
      const { runSteamLaunchGateForAppStartup } = await import('./workshop/steamLaunchGate')
      const gate = await runSteamLaunchGateForAppStartup({
        dataRoot: resolveDataRoot(process.env, process.platform, homedir(), electronAppDataPath()),
      })
      if (gate !== 'continue') {
        app.quit()
        return
      }
    } catch (err) {
      // fail-open: a gate crash must not brick a packaged install
      console.error('[steam] launch gate failed open:', err)
    }
    gotLock = app.requestSingleInstanceLock()
    if (!gotLock) {
      app.quit()
      return
    }
    bootstrap()
  })()
}

let mainWindow: BrowserWindow | null = null
let isQuitting = false

// ── Power / App Nap (plan Phase 3.4) ─────────────────────────────────────────
// The app is close-to-tray, so the DEFAULT state is windowless — exactly where
// macOS App-Naps the process, throttling the automation pack's timers and long
// agent runs. Hold a `prevent-app-suspension` blocker exactly while ≥1 run is
// live and release it when the last one ends. Idempotent on purpose: the blocker
// id is created once (re-checked with isStarted) and nulled before stop, so a
// leaked blocker (silent battery drain) is impossible.
let powerBlockerId: number | null = null

/** Apply/clear the run-active power + throttling state. Safe to call repeatedly. */
function setRunActive(active: boolean): void {
  if (active) {
    if (powerBlockerId === null || !powerSaveBlocker.isStarted(powerBlockerId)) {
      powerBlockerId = powerSaveBlocker.start('prevent-app-suspension')
    }
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.setBackgroundThrottling(false)
      }
    } catch {
      /* window/webContents destroyed mid-flight */
    }
  } else {
    releasePowerBlocker()
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.setBackgroundThrottling(true)
      }
    } catch {
      /* window/webContents destroyed mid-flight */
    }
  }
}

/** Stop the suspension blocker if one is held. Idempotent; never throws. */
function releasePowerBlocker(): void {
  if (powerBlockerId === null) return
  const id = powerBlockerId
  powerBlockerId = null
  try {
    powerSaveBlocker.stop(id)
  } catch {
    /* already stopped */
  }
}

function resolveWindowIcon(): string | undefined {
  const candidates = [join(__dirname, '../../build/icon.ico'), join(app.getAppPath(), 'build/icon.ico')]
  return candidates.find((p) => existsSync(p))
}

// Window geometry (QA-174 §6). `createWindow()` keeps NO module-level dataRoot:
// it is called from whenReady() (which resolves the root) AND from 'activate'
// (which fires long after), so both the bounds and the data root are arguments.
// A second module-level dataRoot could drift from the one whenReady() resolved.
interface CreateWindowOptions {
  bounds: WindowBounds
  maximized: boolean
  dataRoot: string
}

/** Debounced resize/move persistence — a drag emits dozens of events per second. */
const WINDOW_STATE_DEBOUNCE_MS = 400

/**
 * Persist the window's NORMAL bounds + maximize flag under the resolved data
 * root. Skips minimized/fullscreen windows (their bounds are not the user's
 * normal geometry) and never throws.
 */
function persistWindowState(win: BrowserWindow | null, dataRoot: string): void {
  try {
    if (!win || win.isDestroyed()) return
    if (win.isMinimized() || win.isFullScreen()) return
    writeWindowState(dataRoot, {
      version: 1,
      bounds: win.getNormalBounds(),
      maximized: win.isMaximized(),
    })
  } catch {
    /* window bookkeeping must never break quit/close */
  }
}

/** Work area of the display the saved bounds live on (multi-monitor), else primary. */
function workAreaForSaved(saved: unknown): Electron.Rectangle {
  const bounds = (saved as { bounds?: WindowBounds } | null | undefined)?.bounds
  if (bounds) {
    try {
      return screen.getDisplayMatching(bounds).workArea
    } catch {
      /* fall through to primary */
    }
  }
  return screen.getPrimaryDisplay().workArea
}

function createWindow({ bounds, maximized, dataRoot }: CreateWindowOptions): void {
  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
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

  // A run may already be live when the window is (re)created (activate() path);
  // re-assert the no-throttle state so App Nap cannot starve it.
  if (powerBlockerId !== null) {
    try {
      mainWindow.webContents.setBackgroundThrottling(false)
    } catch {
      /* ignore */
    }
  }

  // Mic gate: 'media' only when an enabled plugin declares capabilities.media; other
  // permissions keep pre-handler auto-approve behavior. Browser pools deny-all on their
  // own partitions (browserTabPool/browserFetch) and are untouched. macOS TCC remains OS-level.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    const allowed = mediaGateAllows(process.env['FATIAO_DATA_ROOT'], permission)
    // mediaGate stays the capability DECISION (does media prompting happen at
    // all). Only BEHIND that gate, on darwin, do we make the explicit TCC
    // request so the OS mic prompt is attributed to this app's identity
    // (permissions.ts wrapper). Fire-and-forget: it must never delay or override
    // the gate — non-darwin is a strict no-op, so win32 stays byte-identical.
    if (allowed && permission === 'media') {
      void askForMicrophoneAccess()
    }
    callback(allowed)
  })

  // Resize/move persistence (debounced): the user's drag wins on the next launch.
  let saveStateTimer: NodeJS.Timeout | null = null
  const scheduleWindowStateSave = (): void => {
    if (saveStateTimer) clearTimeout(saveStateTimer)
    saveStateTimer = setTimeout(() => {
      saveStateTimer = null
      persistWindowState(mainWindow, dataRoot)
    }, WINDOW_STATE_DEBOUNCE_MS)
    // Never hold the event loop open on quit.
    if (typeof saveStateTimer.unref === 'function') saveStateTimer.unref()
  }
  mainWindow.on('resize', scheduleWindowStateSave)
  mainWindow.on('move', scheduleWindowStateSave)

  mainWindow.on('ready-to-show', () => {
    // Restore the maximize flag AFTER the first paint, so the window never shows
    // a full-screen flash of the normal size. The normal bounds stay what the
    // user last dragged (getNormalBounds()), so un-maximize returns to them.
    if (maximized) {
      try {
        mainWindow?.maximize()
      } catch {
        /* maximization is cosmetic; never block the first paint */
      }
    }
    mainWindow?.show()
  })

  // Close-to-tray: hide instead of destroying the window unless quitting.
  // No tray on win32/linux ⇒ never swallow close (user would lose all UI).
  const canHideToTray = (): boolean =>
    process.platform === 'darwin' || hasTray()
  mainWindow.on('close', (e) => {
    if (isQuitting) {
      persistWindowState(mainWindow, dataRoot)
      return
    }
    if (!canHideToTray()) {
      // No tray affordance exists: allow normal close/quit.
      persistWindowState(mainWindow, dataRoot)
      isQuitting = true
      return
    }
    // macOS fullscreen: hiding while fullscreen leaves a black screen on
    // return. Exit fullscreen first, hide on leave-full-screen, and do not
    // persist fullscreen bounds (persistWindowState already skips fullscreen).
    if (process.platform === 'darwin' && mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen()) {
      e.preventDefault()
      mainWindow.once('leave-full-screen', () => {
        if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.hide()
      })
      mainWindow.setFullScreen(false)
      return
    }
    // Persist on every close, including the close-to-tray hide, so the size the
    // user left behind survives even when the app keeps running in the tray.
    persistWindowState(mainWindow, dataRoot)
    e.preventDefault()
    mainWindow?.hide()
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
  // Reset once a load finishes stably so a SECOND crash days later can recover
  // too; rapid crash loops still stop because the flag only clears on load.
  let reloadAfterCrash = false
  let crashReloadCount = 0
  mainWindow.webContents.on('did-finish-load', () => {
    // Stable load ⇒ re-arm crash recovery (bounded: count caps total reloads).
    if (crashReloadCount < 5) reloadAfterCrash = false
  })
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[main] render-process-gone', details.reason, details.exitCode)
    if (!mainWindow || mainWindow.isDestroyed() || reloadAfterCrash) return
    if (crashReloadCount >= 5) return
    reloadAfterCrash = true
    crashReloadCount++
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

  // Navigation guard: the app window may only stay on the packaged renderer or
  // the configured dev renderer origin. External links go through the
  // setWindowOpenHandler above; webview attachment is never allowed.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowedDevOrigin = is.dev ? process.env['ELECTRON_RENDERER_URL'] : ''
    if (!isTrustedAppUrl(url, allowedDevOrigin)) event.preventDefault()
  })
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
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
  // Office engine CLI (P1-C3): export FATIAO_OFFICE_CLI and prepend
  // <resources>/office/bin to process.env.PATH BEFORE any plugin host / sandbox worker
  // spawns, so the skills' Python resolves the bundled engine before any user-installed
  // LibreOffice (`soffice` stays reachable as the documented last-resort fallback, and is
  // never removed from PATH). Strictly fail-closed: nothing is exported when the launcher
  // is not on disk — a path to a missing file would turn "engine not bundled" into a
  // spawn ENOENT, a worse diagnosis than the Python side's own clear message.
  if (applyOfficeCliEnv(process.env)) {
    console.log('[boot] office engine CLI:', process.env['FATIAO_OFFICE_CLI'])
  }

  // POSIX PATH (plan 3.1): a Finder/Dock/Steam launch inherits launchd's minimal
  // PATH, so the agent shell cannot see Homebrew node/python3/brew/ffmpeg/yt-dlp.
  // Augment process.env.PATH BEFORE any plugin host / worker spawns. Strict no-op
  // on win32 (and every non-darwin platform).
  if (applyDarwinPathAugmentation(process.env, process.platform, homedir())) {
    console.log('[boot] augmented PATH for darwin:', process.env['PATH'])
  }

  // Power/App Nap: keep the suspension blocker in lock-step with run activity.
  setRunActivityObserver((activeRunCount) => setRunActive(activeRunCount > 0))

  // Focus/restore existing window when second instance launched.
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    electronApp.setAppUserModelId('com.fatiao.desktop')

    // Which presentation mode this launch actually runs in — the first thing to
    // check when a GPU-process crash is reported after a fallback was applied.
    if (process.platform === 'win32' && winPresentationMode !== null) {
      appendCrash('gpu-info', `presentation mode: ${winPresentationMode}`)
    }

    // Presentation diagnostics (Windows only): record the active GPU adapter +
    // compositing feature status once per launch. The "window flashes an old
    // frame" family is driver/compositor dependent, so this is the only way to
    // tell a broken-driver machine from a Chromium bug after the fact. Fire and
    // forget — never delay the window on GPU probing.
    if (process.platform === 'win32') {
      void (async () => {
        try {
          const info = (await app.getGPUInfo('basic')) as {
            gpuDevice?: Array<{ deviceString?: string; driverVendor?: string; driverVersion?: string; active?: boolean }>
            auxAttributes?: Record<string, unknown>
          }
          const devices = (info.gpuDevice ?? []).map((d) => ({
            name: d.deviceString,
            vendor: d.driverVendor,
            driver: d.driverVersion,
            active: d.active,
          }))
          const featureStatus = app.getGPUFeatureStatus()
          appendCrash(
            'gpu-info',
            JSON.stringify({
              devices,
              softwareRendering: info.auxAttributes?.['software_rendering'] ?? null,
              featureStatus,
            }),
          )
          // No real GPU (software renderer device) = the machine class where
          // window frames go stale. Persist the software-rendering fallback for
          // the NEXT launch; machines with a real GPU never write this.
          // The HARDWARE signal is used on purpose (not the transient
          // gpu_compositing status, which also goes software after a one-off GPU
          // process crash on healthy machines).
          if (
            gpuDevicesAreAllSoftware(info.gpuDevice) &&
            winGpuOverride(process.env) === '' &&
            readWinPresentationMarker(winMarkerPath())?.gpu !== 'off'
          ) {
            writeWinPresentationMarker(winMarkerPath(), { gpu: 'off' })
            appendCrash(
              'gpu-info',
              'software GPU device detected → software rendering (--disable-gpu) applies from the next launch',
            )
          }
        } catch (err) {
          appendCrash('gpu-info', `failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })()
    }

    // Dev only: this runs the stock Electron binary, so the Dock would show
    // Electron's icon. Packaged builds take theirs from build/icon.icns via
    // electron-builder's mac.icon (CFBundleIconFile), which is already correct.
    if (process.platform === 'darwin' && !app.isPackaged) {
      try {
        const iconPath = join(app.getAppPath(), 'build/icon.png')
        if (existsSync(iconPath)) app.dock?.setIcon(iconPath)
      } catch { /* cosmetic only */ }
    }

    // Power/App Nap (Phase 3.4): powerMonitor/powerSaveBlocker are only usable
    // after app-ready. Re-assert the blocker after a resume (the OS drops power
    // requests across sleep); log suspend so App-Nap regressions are visible.
    powerMonitor.on('resume', () => {
      void resumeSharingAfterSuspend().catch(() => {})
      if (powerBlockerId !== null && !powerSaveBlocker.isStarted(powerBlockerId)) {
        powerBlockerId = powerSaveBlocker.start('prevent-app-suspension')
      }
    })
    powerMonitor.on('suspend', () => {
      void pauseSharingForSuspend().catch(() => {})
      console.log('[power] system suspend; blocker held:', powerBlockerId !== null)
    })

    // Default File/Edit menu is noise on Windows desktop apps; keep macOS app menu.
    if (process.platform !== 'darwin') {
      Menu.setApplicationMenu(null)
    }

    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    const dataRoot = resolveDataRoot(process.env, process.platform, homedir(), electronAppDataPath())
    process.env['FATIAO_DATA_ROOT'] = dataRoot
    // Node 24 compile cache fail-open
    if (process.env['FATIAO_DISABLE_COMPILE_CACHE'] !== '1') {
      try {
        const cacheDir = process.env['NODE_COMPILE_CACHE'] || join(dataRoot, 'cache', 'v8-compile-cache')
        const enableCache = (nodeModule as unknown as { enableCompileCache?: (dir?: string) => unknown }).enableCompileCache
        if (typeof enableCache === 'function') enableCache(cacheDir)
        const flushCache = (nodeModule as unknown as { flushCompileCache?: () => void }).flushCompileCache
        if (typeof flushCache === 'function') {
          const t = setTimeout(() => { try { flushCache() } catch { /* ignore */ } }, 5000)
          if (typeof t.unref === 'function') t.unref()
        }
      } catch {
        /* fail-open on read-only paths */
      }
    }
    migrateAgentLayoutIfNeeded(dataRoot)
    // #166 凭据隔离：把 agent/auth.json 里的明文 provider key 封进 OS 级存储
    // （Win=DPAPI / mac=Keychain），并校验读回成功后才抹掉明文。幂等；失败只
    // 记诊断、绝不阻断启动，也绝不丢 key（失败时 auth.json 原样不动）。
    migrateAuthJsonToEncryptedSafe(dataRoot)
    setSettingsDataRoot(dataRoot)
    setArtifactDataRoot(dataRoot)
    // #200: blob files with no index row (a crashed import, or an ingest that lost
    // the race with a session delete) are invisible to every delete path, so they
    // are swept once at boot. Nothing can be in flight here.
    try {
      sweepOrphanArtifactBlobs(0)
    } catch {
      /* hygiene only — never blocks startup */
    }
    const droppedGhostIds = setSessionsDataRoot(dataRoot)
    // issue #233: host-owned search index under <dataRoot>/search. The artifact
    // lifecycle hook keeps artifact text current from the save/delete paths;
    // transcript files are refreshed incrementally on the query path.
    if (openSearchIndex(dataRoot)) {
      setArtifactIndexHook((ev) => {
        if (ev.type === 'save') indexArtifactDocument(ev.doc)
        else removeArtifactFromIndex(ev.id)
      })
    }
    // Sandbox fallback base: the folder a session's artifacts move to when the
    // sandbox cannot be given write access to the session folder. It MUST be
    // outside the data root (a subfolder inherits the same ownership problem)
    // and must survive reboots and disk cleanup, so: per-user local app data,
    // never %TEMP%, never userData (an isolated FATIAO_DATA_ROOT profile pins
    // userData to the data root itself — verified on the QA box).
    try {
      const localAppData = process.env['LOCALAPPDATA']?.trim()
      setSessionArtifactBase(
        pickSessionArtifactBase(dataRoot, [
          localAppData ? join(localAppData, 'Fatiao', 'session-artifacts') : undefined,
          join(homedir(), '.fatiao-session-artifacts'),
        ]),
      )
    } catch {
      setSessionArtifactBase(undefined)
    }
    setModelAuthDataRoot(dataRoot)
    // OAuth host: configure gateway + credential store, then init in background.
    // Signed-out is the normal first launch; init never blocks the window.
    configureOAuthHost(dataRoot, {
      sendEvent: (payload) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('modelAuth:event', payload)
        }
      },
      credentialStore: getCredentialStore(dataRoot),
      appVersion: app.getVersion(),
    })
    void initOAuthHost().catch((err) => console.warn('[oauth] host init failed:', err))
    // MCP: create the host for THIS data root and start reading <dataRoot>/agent/
    // mcp.json + connecting the enabled servers in the BACKGROUND. Returns
    // immediately (window creation is far below and does not await it); a
    // corrupt config or an unreachable server is logged and surfaced through
    // mcp:list, never thrown into boot and never rewritten.
    startMcpRuntime(dataRoot)
    setAutomationsDataRoot(dataRoot)
    // Pack-owned stores (agent/plugins/<slug>/data) — runs before seed/load so the
    // packs find their data where they expect it. Inert until a pack owns its store.
    migratePackDataDirs(dataRoot)
    // Fresh-install snapshot BEFORE any seed runs (seed creates agent/plugins
    // + agent/skills, which would defeat the fresh-install detector).
    const isFreshFatiaoInstall = isFreshInstall(dataRoot, existsSync)
    // Seed bundled factory plugins to disk FIRST so knowledgeWanted() can read
    // the knowledge pack off disk before the knowledge gate below.
    const { heavyPromise: heavyPluginSeedPromise, heavySeeded: heavyPluginSeeded } = seedBundledPluginsBoot(dataRoot)
    // Seed bundled skills too: the skill-declared deck family's gate reads the
    // skill's enabled state off disk, so it must exist before the family sync
    // below (registerSkillsIpc seeds again later; idempotent).
    try {
      seedDefaultSkills(dataRoot, { oncePerProcess: true })
    } catch (err) {
      console.error('[skills] seedDefaultSkills failed', err)
    }
    // QA-F1: the knowledge:* IPC dispatch shell is registered unconditionally
    // once at boot. Its handlers resolve the active pack per call and return a
    // structured PACK_MISSING (E_PLUGIN_DISABLED) when no knowledge pack is
    // active, instead of Electron throwing "No handler registered". Tool
    // registration and pack backend startup remain gated by knowledgeWanted.
    let knowledgeIpcRegistered = false
    if (!knowledgeIpcRegistered) {
      knowledgeIpcRegistered = true
      registerKnowledgeIpc(dataRoot)
    }
    let knowledgeRegistered = false
    if (knowledgeWanted(dataRoot)) {
      knowledgeRegistered = true
      registerKnowledgeTools()
    }
    // Register IPC handlers
    registerAutomationIpc()
    // Fatiao host tools: static STAGE1 skill.* / plugin.* defs — registered once
    // here (was lost when registerCoreTools left the boot path in f91c405).
    registerSkillTools()
    registerSkillAuthorTool()
    registerPluginTools()
    registerBrowserTools()
    registerFileSearchTools()
    registerAutomationTools()
    registerArtifactImportTools()
    registerVaultTools()
    // models-* agent tools (custom model CRUD): host-owned since the `models`
    // pack was removed (2026-10-27) — same boot slot the other static host
    // tool groups are registered in.
    registerCustomModelTools()
    // #253 — `a2a_list_bots` / `a2a_send`: any bot may discover peers and send an
    // A2A request during a run. Host-owned registry tools, so BOTH seats get them
    // (the sandbox worker's allowlist is built from the same registry).
    registerA2aTools()
    // #255 — the cross-bot management surface. Read-only `bot_list`/`bot_get` are
    // allowlisted (Tier-1); every write goes through the approval gate, and
    // destructive actions fail closed on unattended runs.
    registerBotTools()
    // #253 — external IM channel outbound file tool (`channel.send_file`).
    registerChannelTools()
    // #256 — virtual desktop host tool registration (idempotent)
    registerDesktopTools()
    // #8 — `chat.react`: agent → user tapbacks (registry tool, so both the
    // in-proc seat and the sandboxed-worker allowlist see it).
    registerChatReactionTools()
    // #183: 主动消息（proactive）是纯插件包（resources/plugins/proactive）自带的
    // 每小时 tick —— boot 不注册它的工具，宿主也不调度它；`src/main/agent/proactive/**`
    // 已整目录删除，主进程没有任何 proactive 调度器。
    // Desktop family tools register from the enabled owner packs (idempotent
    // diff, async). Fail-fast AFTER the sync resolves so the assert never races
    // the family registration.
    let postPaintBootStarted = false
    const startPostPaintBoot = (): void => {
      if (postPaintBootStarted) return
      postPaintBootStarted = true
      void (async () => {
        await heavyPluginSeedPromise
        // #318: heavy packs (knowledge / computer-use) are staged AFTER the
        // window was already showing the pre-seed plugin list. Without this
        // refresh the knowledge UI slots and heavy-pack models only appear on
        // the NEXT launch. Re-broadcast the plugin list and re-register plugin
        // providers against a fresh auth runtime.
        if (heavyPluginSeeded.length > 0) {
          try {
            const [{ notifyPluginsChanged }, { invalidateModelAuthRuntime, syncPluginProviders }, { notifyProvidersChanged }] =
              await Promise.all([
                import('./pluginsIpc'),
                import('./agent/modelAuth'),
                import('./agent/modelAuthIpc'),
              ])
            notifyPluginsChanged()
            invalidateModelAuthRuntime()
            await syncPluginProviders(dataRoot)
            notifyProvidersChanged()
          } catch (err) {
            console.error('[boot] post-heavy plugin refresh failed:', err)
          }
        }
        if (!knowledgeRegistered && knowledgeWanted(dataRoot)) {
          knowledgeRegistered = true
          registerKnowledgeTools()
        }
        await syncFamilyRegistrations(dataRoot)
        assertBridgedRegistryComplete(dataRoot)
        await invokePluginService('windows', 'setDataRoot', { root: dataRoot }).catch(() => {})
        try {
          await loadEnabledPackBackends(dataRoot)
          configureHostAutomation({
            dataRoot,
            hostCall: (name, args) => callHostService(name, args, 'automation'),
          })
          startHostAutomation()
          if (knowledgeWanted(dataRoot)) {
            await invokePluginService('knowledge', 'setDataRoot', { root: dataRoot }).catch(
              (err) => console.error('[boot] knowledge setDataRoot failed:', err),
            )
          }
          await emitHostLifecycle({ type: 'app-ready' })
        } catch (err) {
          console.error('[boot] pack backend load / lifecycle failed:', err)
        }
      })().catch((err) => {
        console.error('[boot] bridged tool registry incomplete:', err)
        app.exit(1)
      })
    }

    // Startup wiring: bridgePolicy's toolCapability/riskForTool read the
    // module-level dataRoot. app has a single global dataRoot, so set once.
    setBridgeDataRoot(dataRoot)
    registerToolsIpc()
    // QA-1026 §6: the run-completion notifier lives in agentIpc (built from the
    // same window getter, so the focus test and the click target cannot drift);
    // the only dep it cannot reach from there is the mirrored UI locale.
    registerAgentIpc(() => mainWindow, { locale: () => getTrayLocale() })
    registerSettingsIpc(() => mainWindow)
    registerThemeIpc()
    registerModelAuthIpc(() => mainWindow)
    registerArtifactIpc(() => mainWindow)
    // issue #192 lane L4：资源库页的取数/删除/下载/改名。必须排在 registerArtifactIpc
    // 之后 —— `library:rename` 用它的 artifact-change notifier 广播新 meta，注册顺序
    // 决定通知器在第一次改名时已经接好线。
    registerLibraryIpc(() => mainWindow)
    registerSearchIpc(() => mainWindow)
    registerSessionIpc(() => mainWindow)
    // #117: host-owned todo + subagent preset IPC, gated by the main window sender.
    registerTodoIpc(dataRoot, () => mainWindow, ipcMain)
    registerSubagentIpc(
      dataRoot,
      (event) => {
        const ev = event as { senderFrame?: unknown; sender?: unknown } | null | undefined
        return isTrustedSender(ev?.senderFrame ?? ev?.sender, mainWindow?.webContents)
      },
      ipcMain,
    )
    // 活动页取数（lane B1）：两个只读 handle（审批审计 + 自动化运行），同样拿主
    // 窗口做发送方闸门，dataRoot 跟 sessionIpc 用同一个。
    registerActivityIpc(() => mainWindow, () => dataRoot)
    // #169 灵感页：只读卡片流（本地素材 → LLM 改写），5 分钟缓存。
    registerIdeasIpc(() => mainWindow)
    // Pack-created sessions (automation plugin jobs) broadcast through the same
    // session:changed channel as agent runs, with relativeDir/title so the
    // renderer can show + label them live.
    setHostRuntimeHooks({
      broadcastSessionChanged: (sessionId, extra) => broadcastSessionChanged(sessionId, false, extra),
    })
    // Phase 1.3: idle/cap LRU reaper for the resident session cache.
    startResidentSessionReaper()
    registerSkillsIpc(dataRoot)
    startPluginHost(dataRoot)
    registerPluginsIpc(dataRoot, () => mainWindow)
    // MCP config channels: mcp:list / mcp:save / mcp:refresh — main-window sender
    // gate + Result envelope, same as every other feature module here.
    registerMcpIpc(() => mainWindow, () => dataRoot)
    registerComposerIpc(dataRoot, ipcMain)
    registerMessageIpc(dataRoot, ipcMain)
    registerPluginAskIpc(dataRoot, ipcMain)
    // PORT A: generic renderer → pack service RPC.
    registerPluginCallIpc(() => dataRoot, () => mainWindow)
    registerWorkshopIpc(dataRoot, () => mainWindow)
    registerSteamProfileIpc(() => mainWindow)
    registerSteamMicrotxnIpc(() => mainWindow)
    registerBrowserIpc(() => mainWindow)
    // #248 多 Bot：Bot 是一等宿主实体。老数据根读出来就是 `default` 一个 bot
    // （`ensureDefaultBot` 幂等，零搬移），新 bot 才有自己的 bots/<id>/。
    registerBotsIpc(() => mainWindow, () => dataRoot)
    // Per-bot daily 03:00 structured consolidation. Best-effort: a bad
    // registry or missing model must never keep the window from opening.
    try {
      startConsolidationScheduler({
        dataRoot,
        listBotIds: () => listBots(dataRoot).map((b) => b.id),
        completeOnce: async (args) => {
          const res = await callHostService('completeOnce', args, 'memory')
          return res as {
            ok?: boolean
            text?: string
            value?: string
            message?: string
          }
        },
        onBotMemoryChanged: (botId) =>
          emitBotChangeEvent({ kind: 'memory', botId, action: 'bot.memory.consolidate' }),
      })
    } catch (err) {
      console.error('[memoryConsolidation] start failed:', err instanceof Error ? err.message : String(err))
    }
    // #253 — the A2A bus. Registered right after the bots IPC: an A2A target is
    // a bot, so the bus has nothing to say until the registry (and `default`)
    // exists.
    registerA2aIpc(() => mainWindow, () => dataRoot)
    // #251 — the retired `agents` pack's five channel adapters are host code now.
    // One gateway per data root: it adopts a legacy pack install, then starts the
    // enabled channel runtimes (fire-and-forget: a channel that cannot start must
    // never keep the window from opening). `bots:delete` reaches the teardown
    // through `bots/hooks.ts#disconnectChannels`.
    registerChannelsIpc(() => mainWindow, () => dataRoot)
    // #254: the right sidebar is a live desktop viewport (observe / take over).
    registerDesktopViewIpc(() => mainWindow)
    // Slides workbench (PLAN §6): probe/open/close/getState + workspace:state
    // push. The dev-server registry's before-quit cleanup is registered inside.
    registerWorkspaceIpc(() => mainWindow)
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

    // Resolve the geometry HERE (app is ready ⇒ screen.* is usable) and hand it
    // to createWindow() together with the data root resolved above.
    const savedState = readWindowState(dataRoot)
    const initialWindow = computeInitialBounds({
      saved: savedState,
      workArea: workAreaForSaved(savedState),
      min: { width: 800, height: 560 },
    })
    createWindow({ ...initialWindow, dataRoot })
    const schedulePostPaintBoot = (): void => {
      const t = setTimeout(startPostPaintBoot, 150)
      if (typeof t.unref === 'function') t.unref()
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.once('ready-to-show', schedulePostPaintBoot)
    }
    const postPaintFallback = setTimeout(startPostPaintBoot, 3500)
    if (typeof postPaintFallback.unref === 'function') postPaintFallback.unref()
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
    let isRestarting = false
    setupTray({
      getMainWindow: () => mainWindow,
      requestQuit: () => {
        isQuitting = true
        app.quit()
      },
      requestRestart: () => {
        if (isRestarting) return
        isRestarting = true
        app.relaunch()
        if (typeof app.releaseSingleInstanceLock === 'function') app.releaseSingleInstanceLock()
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
      if (!mainWindow || mainWindow.isDestroyed()) {
        // Same geometry decision as the first launch — the data root is the one
        // whenReady() resolved (no second module-level resolver to drift).
        const savedState = readWindowState(dataRoot)
        const reactivated = computeInitialBounds({
          saved: savedState,
          workArea: workAreaForSaved(savedState),
          min: { width: 800, height: 560 },
        })
        createWindow({ ...reactivated, dataRoot })
      } else {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
      }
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

let quitCleanupDone = false

app.on('before-quit', (e) => {
  isQuitting = true
  // Graceful async cleanup: disposeOAuthHost/shutdownMcpRuntime may spawn
  // detached children (e.g. `agy`) whose teardown is async. First pass defers
  // quit, awaits both (bounded), then re-quits with the done flag set.
  if (!quitCleanupDone) {
    e.preventDefault()
    quitCleanupDone = true
    const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
    void (async () => {
      try {
        await Promise.race([shutdownMcpRuntime(), delay(2500)])
      } catch (err) {
        console.error('[before-quit] MCP shutdown failed:', err)
      }
      // Remaining sync cleanups; all async teardown is bounded-await in one
      // barrier so no module can register a standalone fire-and-forget quit
      // listener that races the final re-quit.
      setRunActivityObserver(null)
      releasePowerBlocker()
      try {
        stopConsolidationScheduler()
      } catch {
        /* best-effort */
      }
      try {
        closeMemoryDb()
      } catch {
        /* best-effort */
      }
      stopHostAutomation()
      const disposeOAuthBounded = (): Promise<void> => {
        try {
          // Sibling lanes made disposeOAuthHost async; Promise.resolve keeps
          // this source compatible with both sync and Promise<void> signatures.
          return Promise.resolve(disposeOAuthHost())
        } catch (err) {
          return Promise.reject(err)
        }
      }
      try {
        await Promise.race([
          Promise.allSettled([
            disposeOAuthBounded().catch((err) =>
              console.error('[before-quit] OAuth dispose failed:', err),
            ),
            stopAllWorkspaces().catch((err) =>
              console.error('[before-quit] workspace stop failed:', err),
            ),
            disposeDesktopView().catch((err) =>
              console.error('[before-quit] desktop view dispose failed:', err),
            ),
            disposeContainerDesktop().catch((err) =>
              console.error('[before-quit] container desktop dispose failed:', err),
            ),
            emitHostLifecycle({ type: 'before-quit' }).catch((err) =>
              console.error('[before-quit] lifecycle emit failed:', err),
            ),
            shutdownChannelManager().catch((err) =>
              console.error('[before-quit] channel shutdown failed:', err),
            ),
          ]),
          delay(2500),
        ])
      } catch (err) {
        console.error('[before-quit] shutdown race failed:', err)
      }
      stopPluginHost()
      destroyTray()
      app.quit()
    })()
    return
  }
  // Second pass (after app.quit() above): flag already set, fall through.
  setRunActivityObserver(null)
  releasePowerBlocker()
  try {
    stopConsolidationScheduler()
  } catch {
    /* best-effort */
  }
  try {
    closeMemoryDb()
  } catch {
    /* best-effort */
  }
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
