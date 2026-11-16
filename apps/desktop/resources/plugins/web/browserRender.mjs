// web/browserRender.mjs — the pack's ONE host-only capability.
//
// web.fetch normally runs in the private MCP child process. When a site blocks
// plain HTTPS requests (403/429/5xx or a challenge page) the old implementation
// loaded the page in a hidden Electron BrowserWindow. A plain node child cannot
// create a BrowserWindow, so the child asks the adapter (backend.js, which runs
// in the host main process) for a rendered DOM and the adapter calls this file.
//
// This is deliberately NOT a generic trampoline: it performs exactly one
// operation — render one already-vetted HTTPS URL in an isolated, permission-less
// session — and returns HTML. It re-runs the SAME SSRF guard before loading and
// on every redirect, so a host-side render can never become an SSRF bypass the
// child's guard would have rejected.
//
// Everything here is Electron-only: `electron` is injected through the host
// bridge's allowlisted require port (`bridge.require('electron')`), never
// imported at module scope, so the file stays importable in plain node.
import { assertSafeUrl, assertResolvedIp } from './webCore.mjs'

const MAX_CONCURRENT = 2
const MAX_DOM_HTML = 8 * 1024 * 1024

let active = 0
const waiters = []
let sharedSession = null

async function acquire() {
  if (active < MAX_CONCURRENT) {
    active++
    return
  }
  await new Promise((resolve) => waiters.push(resolve))
  active++
}

function release() {
  active--
  waiters.shift()?.()
}

/**
 * One dedicated partition shared by every render: no cookies from the user's
 * normal browsing, no permission grants, and every request (initial + any
 * subresource/redirect) re-checked by the same SSRF guard.
 */
function getSharedSession(session, options = {}) {
  if (!sharedSession) {
    sharedSession = session.fromPartition('fatiao-browser-fetch')
    sharedSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    sharedSession.webRequest.onBeforeRequest((details, callback) => {
      // Same guard as the child: a permission-less, cookie-less session that
      // cannot be pointed at a private address even via a subresource.
      const safe = assertSafeUrl(details.url, options)
      callback(safe.ok ? {} : { cancel: true })
    })
  }
  return sharedSession
}

/**
 * Render `rawUrl` in a hidden window and return `{ html, finalUrl }`.
 * Throws a `{message, fatiaoCode}` envelope exactly like the executor does, so
 * the child's catch path is unchanged.
 */
export async function renderWithBrowser({ url: rawUrl, timeoutMs = 30_000 } = {}, deps = {}) {
  const require = deps.require
  if (typeof require !== 'function') {
    throw { message: 'hidden browser render needs the host Electron port', fatiaoCode: 'E_FETCH_NETWORK' }
  }
  // The renderer obeys the same guard as the child: the loopback seam is the
  // test-only option the selfcheck passes, and it is off for the host.
  const options = { allowLoopback: deps.allowLoopback === true }
  const safe = assertSafeUrl(rawUrl, options)
  if (!safe.ok) throw { message: safe.message, fatiaoCode: safe.fatiaoCode }
  const dnsOk = await assertResolvedIp(safe.url.hostname, options)
  if (!dnsOk.ok) throw dnsOk

  const { BrowserWindow, session } = await require('electron')
  const ses = getSharedSession(session, options)
  await acquire()
  let win = null
  try {
    win = new BrowserWindow({
      show: false,
      width: 1024,
      height: 768,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        javascript: true,
        images: false,
        session: ses,
      },
    })
    const wc = win.webContents
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-redirect', (event) => {
      const s = assertSafeUrl(event.url, options)
      if (!s.ok) event.preventDefault()
    })
    const html = await new Promise((resolve, reject) => {
      let settled = false
      const fail = (e) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(e)
      }
      const timer = setTimeout(
        () =>
          fail({
            message: `Browser fetch timed out after ${timeoutMs}ms`,
            fatiaoCode: 'E_FETCH_TIMEOUT',
          }),
        timeoutMs,
      )
      wc.once('did-finish-load', () => {
        wc
          .executeJavaScript('document.documentElement.outerHTML', true)
          .then((raw) => {
            const h = String(raw ?? '')
            if (h.length > MAX_DOM_HTML) {
              fail({ message: `Rendered DOM exceeds ${MAX_DOM_HTML} bytes`, fatiaoCode: 'E_FETCH_TOO_LARGE' })
              return
            }
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(h)
          })
          .catch((e) => fail(e instanceof Error ? e : new Error(String(e))))
      })
      wc.once('did-fail-load', (_e, code, desc) => {
        if (code === -3) return
        fail({ message: `Page load failed: ${desc} (${code})`, fatiaoCode: 'E_FETCH_NETWORK' })
      })
      void win?.loadURL(rawUrl).catch((e) => fail(e instanceof Error ? e : new Error(String(e))))
    })
    return { html, finalUrl: wc.getURL() || rawUrl }
  } finally {
    release()
    if (win && !win.isDestroyed()) win.destroy()
  }
}
