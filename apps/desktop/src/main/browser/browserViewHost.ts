import { writeFileSync } from 'fs'
import type { WebContents } from 'electron'
import {
  createTab as poolCreateTab,
  destroyTab as poolDestroyTab,
  focusTab as poolFocusTab,
  getActiveTabId as poolGetActiveTabId,
  getTabIds as poolGetTabIds,
  getWebContents,
  setBounds as poolSetBounds,
  setBoundsTab,
  attachProbe,
  detachProbe,
  isProbeTab,
  resizeProbeTab,
  DEFAULT_PROBE_RECT,
  navigate as poolNavigate,
  navigateTab,
  goBack,
  goBackTab,
  goForward,
  goForwardTab,
  reload,
  reloadTab,
  reassertTabVisibility,
  stop,
  stopTab,
  getState,
  attachToWindow,
  ensureAttached,
  setBroadcast,
  setGetWindow,
  destroyAll,
  browserPartitionForBot,
  getTabBotId,
  getTabIdsForBot,
  getActiveTabIdForBot,
  purgeBotBrowserData,
  getPreferredSearchEngine,
  setPreferredSearchEngine,
  getHomeUrl,
  isStartPageUrl,
  resolveNavigateInput,
} from './browserTabPool'

export type { BrowserBounds, BrowserState } from './browserTabPool'
import type { BrowserBounds, BrowserState } from './browserTabPool'

let revealFn: ((tabId?: string) => void) | null = null
let browserWindowGetter: (() => import('electron').BrowserWindow | null) | null = null

function setReveal(fn: ((tabId?: string) => void) | null): void {
  revealFn = fn
}

function reveal(tabId?: string): void {
  const id = tabId ?? getActiveTabId()
  if (id) revealFn?.(id)
}

// ── CDP serialization ──
// Single shared page + single debugger: serialize CDP sessions across
// concurrent agent runs (attach→run→detach must not interleave).
// Pin the WebContents at lock start so destroy/focus of another tab cannot
// retarget in-flight click/read/screenshot onto a neighbor.
export const CDP_TIMEOUT_MS = 15_000

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Browser CDP timeout after ${ms}ms: ${label}`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

let cdpChain: Promise<unknown> = Promise.resolve()
let cdpWc: WebContents | null = null

function debuggerWc(): WebContents | null {
  return cdpWc ?? getWebContents(getActiveTabId())
}

function withDebuggerLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = cdpChain.then(
    () => runLocked(fn),
    () => runLocked(fn),
  )
  cdpChain = run.catch(() => undefined)
  return run
}

/**
 * The CDP paint surface (#269/#273/#139).
 *
 * CDP (screenshot / Input.dispatch*) only works on a painted view, and the probe is
 * hosted off-screen by the hidden probe host (#273) so the visible app window is
 * never mutated. The surface must STILL have real viewport bounds: a 1x1 view made
 * `Page.captureScreenshot` return 1x1 (2x2 on macOS DPR 2) PNGs and dropped Windows
 * off-panel clicks in hit-testing. So the probe gets a real >=800x600 rect inside the
 * off-screen host (clamped to the host's 1280x800), and the PAGE viewport is emulated
 * to the same size. A tab the renderer already sized keeps its real bounds untouched.
 */
const MIN_PROBE_VIEWPORT_WIDTH = 800
const MIN_PROBE_VIEWPORT_HEIGHT = 600
/** Tabs whose viewport we emulated, so a real attach can clear it again. */
const emulatedTabs = new Set<string>()
/** #139: in-flight `Emulation.clearDeviceMetricsOverride` calls, awaited before CDP. */
const pendingViewportClears = new Map<string, Promise<void>>()

function probeViewportRect(): BrowserBounds {
  let width: number = DEFAULT_PROBE_RECT.width
  let height: number = DEFAULT_PROBE_RECT.height
  try {
    const w = browserWindowGetter?.()
    if (w && !w.isDestroyed()) {
      const bounds = w.getContentBounds()
      if (bounds && bounds.width > 0 && bounds.height > 0) {
        width = Math.max(
          MIN_PROBE_VIEWPORT_WIDTH,
          Math.min(DEFAULT_PROBE_RECT.width, Math.round(bounds.width)),
        )
        height = Math.max(
          MIN_PROBE_VIEWPORT_HEIGHT,
          Math.min(DEFAULT_PROBE_RECT.height, Math.round(bounds.height)),
        )
      }
    }
  } catch {
    // fall back to the default real viewport
  }
  return { x: 0, y: 0, width, height }
}

function tabDebugger(tabId: string): WebContents | null {
  const wc = getWebContents(tabId)
  if (!wc) return null
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.1')
    return wc
  } catch {
    return null
  }
}

/** Emulate a CSS viewport for a tab (its native bounds stay a non-occluding probe). */
async function emulateViewport(tabId: string, width: number, height: number): Promise<void> {
  const wc = tabDebugger(tabId)
  if (!wc) return
  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  try {
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: w,
      height: h,
      deviceScaleFactor: 1,
      mobile: false,
    })
    emulatedTabs.add(tabId)
  } catch {
    // Layout stays whatever it is — never fatal, never a reason to cover the window.
  }
}

/** Drop an emulated viewport (a real renderer bounds report is authoritative again). */
function clearViewport(tabId: string): Promise<void> {
  if (!emulatedTabs.delete(tabId)) return pendingViewportClears.get(tabId) ?? Promise.resolve()
  const wc = getWebContents(tabId)
  const run = (async () => {
    try {
      if (wc?.debugger.isAttached()) await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
    } catch {
      // detached meanwhile — nothing to clear
    }
  })()
  let tracked: Promise<void>
  tracked = run.finally(() => {
    if (pendingViewportClears.get(tabId) === tracked) pendingViewportClears.delete(tabId)
  })
  pendingViewportClears.set(tabId, tracked)
  return tracked
}

async function waitPendingViewportClear(tabId: string | null): Promise<void> {
  if (!tabId) return
  const pending = pendingViewportClears.get(tabId)
  if (!pending) return
  try {
    await pending
  } catch {
    // clearViewport never rejects, but never let a stale clear block CDP forever
  }
}

async function ensureVisibleTab(tabId: string): Promise<void> {
  if (isProbeTab(tabId)) return
  if (getState(tabId).attached) return
  // READ-ONLY use of the app window (#273): its content bounds are the viewport the
  // agent tools inherit. The probe itself lives in the hidden off-screen host, so this
  // path never mutates the visible window's native child views.
  const rect = probeViewportRect()
  attachProbe(tabId, rect)
  if (!isProbeTab(tabId)) return
  // #139: the probe's native paint surface and emulated CSS viewport stay in lockstep —
  // real >=800x600 bounds inside the off-screen host, never 1x1/2x2.
  await emulateViewport(tabId, rect.width, rect.height)
}

async function runLocked<T>(fn: () => Promise<T>): Promise<T> {
  const active = getActiveTabId()
  const wc = getWebContents(active)
  if (!wc) throw new Error('Browser not attached')
  cdpWc = wc
  try {
    const tabId = getActiveTabId()
    if (tabId) {
      await waitPendingViewportClear(tabId)
      await ensureVisibleTab(tabId)
    }
    return await fn()
  } finally {
    cdpWc = null
  }
}

function ensureDebugger(): { ok: true } | { ok: false; message: string } {
  const wc = debuggerWc()
  if (!wc) return { ok: false, message: 'Browser not attached' }
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.1')
    return { ok: true }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

function detachDebugger(): void {
  const wc = debuggerWc()
  if (!wc) return
  try {
    if (wc.debugger.isAttached()) wc.debugger.detach()
  } catch {
    // already detached / DevTools open — ignore
  }
}

async function cdpSend<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs: number = CDP_TIMEOUT_MS): Promise<T> {
  const wc = debuggerWc()
  if (!wc) throw new Error('Browser not attached')
  // A freshly created tab has no CDP session yet. Agent tools call ensureDebugger()
  // first, but the desktop-view adapter (Page.captureScreenshot / Input.dispatch*)
  // goes straight to cdpSend, so attach here instead of failing with
  // "Debugger not attached" on the first frame of a new tab.
  if (!wc.debugger.isAttached()) {
    const ready = ensureDebugger()
    if (!ready.ok) throw new Error(`Debugger not attached: ${ready.message}`)
  }
  return (await withTimeout(wc.debugger.sendCommand(method, params), timeoutMs, method)) as T
}

async function cdpEval(expression: string): Promise<unknown> {
  const res = await cdpSend<{
    result?: { value?: unknown }
    exceptionDetails?: unknown
  }>('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (res.exceptionDetails) {
    throw new Error(`Runtime.evaluate failed: ${JSON.stringify(res.exceptionDetails)}`)
  }
  return res.result?.value
}

async function cdpClick(selector: string): Promise<void> {
  // Scroll the target into view FIRST: getBoundingClientRect returns rects far
  // outside the viewport for below-fold elements, and Input.dispatchMouseEvent at
  // those coordinates silently hits nothing (measured: a link at y=1802 in a
  // 495px-tall embedded view never navigated; same click after scrollIntoView
  // navigated). scrollIntoView({block:'center'}) then re-measure, so the click
  // always lands on the element the caller named.
  const pos = await cdpEval(
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`
  )
  if (!pos || typeof pos !== 'object') {
    throw new Error(`No element matching selector: ${selector}`)
  }
  const { x, y } = pos as { x: number; y: number }
  await cdpSend('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await cdpSend('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
}

async function cdpType(text: string): Promise<void> {
  await cdpSend('Input.insertText', { text })
}

// QA9 R1 fail-loud probe: read document.visibilityState through the SAME CDP
// session the click/type path already holds (caller must be inside
// withDebuggerLock). Returns 'visible' | 'hidden' | 'unknown' (unknown = eval
// failed; callers treat it as pass-through, never as a deny).
//
// #273: an off-screen PROBE tab is reported 'hidden' BY DESIGN (its surface lives in
// the hidden probe window, not over the app). Reporting that as 'hidden' would make the
// click/type heal deny every agent action on a legitimate probe, so a probe's verdict is
// 'unknown' — the same pass-through an unresolvable probe already gets.
async function pageVisibility(): Promise<'visible' | 'hidden' | 'unknown'> {
  try {
    const v = await cdpEval(`document.visibilityState`)
    if (v === 'visible') return 'visible'
    if (v === 'hidden') {
      const tabId = getActiveTabId()
      return tabId && isProbeTab(tabId) ? 'unknown' : 'hidden'
    }
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

// ── #139: screenshot capture (Windows `capturePage` first + CDP fallback) ─────
const CAPTURE_PAGE_TIMEOUT_MS = 5_000
const WIN32_CDP_SCREENSHOT_TIMEOUT_MS = 6_000
const MIN_VALID_PNG_EDGE = 2

/** Pure PNG header reader: validates signature + IHDR width/height (bytes 16..24). */
export function readPngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null
  }
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) return null
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  if (width === 0 || height === 0) return null
  return { width, height }
}

function isUsablePng(buf: Buffer): boolean {
  const dims = readPngDimensions(buf)
  return dims !== null && dims.width > MIN_VALID_PNG_EDGE && dims.height > MIN_VALID_PNG_EDGE
}

function pngFromNativeImage(img: unknown): Buffer | null {
  if (!img || typeof img !== 'object') return null
  const image = img as {
    isEmpty?: () => boolean
    toPNG?: () => Buffer
  }
  try {
    if (typeof image.isEmpty === 'function' && image.isEmpty()) return null
    if (typeof image.toPNG !== 'function') return null
    const png = image.toPNG()
    if (!Buffer.isBuffer(png) || !isUsablePng(png)) return null
    return png
  } catch {
    return null
  }
}

async function capturePagePng(wc: WebContents, timeoutMs: number): Promise<Buffer | null> {
  if (typeof wc.capturePage !== 'function') return null
  try {
    const img = await withTimeout(
      Promise.resolve().then(() => wc.capturePage()),
      timeoutMs,
      'webContents.capturePage',
    )
    return pngFromNativeImage(img)
  } catch {
    return null
  }
}

export interface ScreenshotCaptureOptions {
  platform?: NodeJS.Platform
  tabId?: string | null
  wc?: WebContents | null
  cdpSend?: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>
  capturePageTimeoutMs?: number
  cdpTimeoutMs?: number
}

export async function cdpScreenshot(
  filePath: string,
  options: ScreenshotCaptureOptions = {},
): Promise<void> {
  const tabId = options.tabId !== undefined ? options.tabId : getActiveTabId()
  await waitPendingViewportClear(tabId)
  const wc = options.wc !== undefined ? options.wc : debuggerWc()
  if (!wc) throw new Error('Browser not attached')
  const platform = options.platform ?? process.platform
  const send = options.cdpSend ?? ((method, params, timeoutMs) => cdpSend(method, params, timeoutMs))
  const cdpTimeout =
    options.cdpTimeoutMs ??
    (platform === 'win32' ? WIN32_CDP_SCREENSHOT_TIMEOUT_MS : CDP_TIMEOUT_MS)
  const capturePageTimeout = options.capturePageTimeoutMs ?? CAPTURE_PAGE_TIMEOUT_MS
  const isProbe = tabId ? isProbeTab(tabId) : false
  const canCapturePage = typeof wc.capturePage === 'function'
  // #139: on win32 a freshly reparented/static WebContentsView frequently stalls CDP
  // `Page.captureScreenshot` for the full timeout waiting for a BeginMainFrame. For a
  // tab on the visible panel Electrons native capturePage() reads the composited
  // surface in milliseconds — try it FIRST and skip CDP entirely when it is valid.
  const win32VisibleCaptureFirst = platform === 'win32' && !!tabId && !isProbe && canCapturePage
  if (win32VisibleCaptureFirst) {
    const png = await capturePagePng(wc, capturePageTimeout)
    if (png) {
      writeFileSync(filePath, png)
      return
    }
  }
  let cdpProblem = 'CDP returned no data'
  try {
    const res = (await send(
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: false, fromSurface: true },
      cdpTimeout,
    )) as { data?: string } | null | undefined
    if (res && typeof res.data === 'string' && res.data.length > 0) {
      const buf = Buffer.from(res.data, 'base64')
      if (isUsablePng(buf)) {
        writeFileSync(filePath, buf)
        return
      }
      cdpProblem = 'CDP returned an empty or <= 2x2 PNG'
    }
  } catch (err) {
    cdpProblem = err instanceof Error ? err.message : String(err)
  }
  if (!win32VisibleCaptureFirst && canCapturePage) {
    const png = await capturePagePng(wc, capturePageTimeout)
    if (png) {
      writeFileSync(filePath, png)
      return
    }
  }
  throw new Error(`Screenshot capture failed: no valid PNG larger than 2x2 (${cdpProblem})`)
}

function destroy(): void {
  try {
    detachDebugger()
  } catch {
    // ignore
  }
  destroyAll()
}

function destroyTab(tabId: string): { ok: true } {
  const wc = getWebContents(tabId)
  if (wc && wc.debugger.isAttached()) {
    try {
      wc.debugger.detach()
    } catch {
      // ignore
    }
  }
  return poolDestroyTab(tabId)
}

// Re-export new slice API (wrappers where needed)
export function createTab(url?: string, options?: { botId?: string }) {
  return poolCreateTab(url, options)
}
export function focusTab(tabId: string) {
  return poolFocusTab(tabId)
}
export function getActiveTabId(): string | null {
  return poolGetActiveTabId()
}

export function getTabIds(): string[] {
  return poolGetTabIds()
}

/**
 * Size a tab's PAGE for the desktop-view panel (#269/#139): the panel is a mirror, so
 * its page gets the panel size via `Emulation.setDeviceMetricsOverride`. For an
 * off-screen probe tab the native paint surface is resized in lockstep (`resizeProbeTab`)
 * without ever touching the visible app window. Input coordinates the panel sends are
 * CSS px of that viewport, which is why Take Over stays pixel-accurate.
 */
export async function emulateTabViewport(tabId: string, width: number, height: number): Promise<void> {
  // #139: keep an off-screen probe's native paint surface in lockstep with the
  // emulated CSS viewport while the Desktop View mirror resizes it.
  if (isProbeTab(tabId)) resizeProbeTab(tabId, width, height)
  await emulateViewport(tabId, width, height)
}

/** Give the tab back to the native bounds the renderer reports (panel closed / card shown). */
export function releaseTabSurface(tabId: string): void {
  // #273: `detachProbe` only ever touches the hidden probe host, so closing the panel
  // cannot flash the visible window either.
  detachProbe(tabId)
  void clearViewport(tabId)
}

/** Renderer bounds are authoritative: drop whatever viewport the probe emulated. */
function setBoundsTabSized(tabId: string, rect: BrowserBounds): BrowserState {
  if (rect.width > 0 && rect.height > 0) void clearViewport(tabId)
  return setBoundsTab(tabId, rect)
}

function setBoundsSized(rect: BrowserBounds): BrowserState {
  const tabId = poolGetActiveTabId()
  if (tabId && rect.width > 0 && rect.height > 0) void clearViewport(tabId)
  return poolSetBounds(rect)
}

export const browserViewHost = {
  setGetWindow(fn: (() => import('electron').BrowserWindow | null) | null) {
    browserWindowGetter = fn
    setGetWindow(fn)
  },
  setReveal,
  ensureAttached,
  ensureTabVisible: ensureVisibleTab,
  reveal,
  attachToWindow,
  setBounds: setBoundsSized,
  setBoundsTab: setBoundsTabSized,
  emulateTabViewport,
  releaseTabSurface,
  navigate: poolNavigate,
  navigateTab,
  goBack,
  goBackTab,
  goForward,
  goForwardTab,
  reload,
  reloadTab,
  reassertTabVisibility,
  stop,
  stopTab,
  getState,
  pageVisibility,
  ensureDebugger,
  detachDebugger,
  cdpSend,
  cdpEval,
  cdpClick,
  cdpType,
  cdpScreenshot,
  destroy,
  setBroadcast,
  withDebuggerLock,
  // new slice API
  createTab,
  destroyTab,
  focusTab,
  getActiveTabId,
  getTabIds,
  // per-bot isolation helpers
  browserPartitionForBot,
  getTabBotId,
  getTabIdsForBot,
  getActiveTabIdForBot,
  purgeBotBrowserData,
  // start page / search engine helpers
  getHomeUrl,
  isStartPageUrl,
  resolveAddressBarUrl: resolveNavigateInput,
  getPreferredSearchEngine,
  setPreferredSearchEngine,
}

// Named export for browserPartitionForBot
export { browserPartitionForBot }
