import { BrowserWindow, WebContentsView, dialog } from 'electron'
import { pathToFileURL } from 'url'
import { basename, isAbsolute } from 'path'
import { writeFileSync } from 'fs'

export interface BrowserBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserState {
  attached: boolean
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
}

type NavigateResult = { ok: true } | { ok: false; message: string }
type OpenLocalFileResult =
  | { ok: true; value: { canceled: true } | { url: string; fileName: string } }
  | { ok: false; message: string }

let view: WebContentsView | null = null
let win: BrowserWindow | null = null
let attached = false
let currentUrl = ''
let title = ''
let loading = false
let wired = false
let broadcastFn: ((state: BrowserState) => void) | null = null

function getState(): BrowserState {
  const wc = view?.webContents
  return {
    attached,
    url: currentUrl,
    title,
    loading,
    canGoBack: wc ? wc.navigationHistory.canGoBack() : false,
    canGoForward: wc ? wc.navigationHistory.canGoForward() : false,
  }
}

function broadcast(): void {
  if (!broadcastFn) return
  broadcastFn(getState())
}

function setBroadcast(fn: ((state: BrowserState) => void) | null): void {
  broadcastFn = fn
}

function wireEvents(): void {
  if (wired || !view) return
  wired = true
  const wc = view.webContents
  wc.on('did-navigate', (_e, url) => {
    currentUrl = url
    broadcast()
  })
  wc.on('did-navigate-in-page', (_e, url) => {
    currentUrl = url
    broadcast()
  })
  wc.on('page-title-updated', (_e, t) => {
    title = t
    broadcast()
  })
  wc.on('did-start-loading', () => {
    loading = true
    broadcast()
  })
  wc.on('did-stop-loading', () => {
    loading = false
    broadcast()
  })
  wc.on('did-fail-load', (_e, _code, _desc, url, isMainFrame) => {
    if (!isMainFrame) return
    loading = false
    if (url) currentUrl = url
    broadcast()
  })
}

function attachToWindow(w: BrowserWindow | null): BrowserState {
  win = w
  if (!w) return getState()
  if (!view) {
    view = new WebContentsView({
      webPreferences: { backgroundThrottling: false },
    })
    wireEvents()
  }
  return getState()
}

function setBounds(rect: BrowserBounds): BrowserState {
  const v = view
  const w = win
  if (!v || !w || w.isDestroyed()) return getState()

  if (rect.width <= 0 || rect.height <= 0) {
    // Page keeps running; only detach the view from the window.
    if (attached) {
      try {
        w.contentView.removeChildView(v)
      } catch {
        // ignore — window may already be tearing down
      }
      attached = false
    }
    broadcast()
    return getState()
  }

  if (!attached) {
    w.contentView.addChildView(v)
    attached = true
  }
  v.setBounds(rect)
  broadcast()
  return getState()
}

function sanitizeNavigateUrl(raw: string): { ok: true; url: string } | { ok: false; message: string } {
  const url = raw.trim()
  if (!url) return { ok: false, message: 'Empty URL' }
  if (/^https?:\/\//i.test(url) || /^file:\/\//i.test(url)) {
    return { ok: true, url }
  }
  // Absolute Windows drive path (C:\... or C:/...) or rooted path → file:// URL.
  if (/^[a-zA-Z]:[\\/]/.test(url) || isAbsolute(url)) {
    return { ok: true, url: pathToFileURL(url).href }
  }
  return { ok: false, message: 'Only http://, https://, file:// or absolute paths are allowed' }
}

function navigate(rawUrl: string): NavigateResult {
  const v = view
  if (!v) return { ok: false, message: 'Browser not attached' }
  const s = sanitizeNavigateUrl(rawUrl)
  if (!s.ok) return { ok: false, message: s.message }
  currentUrl = s.url
  try {
    void v.webContents.loadURL(s.url).catch((err) => {
      console.warn('[browser] loadURL failed:', err)
    })
    return { ok: true }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

function goBack(): void {
  const wc = view?.webContents
  if (wc && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
}

function goForward(): void {
  const wc = view?.webContents
  if (wc && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
}

function reload(): void {
  view?.webContents.reload()
}

function stop(): void {
  view?.webContents.stop()
}

async function openLocalFile(): Promise<OpenLocalFileResult> {
  const w = win
  if (!w || w.isDestroyed()) {
    return { ok: false, message: 'No window available' }
  }
  const { canceled, filePaths } = await dialog.showOpenDialog(w, {
    properties: ['openFile'],
    filters: [{ name: 'Web pages', extensions: ['html', 'htm', 'pdf'] }],
  })
  if (canceled || filePaths.length === 0) {
    return { ok: true, value: { canceled: true } }
  }
  const filePath = filePaths[0]
  return { ok: true, value: { url: pathToFileURL(filePath).href, fileName: basename(filePath) } }
}

// ── CDP serialization ──
// Single shared page + single debugger: serialize CDP sessions across
// concurrent agent runs (attach→run→detach must not interleave).
let cdpChain: Promise<unknown> = Promise.resolve()

function withDebuggerLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = cdpChain.then(fn, fn)
  cdpChain = run.catch(() => undefined)
  return run
}

function ensureDebugger(): { ok: true } | { ok: false; message: string } {
  const wc = view?.webContents
  if (!wc) return { ok: false, message: 'Browser not attached' }
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.1')
    return { ok: true }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

function detachDebugger(): void {
  const wc = view?.webContents
  if (!wc) return
  try {
    if (wc.debugger.isAttached()) wc.debugger.detach()
  } catch {
    // already detached / DevTools open — ignore
  }
}

async function cdpSend<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
  const wc = view?.webContents
  if (!wc) throw new Error('Browser not attached')
  if (!wc.debugger.isAttached()) throw new Error('Debugger not attached')
  return (await wc.debugger.sendCommand(method, params)) as T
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
  const pos = await cdpEval(
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
  )
  if (!pos || typeof pos !== 'object') {
    throw new Error(`No element matching selector: ${selector}`)
  }
  const { x, y } = pos as { x: number; y: number }
  await cdpSend('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await cdpSend('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}

async function cdpType(text: string): Promise<void> {
  await cdpSend('Input.insertText', { text })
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
  const v = view
  const w = win
  if (v && w && !w.isDestroyed() && attached) {
    try {
      w.contentView.removeChildView(v)
    } catch {
      // ignore
    }
  }
  attached = false
  if (v) {
    try {
      v.webContents.close()
    } catch {
      // ignore
    }
  }
  view = null
  wired = false
}

export const browserViewHost = {
  attachToWindow,
  setBounds,
  navigate,
  goBack,
  goForward,
  reload,
  stop,
  getState,
  openLocalFile,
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
}
