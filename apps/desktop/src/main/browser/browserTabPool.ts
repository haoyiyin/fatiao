import { randomUUID, createHash } from 'crypto'
import { pathToFileURL } from 'url'
import { isAbsolute, join } from 'path'
import { existsSync } from 'fs'
import { WebContentsView, session, type WebContents, type BrowserWindow } from 'electron'
// Namespace import ON PURPOSE (#273): the probe host needs `BrowserWindow` at RUNTIME,
// but a static named import would break every plain-node selfcheck whose electron stub
// exports only `WebContentsView`/`session` (ESM link error). The namespace form links
// against any stub and yields `undefined` when the constructor is absent.
import * as electronRuntime from 'electron'
import { completeNavigateUrl } from './completeNavigateUrl'
import { setLastUrl, upsert, clearHistory } from './browserHistory'
import { canCreateTab, classifyNavigationOutcome, pickNextActiveTabId } from './browserTabPoolHelpers'
import {
  sanitizeBrowserUserAgent,
  ensureStartPageFile,
  isStartPageUrl,
  extractEngineFromStartPageUrl,
  normalizeSearchEngine,
  type SearchEngineId,
  buildSearchUrl,
} from './startPage'

export const DEFAULT_HOME_URL = 'https://www.bing.com/?mkt=en-US'
export { canCreateTab, classifyNavigationOutcome, pickNextActiveTabId, GLOBAL_TAB_CAP } from './browserTabPoolHelpers'
export { isStartPageUrl, extractEngineFromStartPageUrl } from './startPage'

// ── Preferred search engine state ──
let preferredSearchEngine: SearchEngineId = 'bing'

export function getPreferredSearchEngine(): SearchEngineId {
  return preferredSearchEngine
}

export function setPreferredSearchEngine(engine: SearchEngineId): void {
  preferredSearchEngine = engine
}

export function getHomeUrl(): string {
  try {
    return ensureStartPageFile()
  } catch {
    return DEFAULT_HOME_URL
  }
}

export interface BrowserBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserState {
  tabId: string
  attached: boolean
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
}

type TabEntry = {
  tabId: string
  view: WebContentsView
  attached: boolean
  currentUrl: string
  title: string
  loading: boolean
  approvedUrls: Set<string> // cap 16 FIFO
  lastBounds: BrowserBounds | null // last non-zero bounds, for post-reload re-assert
  probe: boolean // attached only as a 1x1 CDP paint surface (#269), never as the visible tab
  probeHost: ProbeHostWindow | null // #273: the OFF-SCREEN window hosting a probe (never the app window)
  botId: string
  partition: string
}

/**
 * The slice of `BrowserWindow` the off-screen probe host needs (#273). A selfcheck
 * injects a fake so every add/remove mutation is observable.
 */
export interface ProbeHostWindow {
  contentView: {
    addChildView: (view: WebContentsView) => void
    removeChildView: (view: WebContentsView) => void
  }
  isDestroyed: () => boolean
  destroy: () => void
  /** win32 only: the probe is shown (inactive) so it keeps painting. */
  setIgnoreMouseEvents?: (ignore: boolean) => void
  showInactive?: () => void
  /** #139: grow the off-screen host when a mirrored panel needs more room. */
  setBounds?: (rect: BrowserBounds) => void
}

/** Anything that can hold native child views: the app window or the hidden probe host. */
type ViewHost = { contentView: { removeChildView: (view: WebContentsView) => void } }

// ── Pool state ──

const tabs = new Map<string, TabEntry>()
let activeTabId: string | null = null
let visibleTabId: string | null = null
// HTML fullscreen state: at most one tab is fullscreen at a time.
let fullscreenTabId: string | null = null
let preFullscreenBounds: BrowserBounds | null = null
// Windows whose async fullscreen transition we already follow (wired once each;
// the callbacks no-op unless fullscreenTabId still points at a live tab).
const fullscreenFollowWired = new WeakSet<object>()
let win: BrowserWindow | null = null
let getWindowFn: (() => BrowserWindow | null) | null = null
let broadcastFn: ((state: BrowserState) => void) | null = null
// Per-partition wiring: track which partitions have had session handlers wired
const wiredPartitions = new Set<string>()

// ── #273: the OFF-SCREEN probe host ──────────────────────────────────────────
//
// #269 kept CDP alive by attaching a 1x1 `WebContentsView` to the VISIBLE Fatiao
// window. On macOS every `contentView.addChildView`/`removeChildView` on a shown
// window rebuilds an NSView in that window's layer tree, so AppKit/compositor
// repaints the WHOLE window for a couple of frames (a page-level
// `Emulation.setDeviceMetricsOverride` makes it worse) — the full-window flicker
// seen when a Desktop View / CDP probe connects (issue #273).
//
// A probe never needed the visible window: it needs a paintable surface with a
// non-zero viewport. So probes are hosted by a HIDDEN, off-screen `BrowserWindow`
// (`show:false` + `paintWhenInitiallyHidden:true`) and the visible window is never
// mutated by the probe path again. Removing/adding that hidden window's children
// cannot flash the app window: it is a different native window.

export const PROBE_HOST_RECT = { x: -32000, y: -32000, width: 1280, height: 800 } as const
/** #139: default viewport of an off-screen probe tab (never 1x1/2x2). */
export const DEFAULT_PROBE_RECT = { x: 0, y: 0, width: 1280, height: 800 } as const

const probeHostSizes = new WeakMap<ProbeHostWindow, { width: number; height: number }>()

let probeHostFactory: (() => ProbeHostWindow | null) | null = null
let probeHost: ProbeHostWindow | null = null

/**
 * Install (or clear) the probe-host factory. The default is the real hidden
 * `BrowserWindow`; selfchecks inject a fake with recorded mutations.
 */
export function setProbeHostFactory(fn: (() => ProbeHostWindow | null) | null): void {
  if (probeHostFactory === fn) return
  destroyProbeHost()
  probeHostFactory = fn
}

/**
 * The real off-screen window. Never focused, never over the app window.
 *
 * win32: a window that is NEVER shown stops servicing `Page.captureScreenshot` after
 * the first frame (real-machine A/B on win-x64: frame #1 fine, any later frame on a
 * static page hangs until the CDP timeout). So on Windows the probe is additionally
 * `opacity: 0` and shown ONCE inactive (mouse-transparent) — a different native
 * window all the same, so #273 still holds.
 */
export function createDefaultProbeHost(): ProbeHostWindow | null {
  const ctor = (electronRuntime as { BrowserWindow?: new (opts: Record<string, unknown>) => BrowserWindow })
    .BrowserWindow
  if (typeof ctor !== 'function') return null
  const win32 = process.platform === 'win32'
  try {
    const host = new ctor({
      show: false,
      // A hidden window still paints (and still lays out) with this on — which is
      // exactly what `Page.captureScreenshot` needs from the probe.
      paintWhenInitiallyHidden: true,
      ...(win32 ? { opacity: 0 } : {}),
      x: PROBE_HOST_RECT.x,
      y: PROBE_HOST_RECT.y,
      width: PROBE_HOST_RECT.width,
      height: PROBE_HOST_RECT.height,
      frame: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true },
    }) as unknown as ProbeHostWindow
    if (win32) {
      try {
        host.setIgnoreMouseEvents?.(true)
        host.showInactive?.()
      } catch {
        // stay hidden: one usable frame beats no probe host at all
      }
    }
    return host
  } catch {
    return null
  }
}

function ensureProbeHost(): ProbeHostWindow | null {
  if (probeHost && !probeHost.isDestroyed()) return probeHost
  probeHost = null
  probeHost = probeHostFactory ? probeHostFactory() : createDefaultProbeHost()
  if (probeHost) probeHostSizes.set(probeHost, { width: PROBE_HOST_RECT.width, height: PROBE_HOST_RECT.height })
  return probeHost
}

function destroyProbeHost(): void {
  const host = probeHost
  probeHost = null
  if (!host) return
  try {
    host.destroy()
  } catch {
    // already gone
  }
}

/**
 * Remove a tab's native view from whichever window hosts it and clear the probe
 * bookkeeping. The app window is only used when the tab is NOT a probe (#273).
 */
function detachView(entry: TabEntry, visible: BrowserWindow | null): void {
  const host: ViewHost | null = entry.probe ? entry.probeHost ?? probeHost : visible
  entry.probeHost = null
  if (!host) return
  try {
    host.contentView.removeChildView(entry.view)
  } catch {
    // ignore — window may already be tearing down
  }
}

const EMPTY_STATE: BrowserState = {
  tabId: '',
  attached: false,
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
}

// ── Session-level handlers (wired ONCE, not per tab) ──

const BROWSER_SESSION_PARTITION = 'persist:fatiao-browser' // persisted session: renaming orphans user cookies — DO NOT change value

/**
 * Which permission requests this partition grants. Everything stays denied except `fullscreen`:
 * an embedded `WebContentsView` (browser tab / workspace deck) gets no default fullscreen
 * handling, so a denied `requestFullscreen()` leaves the page's promise hanging forever
 * (PENDING, never resolves/rejects). Granting the permission here only lets the request reach
 * the `enter-html-full-screen` wiring below, which owns the actual expand/restore.
 * Pure so a plain-node selfcheck can pin the allow-list.
 */
export function browserPermissionAllows(permission: string): boolean {
  return permission === 'fullscreen'
}


// ── Bot ID utilities ──

/** Preserve exact trimmed botId (falling back to 'default') so distinct IDs never collide. */
function normalizeBotId(botId?: string | null): string {
  const trimmed = typeof botId === 'string' ? botId.trim() : ''
  return trimmed.length > 0 ? trimmed : 'default'
}

/**
 * Generate a deterministic, collision-free partition name for a bot.
 * 'default' -> 'persist:fatiao-browser'
 * Custom botId -> 'persist:fatiao-browser-{slug}-{sha256(id).slice(0,8)}'
 * Uses SHA256 hash to prevent collisions between similar botIds (e.g., bot-a:1 vs bot-a/1)
 */
export function browserPartitionForBot(botId?: string | null): string {
  // Normalize: trim whitespace, fallback to 'default'
  const id = typeof botId === 'string' && botId.trim() ? botId.trim() : 'default'
  if (id === 'default') {
    return BROWSER_SESSION_PARTITION
  }
  // Create slug from sanitized ID (max 32 chars)
  const slug = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)
  // Add SHA256 hash prefix to prevent collisions
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 8)
  return `persist:fatiao-browser-${slug}-${hash}`
}

function wireSessionHandlers(partition: string): void {
  if (wiredPartitions.has(partition)) return
  wiredPartitions.add(partition)
  const s = session.fromPartition(partition)
  s.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(browserPermissionAllows(permission))
  })
  s.on('will-download', (e) => {
    e.preventDefault()
  })
  // Apply clean Chrome User-Agent via getUserAgent/setUserAgent if available
  if (typeof s.getUserAgent === 'function' && typeof s.setUserAgent === 'function') {
    try {
      const currentUa = s.getUserAgent()
      s.setUserAgent(sanitizeBrowserUserAgent(currentUa))
    } catch {
      // Ignore errors in plain-node selfcheck stubs
    }
  }
}

// ── History ──

function recordVisit(entry: TabEntry, url: string): void {
  if (!/^https?:\/\//i.test(url)) return
  upsert({ url, title: entry.title, ts: Date.now(), botId: entry.botId })
  setLastUrl(url, entry.botId)
}

// ── State / broadcast ──

export function getState(tabId?: string | null): BrowserState {
  const id = tabId ?? activeTabId
  const entry = id ? tabs.get(id) : undefined
  if (!entry) return EMPTY_STATE
  const wc = entry.view.webContents
  return {
    tabId: entry.tabId,
    attached: entry.attached,
    url: entry.currentUrl,
    title: entry.title,
    loading: entry.loading,
    canGoBack: wc ? wc.navigationHistory.canGoBack() : false,
    canGoForward: wc ? wc.navigationHistory.canGoForward() : false,
  }
}

function broadcast(tabId?: string | null): void {
  if (!broadcastFn) return
  broadcastFn(getState(tabId))
}

export function setBroadcast(fn: ((state: BrowserState) => void) | null): void {
  broadcastFn = fn
}

export function setGetWindow(fn: (() => BrowserWindow | null) | null): void {
  getWindowFn = fn
}

// ── Per-wc event wiring ──

function wireEvents(entry: TabEntry): void {
  const wc = entry.view.webContents

  // No popup windows. target=_blank / window.open → same tab (Bing search results).
  // Renderer nav policy (user decision): the embedded browser is a USER-driven
  // surface — full open access (http/https/private-IP/localhost/file://), no SSRF
  // guard here. The SSRF/DNS-rebind guard stays on AGENT tool paths only
  // (webTools/browserFetch/urlGuard) where an AI must not be lured into probing
  // the local network. sanitizeNavigateUrl keeps scheme/URL completion only.
  wc.setWindowOpenHandler(({ url }) => {
    const s = sanitizeNavigateUrl(url)
    if (s.ok) void navigateTab(entry.tabId, s.url)
    return { action: 'deny' as const }
  })
  wc.on('will-navigate', (e, url) => {
    if (
      url === 'about:blank' ||
      entry.approvedUrls.has(url) ||
      /^https?:\/\//i.test(url) ||
      isStartPageUrl(url)
    ) return
    e.preventDefault()
  })

  wc.on('did-navigate', (_e, url) => {
    entry.currentUrl = url
    recordVisit(entry, url)
    // Update preferred engine if navigating within start page
    const engine = extractEngineFromStartPageUrl(url)
    if (engine) setPreferredSearchEngine(engine)
    broadcast(entry.tabId)
  })
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    if (!isMainFrame) return
    entry.currentUrl = url
    recordVisit(entry, url)
    // Update preferred engine if navigating within start page
    const engine = extractEngineFromStartPageUrl(url)
    if (engine) setPreferredSearchEngine(engine)
    broadcast(entry.tabId)
  })
  wc.on('page-title-updated', (_e, t) => {
    entry.title = t
    if (/^https?:\/\//i.test(entry.currentUrl)) {
      upsert({ url: entry.currentUrl, title: t, ts: Date.now(), botId: entry.botId })
    }
    broadcast(entry.tabId)
  })
  wc.on('did-start-loading', () => {
    entry.loading = true
    broadcast(entry.tabId)
  })
  wc.on('did-stop-loading', () => {
    entry.loading = false
    broadcast(entry.tabId)
  })
  wc.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (!isMainFrame) return
    entry.loading = false
    // ERR_ABORTED (-3) fires on every prevented navigation — don't show the denied URL
    if (url && code !== -3) entry.currentUrl = url
    broadcast(entry.tabId)
  })

  // HTML fullscreen: WebContentsView gets no default handling (unlike
  // BrowserWindow), so an unhandled requestFullscreen() hangs forever
  // (PENDING, never resolves/rejects). Expand this view + the window instead.
  // Fullscreen is a webContents event, NOT a permission request — do NOT "fix"
  // this by loosening setPermissionRequestHandler above.
  wc.on('enter-html-full-screen', () => enterFullscreen(entry.tabId))
  wc.on('leave-html-full-screen', () => exitFullscreen(entry.tabId))
}

// ── Navigation sanitizer ──

// Renderer nav policy (user decision): the embedded browser is a USER-driven
// surface — full open access (http/https/private-IP/localhost/file://). This is
// URL COMPLETION only (scheme whitelist + path→file://), NOT an SSRF guard. The
// SSRF/DNS-rebind guard stays on AGENT tool paths only (webTools/browserFetch).
function sanitizeNavigateUrl(raw: string): { ok: true; url: string } | { ok: false; message: string } {
  const c = completeNavigateUrl(raw)
  if (!c.ok) return c
  if (/^https?:\/\//i.test(c.url) || /^file:\/\//i.test(c.url)) {
    return { ok: true, url: c.url }
  }
  // Absolute Windows drive path (C:\... or C:/...) or rooted path → file:// URL.
  if (/^[a-zA-Z]:[\\/]/.test(c.url) || isAbsolute(c.url)) {
    return { ok: true, url: pathToFileURL(c.url).href }
  }
  return { ok: false, message: 'Only http://, https://, file:// or absolute paths are allowed' }
}

// ── Address bar resolution (for IPC) ──
export function resolveNavigateInput(raw: string): { ok: true; url: string } | { ok: false; message: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, message: 'Empty URL' }
  
  // Check if already a valid scheme
  if (/^https?:\/\//i.test(trimmed) || /^file:\/\//i.test(trimmed)) {
    return { ok: true, url: trimmed }
  }
  
  // Try completeNavigateUrl first
  const c = completeNavigateUrl(trimmed)
  if (c.ok) {
    if (/^https?:\/\//i.test(c.url) || /^file:\/\//i.test(c.url)) {
      return { ok: true, url: c.url }
    }
    // Absolute path → file://
    if (/^[a-zA-Z]:[\\/]/.test(c.url) || isAbsolute(c.url)) {
      return { ok: true, url: pathToFileURL(c.url).href }
    }
  }
  
  // Plain keyword → search with preferred engine
  return { ok: true, url: buildSearchUrl(trimmed, preferredSearchEngine) }
}

// ── Tab lifecycle ──

// 两级 cap 语义：per-session 8（renderer OutputPanel UI 入口）/ global 32 安全阀（此处，防直接 IPC 绕过）
export function createTab(url?: string, options?: { botId?: string }): { ok: true; tabId: string; state: BrowserState } | { ok: false; message: string; fatiaoCode?: string } {
  if (!canCreateTab(tabs.size)) {
    return { ok: false, message: 'Too many browser tabs', fatiaoCode: 'E_BROWSER_TAB_CAP' }
  }
  
  const botId = normalizeBotId(options?.botId)
  const partition = browserPartitionForBot(botId)
  wireSessionHandlers(partition)

  const tabId = randomUUID()
  const view = new WebContentsView({
    webPreferences: {
      partition: partition,
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  const entry: TabEntry = {
    tabId,
    view,
    attached: false,
    currentUrl: '',
    title: '',
    loading: false,
    approvedUrls: new Set<string>(),
    lastBounds: null,
    probe: false,
    probeHost: null,
    botId: botId,
    partition: partition,
  }

  wireEvents(entry)
  tabs.set(tabId, entry)
  activeTabId = tabId
  // Do NOT addChildView here — the renderer attaches via setBounds.

  const homeUrl = url ? sanitizeNavigateUrl(url) : { ok: true as const, url: getHomeUrl() }
  if (!homeUrl.ok) {
    destroyTab(tabId)
    return { ok: false, message: homeUrl.message }
  }
  // Navigation itself is async (see `navigateTab`); `createTab` stays synchronous,
  // so fire it and settle the tab state through the normal event wiring.
  void navigateTab(tabId, homeUrl.url)

  return { ok: true, tabId, state: getState(tabId) }
}

export function destroyTab(tabId: string): { ok: true } {
  const entry = tabs.get(tabId)
  if (!entry) {
    return { ok: true } // no-op success
  }
  const ids = [...tabs.keys()]
  const oldActive = activeTabId
  const w = getWindowFn?.() ?? win
  if (fullscreenTabId === tabId) exitFullscreen(tabId)
  if (entry.attached) {
    // #273: a probe's view lives in the hidden probe host, not in the app window.
    detachView(entry, w && !w.isDestroyed() ? w : null)
  }
  try {
    entry.view.webContents.close()
  } catch {
    // ignore
  }
  tabs.delete(tabId)
  if (visibleTabId === tabId) visibleTabId = null
  if (oldActive === tabId) {
    activeTabId = pickNextActiveTabId(ids, tabId, oldActive)
  }
  return { ok: true }
}

export function focusTab(tabId: string): { ok: true } | { ok: false; message: string } {
  if (!tabs.has(tabId)) return { ok: false, message: 'Unknown tab' }
  // Switching tabs while another tab is fullscreen exits fullscreen first so
  // the newly focused tab is actually visible.
  if (fullscreenTabId && fullscreenTabId !== tabId) exitFullscreen(fullscreenTabId)
  activeTabId = tabId
  return { ok: true }
}

export function getWebContents(tabId: string | null): WebContents | null {
  if (!tabId) return null
  const entry = tabs.get(tabId)
  return entry ? entry.view.webContents : null
}

export function getActiveTabId(): string | null {
  return activeTabId
}

export function getTabIds(): string[] {
  return [...tabs.keys()]
}



// ── Per-bot tab query helpers ──

export function getTabBotId(tabId: string): string | undefined {
  const entry = tabs.get(tabId)
  return entry?.botId
}

export function getTabIdsForBot(botId?: string | null): string[] {
  const normalized = normalizeBotId(botId)
  return [...tabs.entries()]
    .filter(([_, entry]) => entry.botId === normalized)
    .map(([id]) => id)
}

export function getActiveTabIdForBot(botId?: string | null): string | null {
  const normalized = normalizeBotId(botId)
  // First check if active tab belongs to this bot
  if (activeTabId) {
    const activeEntry = tabs.get(activeTabId)
    if (activeEntry && activeEntry.botId === normalized) {
      return activeTabId
    }
  }
  // Otherwise return most recently added live tab belonging to this bot
  const botTabs = getTabIdsForBot(botId)
  if (botTabs.length === 0) return null
  // Tabs are stored in insertion order, so the last one is the most recent
  return botTabs[botTabs.length - 1]
}

export const PURGE_PARTITION_TIMEOUT_MS = 3000

function partitionFolderName(partition: string): string {
  return partition.startsWith('persist:') ? partition.slice('persist:'.length) : partition
}

/**
 * Whether Electron already materialized this partition under
 * <userData>/Partitions/<name>. Returns null when app.getPath is unavailable
 * (plain-node selfchecks) so callers fall back to the legacy clear path.
 */
function partitionDirExists(partition: string): boolean | null {
  try {
    const appObj = (electronRuntime as { app?: { getPath?: (name: string) => unknown } }).app
    if (!appObj || typeof appObj.getPath !== 'function') return null
    const userData = appObj.getPath('userData')
    if (typeof userData !== 'string' || !userData) return null
    const folder = partitionFolderName(partition)
    const names = folder === partition ? [folder] : [folder, partition]
    return names.some((name) => existsSync(join(userData, 'Partitions', name)))
  } catch {
    return null
  }
}

function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * Purge browser data for a specific bot.
 * - Refuses to purge 'default' bot
 * - Destroys all open tabs belonging to the bot
 * - Clears Electron partition storage/cache via session.clearStorageData()
 *   (bounded by a short timeout; skipped entirely when no tab ever created the
 *   partition, so deleting a never-used bot does not create an empty profile)
 * - Removes that bot's history file via clearHistory(botId)
 */
export async function purgeBotBrowserData(botId: string): Promise<void> {
  const normalized = normalizeBotId(botId)
  if (normalized === 'default') {
    throw new Error('Cannot purge browser data for the default bot')
  }
  
  const partition = browserPartitionForBot(normalized)
  
  // Destroy all tabs belonging to this bot
  const botTabIds = getTabIdsForBot(normalized)
  const hadOpenTabs = botTabIds.length > 0
  for (const tabId of botTabIds) {
    destroyTab(tabId)
  }
  
  // A never-opened bot must not cause session.fromPartition() to create an
  // empty Partitions/<name> directory on disk just to clear nothing.
  const partitionOnDisk = hadOpenTabs ? true : partitionDirExists(partition)
  if (partitionOnDisk !== false) {
    // Clear partition storage & cache (wrapped in try/catch for non-Electron selfchecks)
    try {
      const s = session.fromPartition(partition)
      const clears: Promise<void>[] = []
      if (typeof s.clearStorageData === 'function') {
        clears.push(
          withTimeout(
            Promise.resolve().then(() => s.clearStorageData()),
            PURGE_PARTITION_TIMEOUT_MS,
          ),
        )
      }
      if (typeof s.clearCache === 'function') {
        clears.push(
          withTimeout(
            Promise.resolve().then(() => s.clearCache()),
            PURGE_PARTITION_TIMEOUT_MS,
          ),
        )
      }
      if (clears.length > 0) await Promise.all(clears)
    } catch {
      // ignore - may fail in selfcheck environments without full Electron
    }
  }
  
  // Clear history for this bot
  clearHistory(normalized)
}

// ── HTML fullscreen (enter/leave-html-full-screen) ──
// WebContentsView has no default fullscreen handling: without this the page's
// requestFullscreen() promise hangs forever. One fullscreen tab at a time;
// the window itself goes fullscreen so Esc/chrome behave, and the view takes
// the full content area so no sibling view can paint over it.

export function isFullscreenTab(tabId: string): boolean {
  return fullscreenTabId === tabId
}

function enterFullscreen(tabId: string): void {
  const entry = tabs.get(tabId)
  const w = getWindowFn?.() ?? win
  if (!entry || !w || w.isDestroyed()) return
  if (fullscreenTabId === tabId) return
  // A second tab requesting fullscreen while one owns it: release the old one.
  if (fullscreenTabId) exitFullscreen(fullscreenTabId)
  const current = entry.view.getBounds()
  preFullscreenBounds = { x: current.x, y: current.y, width: current.width, height: current.height }
  fullscreenTabId = tabId
  // Only one child view visible at a time — detach any sibling first so it
  // cannot paint over the fullscreen page.
  for (const [id, other] of tabs) {
    if (id === tabId || !other.attached) continue
    // #273: detach from wherever that sibling actually lives (a probe lives off-screen).
    detachView(other, w)
    other.attached = false
  }
  if (!entry.attached) {
    try {
      w.contentView.addChildView(entry.view)
    } catch {
      // ignore
    }
  }
  entry.attached = true
  visibleTabId = tabId
  const fillViewBounds = (): void => {
    // No-op unless this tab still owns fullscreen (wired once per window;
    // stale callbacks die here instead of accumulating per enterFullscreen).
    if (fullscreenTabId !== tabId) return
    const live = tabs.get(tabId)
    const liveW = getWindowFn?.() ?? win
    if (!live || !liveW || liveW.isDestroyed()) return
    try {
      live.view.setBounds({
        x: 0,
        y: 0,
        width: liveW.getContentBounds().width,
        height: liveW.getContentBounds().height,
      })
    } catch {
      // ignore — window may already be tearing down
    }
  }
  fillViewBounds()
  // setFullScreen is async on macOS (and possibly Windows): the call returns
  // while getContentBounds() still reports the windowed size, and the content
  // area only grows once the transition completes. Without the follow-up below
  // the view keeps a small bounds with window background showing around it.
  // `resize` covers the fullscreen transition + any size change; the explicit
  // `enter-full-screen` is a supplement. Wired once per window object.
  try {
    const wAny = w as unknown as {
      on?: (ev: string, cb: () => void) => unknown
      removeListener?: (ev: string, cb: () => void) => unknown
    }
    if (typeof wAny.on === 'function' && !fullscreenFollowWired.has(w)) {
      const follow = (): void => {
        fillViewBounds()
      }
      wAny.on('resize', follow)
      wAny.on('enter-full-screen', follow)
      fullscreenFollowWired.add(w)
    }
  } catch {
    // ignore
  }
  // NOTE: deliberately NO `w.setFullScreen(true)` here. On macOS the native window
  // fullscreen transition is async and races the HTML `fullscreenElement` state: the
  // element stays stuck `fullscreen` after `document.exitFullscreen()` (the exit promise
  // never settles) and the view can't be restored. Real-machine A/B on macOS: with the
  // native call the enter→exit cycle hangs; without it the cycle is clean
  // (panel 899x494 -> fullscreen 1440x900 -> restored 899x494). Visually identical:
  // the view already fills the whole window content area. Do NOT re-add without
  // re-running that A/B.
}

function exitFullscreen(tabId: string): void {
  if (fullscreenTabId !== tabId) return
  fullscreenTabId = null
  const entry = tabs.get(tabId)
  const w = getWindowFn?.() ?? win
  if (!entry) {
    preFullscreenBounds = null
    return
  }
  // Restore the pre-fullscreen bounds when we still know them; otherwise
  // detach so the renderer re-reports bounds on its next layout pass.
  if (preFullscreenBounds && w && !w.isDestroyed()) {
    try {
      entry.view.setBounds(preFullscreenBounds)
    } catch {
      // ignore
    }
  } else if (w && !w.isDestroyed() && entry.attached) {
    detachView(entry, w)
    entry.attached = false
    if (visibleTabId === tabId) visibleTabId = null
  }
  preFullscreenBounds = null
}

// ── Per-tab bounds ──

export function setBoundsTab(tabId: string, rect: BrowserBounds): BrowserState {
  const entry = tabs.get(tabId)
  const w = getWindowFn?.() ?? win
  if (!entry || !w || w.isDestroyed()) return getState(tabId)

  // While a tab owns HTML fullscreen, panel resizes must not drag it back
  // to panel size. Renderer setBounds for the fullscreen tab is ignored;
  // a sibling reporting bounds detaches itself as usual via the hide branch.
  if (fullscreenTabId === tabId) return getState(tabId)

  if (rect.width <= 0 || rect.height <= 0) {
    // Hidden (collapse / tab close): keep the page alive. Just detach from
    // the window — do NOT loadURL('about:blank').
    if (entry.attached) {
      detachView(entry, w)
    }
    entry.attached = false
    if (visibleTabId === tabId) visibleTabId = null
    broadcast(tabId)
    return getState(tabId)
  }

  // Only one child view visible at a time: detach any other visible tab first.
  // A tab owning HTML fullscreen keeps the window; siblings reporting bounds
  // stay detached until it exits.
  if (fullscreenTabId && fullscreenTabId !== tabId) {
    if (rect.width <= 0 || rect.height <= 0) {
      if (entry.attached) {
        detachView(entry, w)
      }
      entry.attached = false
      broadcast(tabId)
      return getState(tabId)
    }
    // Sibling wants to show while another tab is fullscreen: keep it detached
    // but record nothing — it re-reports after fullscreen exits.
    if (entry.attached) {
      detachView(entry, w)
      entry.attached = false
    }
    broadcast(tabId)
    return getState(tabId)
  }
  if (visibleTabId && visibleTabId !== tabId) {
    const other = tabs.get(visibleTabId)
    if (other && other.attached) {
      detachView(other, w && !w.isDestroyed() ? w : null)
      other.attached = false
    }
  }
  // A renderer bounds report makes this tab a REAL visible surface again: a probe
  // parked in the hidden probe host is handed back to the app window here (#273).
  if (entry.probe) {
    detachView(entry, null)
    entry.probe = false
    entry.attached = false
  }
  if (!entry.attached && w && !w.isDestroyed()) {
    w.contentView.addChildView(entry.view)
  }
  entry.view.setBounds(rect)
  entry.attached = true
  entry.probe = false // a real (renderer-reported) surface replaces any probe
  entry.lastBounds = { ...rect }
  visibleTabId = tabId
  activeTabId = tabId // showing focuses
  broadcast(tabId)
  return getState(tabId)
}

/**
 * Attach this tab as a NON-OCCLUDING CDP paint surface (#269).
 *
 * CDP needs a laid-out, painted page: a `WebContentsView` that was never added to
 * the window reports `innerWidth/innerHeight = 0`, `visibilityState:'hidden'`, its
 * `Page.captureScreenshot` never settles and `Input.dispatch*` hit-tests nothing
 * (measured, Electron 44). Adding it at the window's content bounds "fixed" that by
 * covering the whole app — the #269 full-window takeover. #139: the probe now gets
 * a REAL non-trivial viewport (`>= 800x600`, never 1x1/2x2) inside the off-screen
 * host; the emulated viewport (`Emulation.setDeviceMetricsOverride`, set by
 * `browserViewHost`) stays in lockstep, so screenshots/input are correct without a
 * single pixel of the chat being covered.
 *
 * Deliberately does NOT touch `visibleTabId`/`activeTabId`: a probe is a paint
 * surface, not the tab the user asked to see. Claiming visibility would blank the
 * card that legitimately owns the window.
 *
 * #273: the probe is hosted by the HIDDEN off-screen probe window — NEVER by the
 * visible Fatiao window. `w.contentView.addChildView` on a shown window makes macOS
 * repaint the whole window (the Desktop View flicker), so this function only reads
 * `w` to know the app still has a window.
 */
export function attachProbe(tabId: string, rect: BrowserBounds): BrowserState {
  const entry = tabs.get(tabId)
  const w = getWindowFn?.() ?? win
  if (!entry || !w || w.isDestroyed()) return getState(tabId)
  if (entry.attached || fullscreenTabId === tabId) return getState(tabId)
  const host = ensureProbeHost()
  if (!host) return getState(tabId)
  try {
    host.contentView.addChildView(entry.view)
  } catch {
    return getState(tabId)
  }
  entry.view.setBounds(rect)
  entry.attached = true
  entry.probe = true
  entry.probeHost = host
  broadcast(tabId)
  return getState(tabId)
}

/**
 * #139: resize an off-screen probe view to keep its native paint surface and the
 * emulated CSS viewport in lockstep. Strictly probe-only — never touches the visible
 * app window (nor a real/visible tab's native bounds).
 */
export function resizeProbeTab(tabId: string, width: number, height: number): BrowserState {
  const entry = tabs.get(tabId)
  if (!entry || entry.probe !== true) return getState(tabId)
  if (!Number.isFinite(width) || !Number.isFinite(height)) return getState(tabId)
  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  try {
    entry.view.setBounds({ x: 0, y: 0, width: w, height: h })
  } catch {
    return getState(tabId)
  }
  const host = entry.probeHost ?? probeHost
  if (host && !host.isDestroyed()) {
    const size = probeHostSizes.get(host) ?? { width: PROBE_HOST_RECT.width, height: PROBE_HOST_RECT.height }
    if ((w > size.width || h > size.height) && typeof host.setBounds === 'function') {
      const next = {
        x: PROBE_HOST_RECT.x,
        y: PROBE_HOST_RECT.y,
        width: Math.max(size.width, w),
        height: Math.max(size.height, h),
      }
      try {
        host.setBounds(next)
        probeHostSizes.set(host, { width: next.width, height: next.height })
      } catch {
        // Host may be tearing down; the probe view bounds above are still applied.
      }
    }
  }
  return getState(tabId)
}

/** Drop a probe attach (#269/#273). No-op unless this tab is attached AS a probe. */
export function detachProbe(tabId: string): BrowserState {
  const entry = tabs.get(tabId)
  if (!entry || !entry.probe) return getState(tabId)
  // Order matters: `detachView` reads `entry.probe` to pick the host window.
  if (entry.attached) {
    detachView(entry, null)
    entry.attached = false
    broadcast(tabId)
  }
  entry.probe = false
  entry.probeHost = null
  return getState(tabId)
}

/** True when this tab is on the window only as a CDP probe (#269). */
export function isProbeTab(tabId: string): boolean {
  return tabs.get(tabId)?.probe === true
}

// ── Per-tab navigation ──

/**
 * Navigate one tab. Resolves once `loadURL` settles so callers get a real verdict.
 *
 * `ERR_ABORTED` is NOT a failure when the webContents actually landed on a real URL
 * (SPA replace / superseding navigation); only "aborted and landed nowhere" fails.
 * See `classifyNavigationOutcome`.
 */
export async function navigateTab(
  tabId: string,
  rawUrl: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const entry = tabs.get(tabId)
  if (!entry) return { ok: false, message: 'Browser not attached' }
  const s = sanitizeNavigateUrl(rawUrl)
  if (!s.ok) return { ok: false, message: s.message }
  // Apply clean Chrome User-Agent on entry view
  const wc = entry.view.webContents
  if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) {
    return { ok: false, message: 'Browser tab closed' }
  }
  if (typeof wc.getUserAgent === 'function' && typeof wc.setUserAgent === 'function') {
    try {
      const currentUa = wc.getUserAgent()
      wc.setUserAgent(sanitizeBrowserUserAgent(currentUa))
    } catch {
      // Ignore errors in plain-node selfcheck stubs
    }
  }
  entry.approvedUrls.add(s.url)
  if (entry.approvedUrls.size > 16) {
    const first = entry.approvedUrls.values().next().value
    if (first !== undefined) entry.approvedUrls.delete(first)
  }
  entry.currentUrl = s.url
  try {
    await wc.loadURL(s.url)
    return { ok: true }
  } catch (err) {
    if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) {
      return { ok: false, message: 'Browser tab closed' }
    }
    let landedUrl = ''
    try {
      landedUrl = typeof wc.getURL === 'function' ? wc.getURL() : ''
    } catch {
      landedUrl = ''
    }
    const failure = classifyNavigationOutcome(err, landedUrl)
    if (!failure) {
      // ERR_ABORTED after the page actually loaded/replaced — not a failure.
      console.info('[browser] loadURL superseded (ERR_ABORTED); landed on', landedUrl)
      return { ok: true }
    }
    console.warn('[browser] loadURL failed:', err)
    return { ok: false, message: failure }
  }
}

// ── Per-tab back/forward/reload/stop ──

export function goBackTab(tabId: string): void {
  const entry = tabs.get(tabId)
  const wc = entry?.view.webContents
  if (wc && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
}

export function goForwardTab(tabId: string): void {
  const entry = tabs.get(tabId)
  const wc = entry?.view.webContents
  if (wc && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
}

// QA9 R1 heal: on some platforms (observed x64-win) the WebContentsView surface
// stays marked hidden after reload and Input dispatch silently no-ops while CDP
// eval still works. `reload()` alone never re-asserts visibility, and
// Page.bringToFront / re-navigate do not recover it — only a fresh view does.
// So after every reload, once the new page finishes loading, re-assert this
// tab's attach + bounds (same tabId, history untouched — no view recreate, so
// back/forward keep working). If the surface is a dead frame sink this cannot
// revive, the click/type fail-loud guard (E_BROWSER_PAGE_NOT_VISIBLE) is the net.
export function reassertTabVisibility(tabId: string): void {
  const entry = tabs.get(tabId)
  const w = getWindowFn?.() ?? win
  if (!entry || !entry.attached || !entry.lastBounds || !w || w.isDestroyed()) return
  // #273: a probe is not on the app window, so there is nothing to re-assert there —
  // and re-attaching it "to heal" would put a native view back over the chat.
  if (entry.probe) return
  try {
    w.contentView.removeChildView(entry.view)
  } catch {
    // ignore — may already be detached
  }
  try {
    w.contentView.addChildView(entry.view)
    entry.view.setBounds(entry.lastBounds)
  } catch {
    // ignore — window may already be tearing down
  }
}

export function reloadTab(tabId: string): void {
  const entry = tabs.get(tabId)
  if (!entry) return
  const wc = entry.view.webContents
  // One-shot: re-assert attach + bounds after the reloaded page lands.
  // `once` so repeated reloads never stack listeners; the guard inside
  // reassertTabVisibility no-ops when the tab detached/died meanwhile.
  try {
    wc.once('did-finish-load', () => reassertTabVisibility(tabId))
  } catch {
    // ignore — reload proceeds regardless
  }
  wc.reload()
}

export function stopTab(tabId: string): void {
  const entry = tabs.get(tabId)
  entry?.view.webContents.stop()
}

// ── Compat unparameterized (pool) ──

export function attachToWindow(w: BrowserWindow | null): BrowserState {
  win = w
  if (w && tabs.size === 0) {
    createTab()
  }
  return getState()
}

export function ensureAttached(): { ok: true; created: boolean } | { ok: false; message: string } {
  if (tabs.size > 0) return { ok: true, created: false }
  const res = createTab()
  if (!res.ok) return { ok: false, message: res.message }
  return { ok: true, created: true }
}

export function setBounds(rect: BrowserBounds): BrowserState {
  if (activeTabId) return setBoundsTab(activeTabId, rect)
  return EMPTY_STATE
}

export async function navigate(url: string): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!activeTabId) return { ok: false, message: 'Browser not attached' }
  return navigateTab(activeTabId, url)
}

export function goBack(): void {
  if (activeTabId) goBackTab(activeTabId)
}

export function goForward(): void {
  if (activeTabId) goForwardTab(activeTabId)
}

export function reload(): void {
  if (activeTabId) reloadTab(activeTabId)
}

export function stop(): void {
  if (activeTabId) stopTab(activeTabId)
}

export function destroyAll(): { ok: true } {
  if (fullscreenTabId) exitFullscreen(fullscreenTabId)
  fullscreenTabId = null
  preFullscreenBounds = null
  const ids = [...tabs.keys()]
  for (const id of ids) destroyTab(id)
  tabs.clear()
  activeTabId = null
  visibleTabId = null
  // #273: the hidden probe window is ours alone; it dies with the pool.
  destroyProbeHost()
  // Do not unset getWindowFn.
  return { ok: true }
}
