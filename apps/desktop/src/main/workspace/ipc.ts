/**
 * workspace/ipc.ts — Lane L3: the `workspace:*` IPC orchestration.
 *
 * This module wires the renderer-facing channels to the pieces built by the
 * other lanes: L1's toolchain probe, L2's dev-server/registry, the existing
 * `browserViewHost` tab pool, and L3's pure `decideOpen` routing table.
 *
 * ⚠️ This file imports `electron`, so it CANNOT be imported by a plain-node
 * selfcheck. All pure logic that a selfcheck must cover lives in
 * `./openRouting.ts` (+ the frozen `./protocol.ts`), which
 * `openRouting.selfcheck.mjs` exercises directly.
 *
 * It is deliberately NOT wired into `apps/desktop/src/main/index.ts` (out of
 * this lane's ownership): the integration owner calls
 *   `registerWorkspaceIpc(() => mainWindow)`
 * exactly like `registerBrowserIpc`. See the lane report §3.
 *
 * Channel shapes (frozen by `protocol.WORKSPACE_CHANNELS`):
 *   workspace:probe    ({ sessionId })              → Result<ProbeResult>
 *   workspace:open     ({ sessionId, path, focus? })→ Result<WorkspaceState>
 *   workspace:close    ({ sessionId, path })        → Result<undefined>
 *   workspace:getState ({ sessionId })              → Result<WorkspaceState | null>
 *   workspace:state    (push, main → renderer)      → WorkspaceState (same shape as browser:state)
 *
 * `openWorkspace(sessionId, path, opts)` is exported for L4's agent/deck tool
 * path; it performs the SAME ordered orchestration as the `workspace:open`
 * handler (jail → decideOpen → probe → registry → tab).
 */

import { app, ipcMain, BrowserWindow, dialog } from 'electron'
import { existsSync, statSync } from 'fs'
import { basename, resolve } from 'path'
import { z } from 'zod'
import { isTrustedSender } from '../agentIpc'
import { browserViewHost } from '../browser/browserViewHost'
import { getWebContents, navigateTab } from '../browser/browserTabPool'
import { writeFileAtomicSync } from '../artifact/writeAtomic'
import { exportWorkspacePdf, exportWorkspacePptx } from '../artifact/workspaceExport'
import {
  buildWorkspaceExportFileName,
  deliverWorkspaceExport,
  slideIdFromWorkspaceUrl,
} from '../artifact/workspaceExportDeliver'
import { runExportSaveDialog } from '../artifact/ipc'
import { exportDialogTitle } from '../artifact/exportDialogTitle'
import { appendDiag } from '../agent/agentDiag'
import { resolveSessionCwd } from '../session/store'
import {
  WORKSPACE_CHANNELS,
  WorkspaceErrorCode,
  type ProbeResult,
  type Result,
  type WorkspaceState,
} from './protocol'
import { decideOpen, jailAgainstRoots, slideRouteUrl } from './openRouting'
import { openProjectTab, sameUrl } from './openTab'
import { completeNavigateUrl } from '../browser/completeNavigateUrl'
import { isWorkspacePresenterUrl } from './presenterPopup'
import { WORKSPACE_DOCUMENT_TITLE, buildWorkspaceTitleScript } from './workspaceTitle'
import {
  buildWorkspaceExportStateScript,
  buildWorkspaceLocaleScript,
  workspaceLocaleFor,
  workspaceThemeFor,
  FATIAO_EXPORT_CONSOLE_PREFIX,
  type WorkspaceExportState,
  type WorkspaceLocale,
  type WorkspaceTheme,
} from './locale'
import { defaultProbeDeps, probeToolchain } from './toolchain'
import { bootstrapWorkspaceDeps } from './depsBootstrap'
import { ensureProvisionedNode, provisionSupported } from './nodeProvision'
import { bundledOnboardingDir, upgradeOnboardingDeck } from './onboardingUpgrade'
import { registerWorkspaceQuitCleanup, workspaceRegistry, registryKey } from './registry'
import { defaultDevServerDeps, type WorkspaceDevServer } from './devServer'

// ── Result envelope (mirrors browser/ipc.ts) ─────────────────────────────────
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

/** Payload of a workspace export: where the file landed + non-fatal notices for the renderer toast. */
type WorkspaceExportValue = {
  savedPath: string
  canceled?: boolean
  message?: string
  cardId?: string
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

// ── Module state ─────────────────────────────────────────────────────────────
let getMainWindow: (() => BrowserWindow | null) | null = null

/**
 * `workspace:export` (Lane L6b). Spelled out instead of read from the frozen
 * `protocol.WORKSPACE_CHANNELS`, which this lane may not edit (see report §3): the table has no
 * export key yet. Same string in `preload/index.ts`.
 */
const WORKSPACE_EXPORT_CHANNEL = 'workspace:export'

/**
 * Push channels for an export triggered INSIDE the editor page (the rerouted ⬇
 * menu items). The renderer shows the same loading state + toast as it does for
 * its own toolbar buttons; the export itself lives in main (`performWorkspaceExport`)
 * so there is exactly one implementation for both triggers.
 */
const WORKSPACE_EXPORT_STARTED_CHANNEL = 'workspace:exportStarted'
const WORKSPACE_EXPORT_RESULT_CHANNEL = 'workspace:exportResult'

/** `workspace:setLocale` — the renderer pushes the app UI locale so the embedded
 *  editor follows it. Spelled out for the same frozen-table reason as above;
 *  the string is mirrored in `preload/index.ts` + `env.d.ts`.
 */
const WORKSPACE_SET_LOCALE_CHANNEL = 'workspace:setLocale'

/**
 * The editor appearance the host seeds into every workspace tab. Locale starts
 * at 'en' (the editor's own default), theme at 'dark' (the app's backdrop); the
 * renderer corrects both on boot via `workspace:setLocale`.
 */
let workspaceLocaleTarget: WorkspaceLocale = 'en'
let workspaceThemeTarget: WorkspaceTheme = 'dark'

/** registryKey → the `browserViewHost` tab currently showing that project. */
const tabByKey = new Map<string, string>()
/** registryKey → last URL we navigated the tab to (avoid needless reloads). */
const urlByKey = new Map<string, string>()
/** registryKey → `devServer.onState` unsubscribe. */
const unsubByKey = new Map<string, () => void>()
/** tabIds whose webContents already carry the document.title pin. */
const titlePinnedTabs = new Set<string>()
/**
 * registryKey → export readiness mirrored into the editor page. The injected
 * CSS disables the rerouted export items unless this is exactly `'ready'`, so a
 * project that is still starting (or crashed) never shows a live-looking item
 * that does nothing. Fail-closed: absent entry = `'off'`.
 */
const exportStateByKey = new Map<string, WorkspaceExportState>()

/** Write the readiness attribute into the page bound to `key` (best-effort). */
function pushExportState(key: string, state: WorkspaceExportState): void {
  exportStateByKey.set(key, state)
  const tabId = tabByKey.get(key)
  if (!tabId) return
  const wc = getWebContents(tabId)
  if (!wc) return
  void wc.executeJavaScript(buildWorkspaceExportStateScript(state)).catch(() => undefined)
}

function keyOf(root: string): string {
  // #192: the registry / tab keys are the ABSOLUTE PROJECT ROOT alone — a
  // Library-opened project has no session, and two sessions can share one root.
  return registryKey(root)
}

function sendState(state: WorkspaceState): void {
  const wnd = getMainWindow?.()
  if (wnd && !wnd.isDestroyed()) {
    wnd.webContents.send(WORKSPACE_CHANNELS.state, state)
  }
}

/** Build the renderer-facing state for a root, decorating the dev-server state
 *  with the tab id this module owns (the dev server itself knows no tab). */
function stateFor(root: string, server: WorkspaceDevServer | undefined): WorkspaceState | null {
  const base = server?.getState()
  if (!base) return null
  const tabId = tabByKey.get(keyOf(root))
  return { ...base, ...(tabId ? { tabId } : {}) }
}

/**
 * The live `WebContents` showing `(sessionId, root)`, or null when that project has no tab.
 * Narrow read-only accessor for other main-process features (the slides card thumbnail) that
 * need to snapshot the SAME page the user sees — already routed to the deck route and already
 * carrying the editor-chrome mask — instead of spawning a second render of their own.
 */
export function getWorkspaceWebContents(
  rootOrSessionId: string,
  legacyRoot?: string,
): ReturnType<typeof getWebContents> {
  // LEGACY SIGNATURE COMPAT (#192): callers may still pass `(sessionId, root)`;
  // the session argument no longer participates in the key — when a second
  // argument is present it is the real root and the first is ignored.
  const root = legacyRoot ?? rootOrSessionId
  const tabId = tabByKey.get(keyOf(root))
  if (!tabId) return null
  return getWebContents(tabId)
}

// ── Jail (session cwd OR the library root) ──────────────────────────────────
/** dataRoot source: same as `artifact/ipc.ts`
 *  (`process.env['FATIAO_DATA_ROOT']`, set once in `main/index.ts`). */
function currentDataRoot(): string {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

/**
 * #192: the library root (`dataRoot/library`) — where slides projects live after
 * the migration (`library/slides/<projectId>`). Exported for the tests of the
 * multi-root jail contract; `''` when the data root is not initialized.
 */
export function libraryRootOf(dataRoot: string): string {
  return dataRoot ? resolve(dataRoot, 'library') : ''
}

function sessionCwdOf(sessionId: string): string {
  const dr = currentDataRoot()
  if (!dr) throw new Error('FATIAO_DATA_ROOT is not set')
  return resolveSessionCwd(sessionId, dr)
}

/** Default directory for the workspace save dialog: OS Downloads, then home, then ''. */
function defaultExportDir(): string {
  for (const name of ['downloads', 'home'] as const) {
    try {
      const dir = app.getPath(name)
      if (dir) return dir
    } catch {
      // try the next candidate
    }
  }
  return ''
}

/**
 * Confine a renderer-supplied path to the workspace roots. #192: the candidate
 * list is `[sessionCwd (when a sessionId was supplied), libraryRoot]`; the
 * resolved path must live under the FIRST root that contains it. A path under
 * neither is rejected with the SAME error surface as before (an escape message +
 * `E_WORKSPACE_NOT_A_PROJECT` at the caller), so a jail-breach looks identical
 * to the user. The pure decision lives in `openRouting.jailAgainstRoots`.
 */
function jailPath(cwd: string | null, userPath: string): string {
  const dr = currentDataRoot()
  const decision = jailAgainstRoots(userPath, [cwd, libraryRootOf(dr)], resolve)
  if (decision.kind === 'escape') throw new Error(decision.message)
  return decision.abs
}

function isDirSync(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * C5: workspace tabs only. Vendor presenter is `window.open(…/s/:id/presenter)`.
 * Allow that as a real popup (same persist:fatiao-browser partition as the opener).
 * Everything else stays deny + same-tab navigate for http(s). Bing tabs keep the
 * pool default (deny every popup) — do not touch browserTabPool.ts.
 */
function installWorkspacePresenterHandler(
  tabId: string,
  wc: NonNullable<ReturnType<typeof getWebContents>>,
): void {
  wc.setWindowOpenHandler(({ url }) => {
    if (isWorkspacePresenterUrl(url)) return { action: 'allow' as const }
    const s = completeNavigateUrl(url)
    if (s.ok && /^https?:\/\//i.test(s.url)) void navigateTab(tabId, s.url)
    return { action: 'deny' as const }
  })
}

/**
 * Pin the workspace page's in-document title. The third-party dev server ships
 * its own `<title>` (see `workspaceTitle.ts`); the tab is a WebContentsView we
 * own, so we rewrite `document.title` after every load / SPA route change.
 * Attached once per tab; failures are cosmetic and swallowed. Also installs the
 * C5 presenter popup handler (once, via titlePinnedTabs).
 */
function pinWorkspaceTabTitle(tabId: string, root: string): void {
  const wc = getWebContents(tabId)
  if (!wc || titlePinnedTabs.has(tabId)) return
  titlePinnedTabs.add(tabId)
  installWorkspacePresenterHandler(tabId, wc)
  const key = keyOf(root)
  const apply = (): void => {
    void wc.executeJavaScript(buildWorkspaceTitleScript()).catch(() => undefined)
    // Seed the editor language + theme from the app appearance (and install the
    // chrome mask). Idempotent + reloads at most once, see ./locale.ts.
    void wc
      .executeJavaScript(buildWorkspaceLocaleScript(workspaceLocaleTarget, workspaceThemeTarget))
      .catch(() => undefined)
    // Re-assert export readiness after every load: a reload drops the attribute.
    void wc
      .executeJavaScript(buildWorkspaceExportStateScript(exportStateByKey.get(key) ?? 'off'))
      .catch(() => undefined)
  }
  wc.on('did-finish-load', apply)
  wc.on('did-navigate-in-page', (_e, _url, isMainFrame) => {
    if (isMainFrame) apply()
  })
  // Re-assert when the page sets its own title (the third-party brand).
  wc.on('page-title-updated', (_e, title) => {
    if (title !== WORKSPACE_DOCUMENT_TITLE) apply()
  })
  // The masked PDF/PPTX items signal the host through a console marker; route
  // that to the SAME export path as the renderer's own buttons. Electron >= 30
  // passes a single event object; older builds pass (event, level, message).
  const onConsole = (event: unknown, legacyLevel?: unknown, legacyMessage?: unknown): void => {
    const message = String((event as { message?: unknown })?.message ?? legacyMessage ?? '')
    if (!message.startsWith(FATIAO_EXPORT_CONSOLE_PREFIX)) return
    const format = message.slice(FATIAO_EXPORT_CONSOLE_PREFIX.length).trim()
    if (format !== 'pdf' && format !== 'pptx') return
    void handlePageExportRequest(root, format)
  }
  ;(wc as unknown as { on: (n: string, f: (...a: unknown[]) => void) => void }).on('console-message', onConsole)
  if (!wc.isLoading()) apply()
}

/**
 * Run the host export on behalf of the in-page menu, then report the outcome to
 * the renderer so it shows the exact same success/failure toast as its own
 * buttons. `exportStarted` flips the renderer's loading state first.
 */
async function handlePageExportRequest(
  root: string,
  format: 'pdf' | 'pptx',
): Promise<void> {
  const win = getMainWindow?.()
  const key = keyOf(root)
  const wasReady = exportStateByKey.get(key) === 'ready'
  const ownerSessionId = workspaceRegistry.get(root)?.getState().sessionId ?? ''
  if (win && !win.isDestroyed()) {
    win.webContents.send(WORKSPACE_EXPORT_STARTED_CHANNEL, { sessionId: ownerSessionId, root, format })
  }
  pushExportState(key, 'busy')
  let result: Result<WorkspaceExportValue>
  try {
    result = await performWorkspaceExport(workspaceRegistry.get(root)?.getState().sessionId ?? '', root, format)
  } catch (err) {
    result = failure(err instanceof Error ? err.message : String(err))
  }
  pushExportState(key, wasReady ? 'ready' : 'off')
  if (win && !win.isDestroyed()) {
    win.webContents.send(WORKSPACE_EXPORT_RESULT_CHANNEL, { sessionId: ownerSessionId, root, format, ...result })
  }
}

/**
 * Push the app appearance (locale, optional theme) to every open workspace tab
 * and remember it for tabs opened later. The injected script only reloads a tab
 * whose stored values actually changed, so a no-op toggle costs nothing.
 */
/**
 * Current editor appearance seeded into every workspace tab. Lane D's thumbnail
 * path (`deckThumbRender.captureFromPage`) imports this to seed the hidden
 * screenshot window with the SAME locale/theme the user sees in the tab.
 */
export function getWorkspaceEditorAppearance(): { locale: WorkspaceLocale; theme: WorkspaceTheme } {
  return { locale: workspaceLocaleTarget, theme: workspaceThemeTarget }
}

function applyWorkspaceLocale(
  appLocale: string,
  appTheme?: string,
): { locale: WorkspaceLocale; theme: WorkspaceTheme } {
  workspaceLocaleTarget = workspaceLocaleFor(appLocale)
  if (appTheme !== undefined) workspaceThemeTarget = workspaceThemeFor(appTheme)
  for (const tabId of tabByKey.values()) {
    const wc = getWebContents(tabId)
    if (!wc) continue
    void wc
      .executeJavaScript(buildWorkspaceLocaleScript(workspaceLocaleTarget, workspaceThemeTarget))
      .catch(() => undefined)
  }
  return { locale: workspaceLocaleTarget, theme: workspaceThemeTarget }
}

// ── Orchestration (shared by the IPC handler and L4's openWorkspace) ─────────
export type OpenWorkspaceOpts = {
  /** Focus the tab after opening (default true — opening implies showing). */
  focus?: boolean
  /**
   * Source artifact format, when the caller knows it. Additive optional field
   * (the frozen signature only promises `focus`); it lets `decideOpen` flag a
   * legacy single-file `deck`/`html` artifact as unsupported.
   */
  format?: string
  /**
   * How long to wait for THIS call's dev server to become ready, when the caller
   * has its own budget (the slides-thumbnail source segment passes its source
   * budget here so one number governs the wait instead of the dev server's
   * 60s default). Omit to keep `devServer.ts`'s `DEFAULT_START_TIMEOUT_MS`.
   */
  startTimeoutMs?: number
}

/**
 * The full open pipeline, in the frozen order:
 *  1. jail `path` inside the session cwd (escape → reject),
 *  2. `decideOpen` (update the routing table),
 *  3. probe the toolchain FIRST — a miss returns `E_WORKSPACE_TOOLCHAIN_MISSING`
 *     with NO spawn and NO tab,
 *  4. get-or-create the dev server and `ensure()` it,
 *  5. create-or-navigate ONE tab in the shared `browserViewHost` pool,
 *  6. subscribe to `devServer.onState` so a restart (possibly a new port)
 *     re-points the SAME tab at the new URL.
 */
export async function openWorkspace(
  sessionId: string,
  path: string,
  opts: OpenWorkspaceOpts = {},
): Promise<Result<WorkspaceState>> {
  // #192: `sessionId` is an OPTIONAL HINT. A slides project now lives at
  // `library/slides/<projectId>` and outlives its session, so opening must not
  // require a session row: `sessionCwdOf` may fail (no session / no data root)
  // and the jail then confines against the library root alone. Never create a
  // session folder as a side effect of opening a workspace.
  let sessionCwd: string | null = null
  try {
    sessionCwd = sessionId ? sessionCwdOf(sessionId) : null
  } catch {
    sessionCwd = null
  }

  // (1) jail — the caller for L4 passes an already-jailed path, but the IPC
  //     entry must jail too (renderer-supplied paths are untrusted). Candidates:
  //     the session cwd (when resolvable) + the library root.
  let jailAbs: string
  try {
    jailAbs = jailPath(sessionCwd, path)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return failure(message, WorkspaceErrorCode.NOT_A_PROJECT)
  }

  // (2) routing decision.
  const decision = decideOpen(jailAbs, opts.format, (p) => existsSync(p), { isDir: isDirSync })
  if (decision.kind === 'unsupported') {
    return failure(decision.message, decision.fatiaoCode)
  }
  if (decision.kind === 'reject' || decision.kind === 'jail') {
    return failure(decision.message, WorkspaceErrorCode.NOT_A_PROJECT)
  }
  if (decision.kind === 'file') {
    // openWorkspace is only meaningfully called once a project is confirmed
    // (L4 pre-checks with `decideOpen`). A plain FILE has no workspace to open:
    // report NOT_A_PROJECT rather than silently inventing a tab. L4 keeps its
    // own `shell.openPath` path for genuine files.
    return failure(`Not a Fatiao slides project: ${decision.abs}`, WorkspaceErrorCode.NOT_A_PROJECT)
  }

  const root = decision.root
  const key = keyOf(root)

  // (2b) upgrade a pre-rebrand project whose bundled getting-started deck is
  //      still the vendor's. Best-effort and strictly gated (see
  //      `onboardingUpgrade.ts`): a miss, a user rewrite, or a missing bundle
  //      is a no-op, and nothing here may block opening the project.
  try {
    upgradeOnboardingDeck(root, bundledOnboardingDir(currentDataRoot()))
  } catch (err) {
    console.warn(
      '[workspace] onboarding upgrade failed:',
      err instanceof Error ? err.message : err,
    )
  }

  // (3) probe FIRST — never spawn on a missing toolchain. On a provisionable
  //     platform with node-missing/node-too-old/npm-missing, try the host-managed
  //     install once (nodeProvision.ts) and re-probe before failing. The last reason
  //     heals installs where node runs but npm went dangling (a symlink rewritten to
  //     a dead absolute path by the old stage copy). The panel copy stays brand-free.
  let probe = probeToolchain(defaultProbeDeps())
  if (
    !probe.ok &&
    (probe.reason === 'node-missing' || probe.reason === 'node-too-old' || probe.reason === 'npm-missing') &&
    provisionSupported(process.platform)
  ) {
    sendState({ sessionId, root, status: 'starting', restarts: 0, ...(tabByKey.get(key) ? { tabId: tabByKey.get(key) as string } : {}) })
    try {
      const provisioned = await ensureProvisionedNode()
      if (provisioned.ok) probe = probeToolchain(defaultProbeDeps())
      else console.warn('[workspace] node provision failed:', provisioned.message)
    } catch (err) {
      console.warn('[workspace] node provision threw:', err instanceof Error ? err.message : err)
    }
  }
  if (!probe.ok) {
    const message = 'Node.js is required for the slides workspace; ask fatiao to install it'
    const unavailable: WorkspaceState = {
      sessionId,
      root,
      status: 'unavailable',
      lastError: { message, fatiaoCode: WorkspaceErrorCode.TOOLCHAIN_MISSING },
      ...(tabByKey.get(key) ? { tabId: tabByKey.get(key) as string } : {}),
      restarts: 0,
    }
    sendState(unavailable)
    return failure(message, WorkspaceErrorCode.TOOLCHAIN_MISSING)
  }

  // (3b) make the project RUNNABLE. The probe only HINTS at `npm install`; nothing
  //      ever ran it, so a freshly imported deck died with `'open-slide' is not
  //      recognized` and — after a hand install — with `Built-in skills are out of
  //      date`. `depsBootstrap` skips a built project (bin present), installs
  //      otherwise, then syncs the bundled skills. Its failure message ENDS with the
  //      captured npm tail, so the panel shows the real reason.
  const pushed = tabByKey.get(key)
  const boot = await bootstrapWorkspaceDeps(
    root,
    { npmPath: probe.npm.path, nodePath: probe.node.path },
    {
      onStarting: () =>
        sendState({
          sessionId,
          root,
          status: 'starting',
          restarts: 0,
          ...(pushed ? { tabId: pushed } : {}),
        }),
      warn: (message) => console.warn('[workspace]', message),
    },
  )
  if (!boot.ok) {
    const depsFailed: WorkspaceState = {
      sessionId,
      root,
      status: 'crashed',
      lastError: { message: boot.message, fatiaoCode: WorkspaceErrorCode.SPAWN_FAILED },
      ...(pushed ? { tabId: pushed } : {}),
      restarts: 0,
    }
    sendState(depsFailed)
    return failure(boot.message, WorkspaceErrorCode.SPAWN_FAILED)
  }

  // (4) get-or-create + ensure the dev server. Pass deps explicitly so
  // `openWorkspace` also works when called by L4 before `registerWorkspaceIpc`
  // (the registry returns an existing server early, so this is cheap).
  const server = workspaceRegistry.getOrCreate(
    root,
    defaultDevServerDeps(opts.startTimeoutMs ? { startTimeoutMs: opts.startTimeoutMs } : {}),
    sessionId,
  )
  sendState({ sessionId, root, status: 'starting', restarts: 0, ...(tabByKey.get(key) ? { tabId: tabByKey.get(key) as string } : {}) })

  const ensured = await server.ensure(root)
  if (!ensured.ok) {
    const failed: WorkspaceState = {
      ...server.getState(),
      ...(tabByKey.get(key) ? { tabId: tabByKey.get(key) as string } : {}),
    }
    sendState(failed)
    return failure(ensured.message, ensured.fatiaoCode)
  }

  const reportedUrl = ensured.value.url
  if (!reportedUrl) {
    const failed: WorkspaceState = {
      ...server.getState(),
      status: 'crashed',
      lastError: { message: 'dev server reported no URL', fatiaoCode: WorkspaceErrorCode.SPAWN_FAILED },
      ...(tabByKey.get(key) ? { tabId: tabByKey.get(key) as string } : {}),
    }
    sendState(failed)
    return failure('dev server reported no URL', WorkspaceErrorCode.SPAWN_FAILED)
  }
  // The gallery at `/` only shows first-page previews; a slide artifact has to open its deck route
  // so the export captures the real deck (see `slideRouteUrl`).
  const url = slideRouteUrl(reportedUrl, jailAbs)
  pushExportState(key, 'ready')

  // (5) ONE tab per project: navigate the existing tab, else create exactly one.
  // `openProjectTab` owns the no-recreate contract — a failed navigation is
  // reported, never turned into "delete + recreate the same URL" (that loop spun
  // the main process at ~50% CPU and blocked the editor).
  const existingTabId = tabByKey.get(key)
  const plan = await openProjectTab(
    {
      isLive: (id) => browserViewHost.getState(id).tabId === id,
      navigate: (id, u) => browserViewHost.navigateTab(id, u),
      create: (u) => browserViewHost.createTab(u),
    },
    existingTabId,
    url,
  )
  if (!plan.ok) {
    // A dead tab id must not stay bound forever, or the user can never reopen.
    if (existingTabId && browserViewHost.getState(existingTabId).tabId !== existingTabId) {
      tabByKey.delete(key)
    }
    return failure(plan.message, WorkspaceErrorCode.SPAWN_FAILED)
  }
  const tabId = plan.tabId
  if (tabId !== existingTabId) tabByKey.set(key, tabId)
  pinWorkspaceTabTitle(tabId, root)
  // Record what the tab ACTUALLY landed on (Electron/the dev server may append a
  // trailing slash) so the `ready` push below is not seen as a change.
  urlByKey.set(key, getWebContents(tabId)?.getURL() || url)

  // (6) dev-server state → re-point the SAME tab on restart/new port.
  if (!unsubByKey.has(key)) {
    const unsub = server.onState((state) => {
      const boundTab = tabByKey.get(key)
      // Re-derive the route on every ready push so a restart with a new port keeps the deck open
      // instead of dropping back to the gallery.
      const nextUrl = state.status === 'ready' && state.url ? slideRouteUrl(state.url, jailAbs) : undefined
      if (boundTab && nextUrl) {
        if (sameUrl(urlByKey.get(key), nextUrl)) {
          // Same server URL ready again — a slide-rescan restart (bug F5) or a crash recovery.
          // The page still holds the OLD startup-built slide index, so reload it in place to
          // re-fetch the regenerated `virtual:open-slide/slides` and actually render a slide that
          // was imported while the server was running.
          browserViewHost.reloadTab(boundTab)
        } else {
          // Restart with a new port: navigate, never recreate the tab.
          void browserViewHost.navigateTab(boundTab, nextUrl)
          urlByKey.set(key, nextUrl)
        }
      }
      // Readiness gates the in-page export items; keep it in sync with the dev server.
      pushExportState(key, state.status === 'ready' ? 'ready' : 'off')
      sendState({ ...state, ...(boundTab ? { tabId: boundTab } : {}) })
    })
    unsubByKey.set(key, unsub)
  }

  if (opts.focus !== false) {
    browserViewHost.focusTab(tabId)
  }

  const state: WorkspaceState = { ...ensured.value, tabId }
  sendState(state)
  return success(state)
}

/** Stop the dev server + drop the tab for one project. #192: no session required. */
async function closeWorkspace(sessionId: string, path: string): Promise<Result<undefined>> {
  let sessionCwd: string | null = null
  try {
    sessionCwd = sessionId ? sessionCwdOf(sessionId) : null
  } catch {
    sessionCwd = null
  }
  let jailAbs: string
  try {
    jailAbs = jailPath(sessionCwd, path)
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err), WorkspaceErrorCode.NOT_A_PROJECT)
  }
  const decision = decideOpen(jailAbs, undefined, (p) => existsSync(p), { isDir: isDirSync })
  // Closing is best-effort on a path that may no longer resolve to a project:
  // fall back to the jailed path's own project walk result.
  const root = decision.kind === 'workspace' ? decision.root : jailAbs
  const key = keyOf(root)

  const tabId = tabByKey.get(key)
  if (tabId) {
    browserViewHost.destroyTab(tabId)
    titlePinnedTabs.delete(tabId)
    tabByKey.delete(key)
  }
  urlByKey.delete(key)
  const unsub = unsubByKey.get(key)
  if (unsub) {
    unsub()
    unsubByKey.delete(key)
  }
  exportStateByKey.delete(key)
  await workspaceRegistry.stop(root)
  const stopped: WorkspaceState = {
    sessionId,
    root,
    status: 'stopped',
    restarts: 0,
  }
  sendState(stopped)
  return success(undefined)
}

// ── IPC registration ─────────────────────────────────────────────────────────
export function registerWorkspaceIpc(getWin: () => BrowserWindow | null): void {
  getMainWindow = getWin

  // The registry's singleton has no deps factory by default (L2 ships it unset
  // on purpose); wire the real dev-server deps here, the single wiring point.
  workspaceRegistry.setDepsFactory(() => defaultDevServerDeps())

  // Quit cleanup lives in L2's registry; this is its single wiring point.
  registerWorkspaceQuitCleanup(app)

  // #192: sessionId is an OPTIONAL HINT on every channel — a Library-opened
  // project has no session row. Zod accepts a missing (undefined) sessionId but
  // still rejects a non-string.
  const ProbeParams = z.object({ sessionId: z.string().min(1).optional() })
  const OpenParams = z.object({
    sessionId: z.string().min(1).optional(),
    path: z.string().min(1),
    focus: z.boolean().optional(),
  })
  const CloseParams = z.object({
    sessionId: z.string().min(1).optional(),
    path: z.string().min(1),
  })
  const SetLocaleParams = z.object({
    locale: z.string().min(1).max(35),
    theme: z.enum(['light', 'dark']).optional(),
  })

  function trusted(e: Electron.IpcMainInvokeEvent): boolean {
    return isTrustedSender(e.senderFrame ?? e.sender, getMainWindow?.()?.webContents)
  }

  ipcMain.handle(WORKSPACE_CHANNELS.probe, async (e, params: unknown): Promise<Result<ProbeResult>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = ProbeParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(probeToolchain(defaultProbeDeps()))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle(WORKSPACE_CHANNELS.open, async (e, params: unknown): Promise<Result<WorkspaceState>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = OpenParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return await openWorkspace(parsed.data.sessionId ?? '', parsed.data.path, { focus: parsed.data.focus })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle(WORKSPACE_CHANNELS.close, async (e, params: unknown): Promise<Result<undefined>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = CloseParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return await closeWorkspace(parsed.data.sessionId ?? '', parsed.data.path)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle(
    WORKSPACE_SET_LOCALE_CHANNEL,
    async (e, params: unknown): Promise<Result<{ locale: WorkspaceLocale; theme: WorkspaceTheme }>> => {
      if (!trusted(e)) return failure('Untrusted sender')
      try {
        const parsed = SetLocaleParams.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))
        return success(applyWorkspaceLocale(parsed.data.locale, parsed.data.theme))
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(WORKSPACE_CHANNELS.getState, async (e, params: unknown): Promise<Result<WorkspaceState | null>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = ProbeParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      // #192: the registry is keyed by ROOT; the sessionId (when given) only
      // narrows to the entries that session opened. No session → the first ready
      // entry overall (a Library panel hydration with no session context).
      const all = workspaceRegistry.getAll()
      const wanted = parsed.data.sessionId
      const roots = wanted ? all.filter((s) => s.sessionId === wanted) : all
      if (roots.length === 0) return success(null)
      // Prefer the ready/running entry for this session.
      const chosen = roots.find((s) => s.status === 'ready') ?? roots[0]
      const server = workspaceRegistry.get(chosen.root)
      return success(stateFor(chosen.root, server))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── workspace:export (Lane L6b) — the LIVE workspace page → pptx/pdf on disk ──
  // Path policy mirrors the open/close handlers: jail the renderer-supplied root
  // against [sessionCwd?, libraryRoot], then take the tab THIS module bound to
  // that root (the key is the root alone since #192). No new artifact channel, no
  // `shell.openPath` (L4's job) — we only write the file and report its abs path.
  const ExportParams = z.object({
    sessionId: z.string().min(1).optional(),
    root: z.string().min(1),
    format: z.enum(['pptx', 'pdf']),
  })

  ipcMain.handle(WORKSPACE_EXPORT_CHANNEL, async (e, params: unknown): Promise<Result<WorkspaceExportValue>> => {
    if (!trusted(e)) return failure('Untrusted sender')
    try {
      const parsed = ExportParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return await performWorkspaceExport(parsed.data.sessionId ?? '', parsed.data.root, parsed.data.format)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}

/**
 * The single export implementation, shared by the `workspace:export` IPC (renderer
 * toolbar) and the in-page menu bridge. Path policy mirrors the open/close
 * handlers: jail the caller-supplied root against [sessionCwd?, libraryRoot],
 * then take the tab THIS module bound to that root (the key is the root alone
 * since #192). No new artifact channel, no `shell.openPath` — we only write the
 * file and report its abs path. When no session is attached (Library-opened
 * project) the session-dir copy falls back to the library root's own directory,
 * which is still inside the app-owned disk root.
 */
async function performWorkspaceExport(
  sessionId: string,
  root: string,
  format: 'pptx' | 'pdf',
): Promise<Result<WorkspaceExportValue>> {
  let cwd: string
  let jailRoot: string
  try {
    let sessionCwd: string | null = null
    try {
      sessionCwd = sessionId ? sessionCwdOf(sessionId) : null
    } catch {
      sessionCwd = null
    }
    jailRoot = jailPath(sessionCwd, root)
    // The "session-dir copy" target: the session cwd when there is one, else the
    // project root's own directory (a Library project is already under the
    // app-owned data root, so writing next to it stays jailed).
    cwd = sessionCwd ?? jailRoot
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err))
  }

  const tabId = tabByKey.get(keyOf(jailRoot))
  if (!tabId) return failure('This project has no open workspace tab to export.')
  const wc = getWebContents(tabId)
  if (!wc) return failure('The workspace tab is gone — reopen the project and try again.')

  const buffer = format === 'pptx' ? await exportWorkspacePptx(wc) : await exportWorkspacePdf(wc)
  if (!buffer || buffer.length === 0) return failure(`The ${format.toUpperCase()} export produced an empty file.`)

  // Generation is DONE — only now ask where to put it, so a slow render never sits behind a modal.
  // The session-dir copy + its artifact card happen in EVERY outcome (see `deliverWorkspaceExport`);
  // the user-chosen path is an additional copy. The dialog itself is the shared, lifecycle-bound
  // `runExportSaveDialog` (artifact/ipc.ts) — not a second implementation.
  const projectName = basename(jailRoot)
  const sessionAbs = resolve(cwd, `${projectName}.${format}`)
  const defaultName = buildWorkspaceExportFileName(projectName, slideIdFromWorkspaceUrl(wc.getURL()), format)
  const win = getMainWindow?.()
  const dataRoot = currentDataRoot()

  const delivered = await deliverWorkspaceExport(
    { title: exportDialogTitle('export'), buffer, sessionAbs, defaultDir: defaultExportDir(), defaultName, format },
    {
      showSaveDialog: (options) => {
        if (!win || win.isDestroyed()) {
          return Promise.resolve({
            kind: 'error' as const,
            message: 'No main window available for the save dialog',
            reason: 'window-closed',
          })
        }
        return runExportSaveDialog(win, options, {
          showSaveDialog: (w, o) => dialog.showSaveDialog(w as BrowserWindow, o),
          appendDiag,
          dataRoot,
        })
      },
      writeFile: writeFileAtomicSync,
      postCard: async (abs) => {
        if (!sessionId) return undefined
        const { importSessionCwdFileAsFileCard } = await import('../artifact/tools')
        const meta = await importSessionCwdFileAsFileCard({ absPath: abs, sessionCwd: cwd, sessionId })
        return meta?.id
      },
      log: (message) => console.warn('[workspace-export]', message),
    },
  )

  const message = delivered.dialogError
    ? `已保存到会话目录，但选择保存位置失败：${delivered.dialogError}`
    : delivered.writeError
      ? `已保存到会话目录，但写入所选位置失败：${delivered.writeError}`
      : delivered.canceled
        ? `已保存到会话目录：${delivered.savedPath}`
        : undefined

  return success({
    savedPath: delivered.savedPath,
    ...(delivered.canceled ? { canceled: true } : {}),
    ...(message ? { message } : {}),
    ...(delivered.cardId ? { cardId: delivered.cardId } : {}),
  })
}
