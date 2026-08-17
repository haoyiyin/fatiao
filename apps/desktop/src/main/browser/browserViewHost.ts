import { BrowserWindow, WebContentsView, dialog } from 'electron'
import { pathToFileURL } from 'url'
import { basename, isAbsolute } from 'path'
import { writeFileSync } from 'fs'
import { completeNavigateUrl } from './completeNavigateUrl'
import { getLastUrl, setLastUrl, upsert } from './browserHistory'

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
let getWindowFn: (() => BrowserWindow | null) | null = null
let revealFn: (() => void) | null = null
let attached = false
let currentUrl = ''
let title = ''
let loading = false
let wired = false
let approvedUrls = new Set<string>()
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

function recordVisit(url: string): void {
  if (!/^https?:\/\//i.test(url)) return
  upsert({ url, title, ts: Date.now() })
  setLastUrl(url)
}

function wireEvents(): void {
  if (wired || !view) return
  wired = true
  const wc = view.webContents

  // Security: the embedded view runs arbitrary remote pages. Deny every
  // permission prompt, block window.open, and restrict main-frame navigation
  // to http(s) plus the URL the user/agent explicitly approved (about:blank
  // for the initial load and tab close). Downloads are denied outright.
  wc.session.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false)
  })
  wc.setWindowOpenHandler(() => ({ action: 'deny' as const }))
  wc.on('will-navigate', (e, url) => {
    if (url === 'about:blank' || approvedUrls.has(url) || /^https?:\/\//i.test(url)) return
    e.preventDefault()
  })
  wc.session.on('will-download', (e) => {
    e.preventDefault()
  })

  wc.on('did-navigate', (_e, url) => {
    currentUrl = url
    recordVisit(url)
    broadcast()
  })
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    if (!isMainFrame) return
    currentUrl = url
    recordVisit(url)
    broadcast()
  })
  wc.on('page-title-updated', (_e, t) => {
    title = t
    if (/^https?:\/\//i.test(currentUrl)) {
      upsert({ url: currentUrl, title: t, ts: Date.now() })
    }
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
  wc.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (!isMainFrame) return
    loading = false
    // ERR_ABORTED (-3) fires on every prevented navigation — don't show the denied URL
    if (url && code !== -3) currentUrl = url
    broadcast()
  })
}

function setGetWindow(fn: (() => BrowserWindow | null) | null): void {
  getWindowFn = fn
}

function setReveal(fn: (() => void) | null): void {
  revealFn = fn
}

function ensureAttached(): { ok: true; created: boolean } | { ok: false; message: string } {
  if (view) return { ok: true, created: false }
  attachToWindow(getWindowFn?.() ?? null)
  if (!view) return { ok: false, message: 'Browser not attached' }
  return { ok: true, created: true }
}

function reveal(): void {
  revealFn?.()
}

function attachToWindow(w: BrowserWindow | null): BrowserState {
  win = w
  if (!w) return getState()
  if (!view) {
    view = new WebContentsView({
      webPreferences: {
        partition: 'persist:fatiao-browser',
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    wireEvents()
    // First view create: restore the last visited http(s) URL once.
    const last = getLastUrl()
    if (!currentUrl && last && /^https?:\/\//i.test(last)) {
      navigate(last)
    }
  }
  return getState()
}

function setBounds(rect: BrowserBounds): BrowserState {
  const v = view
  const w = win
  if (!v || !w || w.isDestroyed()) return getState()

  if (rect.width <= 0 || rect.height <= 0) {
    // Tab closed/hidden: blank the page so it stops executing, then detach.
    blank()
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

function navigate(rawUrl: string): NavigateResult {
  const v = view
  if (!v) return { ok: false, message: 'Browser not attached' }
  const s = sanitizeNavigateUrl(rawUrl)
  if (!s.ok) return { ok: false, message: s.message }
  approvedUrls.add(s.url)
  if (approvedUrls.size > 16) {
    const first = approvedUrls.values().next().value
    if (first !== undefined) approvedUrls.delete(first)
  }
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

function blank(): void {
  const wc = view?.webContents
  if (!wc || wc.isDestroyed()) return
  approvedUrls = new Set(['about:blank'])
  void wc.loadURL('about:blank').catch(() => undefined)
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
  setGetWindow,
  setReveal,
  ensureAttached,
  reveal,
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
