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
 * The CDP paint surface (#269).
 *
 * CDP (screenshot / Input.dispatch*) only works on a view that is ON the window and
 * painted; an unattached `WebContentsView` reports a 0x0 viewport, `hidden`, hangs on
 * `Page.captureScreenshot` and hit-tests nothing. Attaching it at the window's content
 * bounds "fixed" that by covering the whole app — the full-window takeover. So: attach
 * a 1x1 probe (live surface, no occlusion) and give the PAGE its size through the
 * emulated viewport instead of through native bounds. A tab the renderer already sized
 * keeps its real bounds and is left alone.
 */
const PROBE_RECT = { x: 0, y: 0, width: 1, height: 1 } as const
/** Tabs whose viewport we emulated, so a real attach can clear it again. */
const emulatedTabs = new Set<string>()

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
async function clearViewport(tabId: string): Promise<void> {
  if (!emulatedTabs.delete(tabId)) return
  const wc = getWebContents(tabId)
  try {
    if (wc?.debugger.isAttached()) await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
  } catch {
    // detached meanwhile — nothing to clear
  }
}

async function ensureVisibleTab(tabId: string): Promise<void> {
  if (isProbeTab(tabId)) return
  if (getState(tabId).attached) return
  attachProbe(tabId, PROBE_RECT)
  if (!isProbeTab(tabId)) return
  const w = browserWindowGetter?.()
  if (!w || w.isDestroyed()) return
  // READ-ONLY use of the app window (#273): its content bounds are the viewport the
  // agent tools inherit. The probe itself lives in the hidden off-screen host, so this
  // path never mutates the visible window's native child views.
  const bounds = w.getContentBounds()
  // Agent tools keep the viewport they had before #269 (the content area); the
  // desktop-view panel overrides this per frame with its own panel size.
  if (bounds.width > 0 && bounds.height > 0) await emulateViewport(tabId, bounds.width, bounds.height)
}

async function runLocked<T>(fn: () => Promise<T>): Promise<T> {
  const wc = getWebContents(getActiveTabId())
  if (!wc) throw new Error('Browser not attached')
  cdpWc = wc
  try {
    const tabId = getActiveTabId()
    if (tabId) await ensureVisibleTab(tabId)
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

async function cdpScreenshot(filePath: string): Promise<void> {
  const res = await cdpSend<{ data?: string }>('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
  })
  if (!res.data) throw new Error('Screenshot capture returned no data')
  writeFileSync(filePath, Buffer.from(res.data, 'base64'))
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
 * Size a tab's PAGE without sizing its native view (#269): the desktop-view panel is a
 * mirror inside `OutputPanel`, so the native view stays a 1x1 probe while the emulated
 * viewport matches the panel. Input coordinates the panel sends are CSS px of that
 * viewport, which is why Take Over stays pixel-accurate.
 */
export function emulateTabViewport(tabId: string, width: number, height: number): Promise<void> {
  return emulateViewport(tabId, width, height)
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
