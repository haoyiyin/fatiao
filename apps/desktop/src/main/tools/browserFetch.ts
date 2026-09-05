import { BrowserWindow, session, type Session } from 'electron'
import { FatiaoErrorCode } from '@fatiao/shared'
import { assertSafeUrl, assertResolvedIp } from './urlGuard'

/**
 * Anti-bot fallback for web.fetch: load the page in a hidden Electron
 * BrowserWindow. Chromium ships real browser TLS fingerprints + JS rendering,
 * which beats curl-impersonate/Playwright here — zero extra dependencies.
 *
 * Security: SSRF enforced synchronously on every main/sub frame request via
 * session.webRequest + will-redirect (https-only, no private IP literals).
 * will-redirect additionally performs async DNS re-check via assertResolvedIp
 * (wc.stop() + fail(SSRF) on private IP); ponytail: redirect already started
 * in sync phase — best-effort stop() semantics (same pattern the tab pool uses
 * for post-load aborts), tiny race window remains.
 */

const MAX_CONCURRENT = 2
const MAX_DOM_HTML = 8 * 1024 * 1024 // cap before markdown conversion

let active = 0
let waiters: Array<() => void> = []
let sharedSession: Session | null = null
// Separate Electron session from the tab pool: ephemeral fetch session (no
// persisted cookies), distinct partition name. DO NOT change value.
const BROWSER_FETCH_PARTITION = 'fatiao-browser-fetch'

async function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT) {
    active++
    return
  }
  await new Promise<void>((r) => waiters.push(r))
  active++
}

function release(): void {
  active--
  waiters.shift()?.()
}

function getSharedSession(): Session {
  if (!sharedSession) {
    sharedSession = session.fromPartition(BROWSER_FETCH_PARTITION)
    // Reject every permission prompt (geolocation, notifications, …)
    sharedSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    // Block non-https / private-IP requests anywhere in the page (frames, assets, XHR)
    sharedSession.webRequest.onBeforeRequest((details, callback) => {
      const safe = assertSafeUrl(details.url)
      callback(safe.ok ? {} : { cancel: true })
    })
  }
  return sharedSession
}

export type BrowserFetchResult = { html: string; finalUrl: string }

/** Load `rawUrl` in a hidden BrowserWindow and return rendered DOM HTML. */
export async function fetchWithBrowser(rawUrl: string, timeoutMs: number): Promise<BrowserFetchResult> {
  const safe = assertSafeUrl(rawUrl)
  if (!safe.ok) throw { message: safe.message, fatiaoCode: safe.fatiaoCode }

  const ses = getSharedSession()
  await acquire()
  let win: BrowserWindow | null = null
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
        images: false, // markdown extraction doesn't need pixels
      },
    })
    const wc = win.webContents
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    const html = await new Promise<string>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout>
      const fail = (e: unknown): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(e)
      }
      // Reject any navigation away from a safe https URL (redirects too);
      // async DNS re-check on pass (IP literals skipped inside assertResolvedIp)
      wc.on('will-redirect', (event) => {
        const s = assertSafeUrl(event.url)
        if (!s.ok) {
          event.preventDefault()
          return
        }
        let hostname: string
        try {
          hostname = new URL(event.url).hostname
        } catch {
          return
        }
        void assertResolvedIp(hostname).then((r) => {
          if (!r.ok) {
            try {
              wc.stop()
            } catch {}
            fail({ message: r.message, fatiaoCode: FatiaoErrorCode.FETCH_SSRF })
          }
        })
      })
      timer = setTimeout(
        () => fail({ message: `Browser fetch timed out after ${timeoutMs}ms`, fatiaoCode: FatiaoErrorCode.FETCH_TIMEOUT }),
        timeoutMs,
      )
      wc.once('did-finish-load', () => {
        wc.executeJavaScript('document.documentElement.outerHTML', true)
          .then((raw) => {
            const html = String(raw ?? '')
            if (html.length > MAX_DOM_HTML) {
              fail({ message: `Rendered DOM exceeds ${MAX_DOM_HTML} bytes`, fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE })
              return
            }
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(html)
          })
          .catch((e: unknown) => fail(e instanceof Error ? e : new Error(String(e))))
      })
      wc.once('did-fail-load', (_e, code, desc) => {
        // ERR_ABORTED follows any navigation we cancelled — not a real failure
        if (code === -3) return
        fail({ message: `Page load failed: ${desc} (${code})`, fatiaoCode: FatiaoErrorCode.FETCH_NETWORK })
      })
      void win?.loadURL(rawUrl).catch((e: unknown) => fail(e instanceof Error ? e : new Error(String(e))))
    })

    return { html, finalUrl: wc.getURL() }
  } finally {
    release()
    if (win && !win.isDestroyed()) win.destroy()
  }
}
