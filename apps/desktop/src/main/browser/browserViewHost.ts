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
} from './browserTabPool'

export type { BrowserBounds, BrowserState } from './browserTabPool'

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

function ensureVisibleTab(tabId: string): void {
  if (getState(tabId).attached) return
  const w = browserWindowGetter?.()
  if (!w || w.isDestroyed()) return
  const bounds = w.getContentBounds()
  if (bounds.width > 0 && bounds.height > 0) {
    setBoundsTab(tabId, { x: 0, y: 0, width: bounds.width, height: bounds.height })
  }
}

async function runLocked<T>(fn: () => Promise<T>): Promise<T> {
  const wc = getWebContents(getActiveTabId())
  if (!wc) throw new Error('Browser not attached')
  cdpWc = wc
  try {
    const tabId = getActiveTabId()
    if (tabId) ensureVisibleTab(tabId)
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

async function cdpSend<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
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
  return (await withTimeout(wc.debugger.sendCommand(method, params), CDP_TIMEOUT_MS, method)) as T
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
async function pageVisibility(): Promise<'visible' | 'hidden' | 'unknown'> {
  try {
    const v = await cdpEval(`document.visibilityState`)
    if (v === 'visible') return 'visible'
    if (v === 'hidden') return 'hidden'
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
export function createTab(url?: string) {
  return poolCreateTab(url)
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
  setBounds: poolSetBounds,
  setBoundsTab,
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
}
