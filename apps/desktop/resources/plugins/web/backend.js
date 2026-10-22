// web/backend.js — pack backend for the web family (S2 pilot).
//
// Plain ESM. Reimplements the host webTools executors (web.fetch / web.search)
// so the family layer can overlay pack handlers over host executors. Loaded by
// pluginRuntime.loadPackBackend via pathToFileURL import; the host bridge
// forwards registerTool('web.fetch'|'web.search', fn) handlers.
//
// Libs are pulled via dynamic import (same as the host) and resolve from the
// workspace root node_modules; packs ship no node_modules of their own.
// Pure-JS helpers (SSRF guard, cookie jar, UA pool, search engines, hidden
// browser fallback) are inlined. Error codes mirror @fatiao/shared exactly.

import * as dns from 'node:dns'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Host require port (S2b). Captured at register() time from bridge.require so
// lib imports resolve from the HOST app root (packaged packs have no node_modules
// of their own). Bare dynamic imports are replaced everywhere below.
let hostRequire = null

const FatiaoErrorCode = {
  FETCH_NETWORK: 'E_FETCH_NETWORK',
  FETCH_SSRF: 'E_FETCH_SSRF',
  FETCH_TIMEOUT: 'E_FETCH_TIMEOUT',
  FETCH_TOO_LARGE: 'E_FETCH_TOO_LARGE',
  FETCH_BAD_URL: 'E_FETCH_BAD_URL',
  FETCH_EMPTY: 'E_FETCH_EMPTY',
  SEARCH_PROVIDER: 'E_SEARCH_PROVIDER',
  SEARCH_RATE_LIMIT: 'E_SEARCH_RATE_LIMIT',
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 // 2 MB
const DEFAULT_TIMEOUT_MS = 30_000 // 30 s
const MAX_REDIRECTS = 10
const MAX_CHUNK_WAIT_MS = 60_000 // 60 s total body read
const MAX_ATTEMPTS = 3
const EMPTY_CONTENT_MESSAGE = '抓取成功但正文为空：可能是反爬拦截、登录墙或纯 JS 页面。不要凭记忆补数字——换 URL、改用 web.search，或明确告诉用户数据未取到。'

function contentIsEmpty(markdown) {
  return typeof markdown !== 'string' || markdown.replace(/[\s\u00a0\u200b]+/g, '') === ''
}

// ── Network-failure copy ──
//
// A dropped connection used to reach the tool result as the bare transport
// string — measured: `fetch failed` (undici's wrapper, with the real reason in
// `cause.code`), `terminated`, `net::ERR_INTERNET_DISCONNECTED`. The model then
// reported that literal to the user, which names neither the host that failed nor
// anything to act on. So the envelope below always carries the request host plus
// the cause code, and the sentence itself lives in the pack's locales.json (the
// host validates that file and the UI already reads it).
//
// The backend half of a pack is loaded in the Electron main process, where no
// locale is injected into service args (see pluginRuntime/hostBridge), so the
// pack resolves the UI locale the same way the host does: `<dataRoot>/ui-locale`
// first, then FATIAO_UI_LOCALE, then zh. This mirrors agent-phone/i18n.js.

let packCopyTable = null
function packCopy() {
  if (packCopyTable) return packCopyTable
  try {
    packCopyTable = JSON.parse(readFileSync(new URL('./locales.json', import.meta.url), 'utf-8'))
  } catch {
    // Unreadable catalogue must not take the whole pack down; the caller falls
    // back to the key, which is never shown because lookup() is tried first.
    packCopyTable = {}
  }
  return packCopyTable
}

/** Map any locale tag onto the two tables this pack ships (zh*, else en). */
export function normalizePackLocale(locale) {
  const s = String(locale ?? '').trim()
  if (!s) return null
  return /^zh/i.test(s) ? 'zh' : 'en'
}

/** The UI locale in force, resolved the way the host resolves it. */
export function resolvePackLocale() {
  const root = (process.env.FATIAO_DATA_ROOT || '').trim()
  if (root) {
    try {
      const fromFile = readFileSync(join(root, 'ui-locale'), 'utf-8').trim()
      if (fromFile) return normalizePackLocale(fromFile) ?? 'zh'
    } catch {
      /* file missing / unreadable → env → default */
    }
  }
  return normalizePackLocale(process.env.FATIAO_UI_LOCALE) ?? 'zh'
}

/**
 * One catalogue entry, with `{name}` placeholders substituted. Falls back to the
 * zh table (both ship the key), then to the key itself.
 */
export function packCopyText(key, params, locale) {
  const lang = normalizePackLocale(locale) ?? 'zh'
  const table = packCopy()
  let s = table[lang]?.[key] ?? table.zh?.[key] ?? table.en?.[key] ?? key
  if (params) {
    for (const name of Object.keys(params)) s = s.split('{' + name + '}').join(String(params[name]))
  }
  return s
}

/** Request host, for the failure sentence. Never throws. */
export function requestHost(url) {
  try {
    const u = typeof url === 'string' ? new URL(url) : url
    if (u && typeof u.host === 'string' && u.host) return u.host
  } catch {
    /* fall through */
  }
  return typeof url === 'string' && url ? url : 'unknown host'
}

/**
 * The short token that names the cause: undici/net code, else the error name.
 *
 * undici wraps every connection error in `TypeError: fetch failed` and puts the
 * real reason one level down in `cause.code` (measured: ECONNREFUSED, ENOTFOUND,
 * UND_ERR_CONNECT_TIMEOUT), so `err.message` alone is always the least useful
 * field. Only a short identifier is accepted — an arbitrary string here would
 * smuggle raw upstream text back into the sentence.
 */
export function causeCodeOf(err) {
  const pick = (v) => {
    const s = typeof v === 'string' ? v.trim() : ''
    return s && /^[A-Za-z0-9_.-]{1,40}$/.test(s) ? s : ''
  }
  const fromCause = pick(err?.cause?.code) || pick(err?.cause?.name)
  if (fromCause) return fromCause
  const fromErr = pick(err?.code) || pick(err?.name)
  if (fromErr) return fromErr
  return 'UNKNOWN'
}

/**
 * The `{ok:false, message, fatiaoCode}` envelope body for a failed web.fetch.
 *
 * `kind` separates the two codes the caller already distinguishes: a request we
 * aborted ourselves on our own timeout is E_FETCH_TIMEOUT, anything else that
 * never got a response is E_FETCH_NETWORK. Both keep the host and cause code in
 * the sentence so the model can tell the user which site failed and why.
 */
export function describeFetchFailure(err, url, { locale = resolvePackLocale(), kind = 'network' } = {}) {
  const host = requestHost(url)
  const code = causeCodeOf(err)
  const timeout = kind === 'timeout'
  return {
    message: packCopyText(timeout ? 'fetchTimeout' : 'fetchFailed', { host, code }, locale),
    fatiaoCode: timeout ? FatiaoErrorCode.FETCH_TIMEOUT : FatiaoErrorCode.FETCH_NETWORK,
  }
}

export function classifyFetchBodyError(status, statusText, markdown, isChallenge = false) {
  if (status >= 400 && !isChallenge) return { message: `HTTP ${status} ${statusText}`.trim(), fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
  if (contentIsEmpty(markdown)) return { message: EMPTY_CONTENT_MESSAGE, fatiaoCode: FatiaoErrorCode.FETCH_EMPTY }
  return null
}

// ── URL guard: SSRF + DNS-rebind (port of tools/urlGuard.ts) ──

const IPV4_PRIVATE_CIDRS = [
  { prefix: 0x0a000000, mask: 0xff000000 }, // 10.0.0.0/8
  { prefix: 0xac100000, mask: 0xfff00000 }, // 172.16.0.0/12
  { prefix: 0xc0a80000, mask: 0xffff0000 }, // 192.168.0.0/16
  { prefix: 0x7f000000, mask: 0xff000000 }, // 127.0.0.0/8
  { prefix: 0xa9fe0000, mask: 0xffff0000 }, // 169.254.0.0/16
]

function ipv4ToNumber(ip) {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    const v = parseInt(p, 10)
    if (Number.isNaN(v) || v < 0 || v > 255) return null
    n = (n << 8) | v
  }
  return n >>> 0
}

function isPrivateIPv4(ip) {
  const n = ipv4ToNumber(ip)
  if (n === null) return false
  if (((n & 0xff000000) >>> 0) === 0) return true
  for (const cidr of IPV4_PRIVATE_CIDRS) {
    if (((n & cidr.mask) >>> 0) === cidr.prefix) return true
  }
  return false
}

function embeddedV4FromIpv6(ip) {
  const lower = ip.toLowerCase()
  const idx = lower.lastIndexOf('ffff:')
  if (idx < 0) return null
  let tail = lower.slice(idx + 5)
  if (tail.startsWith('0:')) tail = tail.slice(2)
  if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) return tail
  const parts = tail.split(':')
  if (parts.length === 2 && /^[0-9a-f]{1,4}$/.test(parts[0]) && /^[0-9a-f]{1,4}$/.test(parts[1])) {
    const n = ((parseInt(parts[0], 16) << 16) | parseInt(parts[1], 16)) >>> 0
    return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`
  }
  return null
}

function isPrivateIPv6(ip) {
  if (ip === '::') return true
  const mapped = embeddedV4FromIpv6(ip)
  if (mapped) return isPrivateIPv4(mapped)
  if (ip === '::1') return true
  if (/^fc/i.test(ip)) return true
  if (/^fd/i.test(ip)) return true
  if (/^fe[89ab]/i.test(ip)) return true
  return false
}

function isPrivateIp(ip) {
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
  if (mapped) return isPrivateIPv4(mapped[1])
  if (ip.includes('.')) return isPrivateIPv4(ip)
  return isPrivateIPv6(ip)
}

function assertSafeUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, message: `Invalid URL: ${raw}`, fatiaoCode: FatiaoErrorCode.FETCH_BAD_URL }
  }
  if (url.protocol !== 'https:') {
    return { ok: false, message: `Only HTTPS URLs are allowed, got: ${url.protocol}`, fatiaoCode: FatiaoErrorCode.FETCH_SSRF }
  }
  const hostname = url.hostname
  if (!hostname) {
    return { ok: false, message: 'URL has no hostname', fatiaoCode: FatiaoErrorCode.FETCH_BAD_URL }
  }
  if (hostname.includes('.')) {
    if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
      if (isPrivateIPv4(hostname)) {
        return { ok: false, message: `URL resolves to private address: ${hostname}`, fatiaoCode: FatiaoErrorCode.FETCH_SSRF }
      }
    }
  } else if (hostname.startsWith('[') && hostname.endsWith(']')) {
    const ip = hostname.slice(1, -1)
    if (isPrivateIPv6(ip)) {
      return { ok: false, message: `URL resolves to private address: ${hostname}`, fatiaoCode: FatiaoErrorCode.FETCH_SSRF }
    }
  }
  return { ok: true, url }
}

function dnsLookup(hostname) {
  return new Promise((resolve) => {
    dns.lookup(hostname, { all: true, family: 0 }, (err, addresses) => {
      if (err || !addresses || addresses.length === 0) {
        resolve([])
        return
      }
      resolve(addresses.map((a) => a.address))
    })
  })
}

async function assertResolvedIp(hostname) {
  const isIpLiteral =
    /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || (hostname.startsWith('[') && hostname.endsWith(']'))
  if (isIpLiteral) return { ok: true }
  const ips = await dnsLookup(hostname)
  if (ips.length === 0) {
    return { ok: false, message: `DNS resolution failed for: ${hostname}`, fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
  }
  for (const ip of ips) {
    if (isPrivateIp(ip)) {
      return {
        ok: false,
        message: `Hostname ${hostname} resolved to private IP: ${ip}`,
        fatiaoCode: FatiaoErrorCode.FETCH_SSRF,
      }
    }
  }
  return { ok: true }
}

// ── Web session: header builder + in-memory cookie jar (port of webSession.ts) ──

function buildHeaders(ua) {
  return {
    'User-Agent': ua,
    'Accept': 'text/html,application/xhtml+xml,text/plain',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  }
}

class CookieJar {
  constructor() {
    this.cookies = new Map()
  }
  store(respHeaders, url) {
    const setCookies =
      typeof respHeaders.getSetCookie === 'function'
        ? respHeaders.getSetCookie()
        : [respHeaders.get('set-cookie')].filter(Boolean)
    for (const sc of setCookies) {
      const entry = this._parse(sc, url)
      if (!entry) continue
      const key = `${entry.domain}|${entry.name}|${entry.path}`
      this.cookies.delete(key)
      if (this.cookies.size >= 100) {
        const oldest = this.cookies.keys().next().value
        if (oldest !== undefined) this.cookies.delete(oldest)
      }
      this.cookies.set(key, entry)
    }
  }
  cookieHeader(url) {
    const host = url.hostname.toLowerCase()
    const pairs = []
    for (const entry of this.cookies.values()) {
      if (this._domainMatch(entry.domain, host)) {
        pairs.push(`${entry.name}=${entry.value}`)
      }
    }
    return pairs.join('; ')
  }
  _parse(setCookie, url) {
    const parts = setCookie.split(';')
    const first = parts[0]?.trim()
    if (!first) return null
    const eqIdx = first.indexOf('=')
    if (eqIdx <= 0) return null
    const name = first.slice(0, eqIdx).trim()
    const value = first.slice(eqIdx + 1).trim()
    let domain = ''
    let path = '/'
    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i].trim()
      const attrEq = attr.indexOf('=')
      if (attrEq === -1) continue
      const attrName = attr.slice(0, attrEq).trim().toLowerCase()
      const attrVal = attr.slice(attrEq + 1).trim()
      if (attrName === 'domain') domain = attrVal.replace(/^\./, '').toLowerCase()
      else if (attrName === 'path') path = attrVal || '/'
    }
    if (!domain) domain = url.hostname.toLowerCase()
    if (domain.split('.').length < 2) return null
    const host = url.hostname.toLowerCase()
    if (host !== domain && !host.endsWith('.' + domain)) return null
    return { name, value, domain, path }
  }
  _domainMatch(cookieDomain, host) {
    return host === cookieDomain || host.endsWith('.' + cookieDomain)
  }
}

const webCookieJar = new CookieJar()

// ── Browser-like UA pool (port of webSearch.ts) ──

const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
]

function pickRandomUA() {
  return UA_POOL[Math.floor(Math.random() * UA_POOL.length)]
}

// ── HTML → Markdown via readability + turndown + linkedom ──

async function htmlToMarkdown(html, baseUrl) {
  let parseHTML
  try {
    ;({ parseHTML } = await hostRequire('linkedom'))
  } catch (err) {
    throw {
      message: `HTML parser unavailable: ${err instanceof Error ? err.message : String(err)}`,
      fatiaoCode: FatiaoErrorCode.FETCH_NETWORK,
    }
  }
  const { isProbablyReaderable, Readability } = await hostRequire('@mozilla/readability')
  // CJS/ESM interop: createRequire+import() of a CJS pkg yields { default },
  // while a direct dynamic import yields the namespace — take whichever exists.
  const turndownMod = await hostRequire('turndown')
  const TurndownService = turndownMod.default ?? turndownMod

  const { document } = parseHTML(html)
  if (!document?.documentElement || !document.body) return { markdown: '', title: '' }
  const title = document.title || ''
  let content = ''
  if (isProbablyReaderable(document)) {
    const reader = new Readability(document)
    const parsed = reader.parse()
    content = parsed?.content ?? ''
  }
  if (!content) {
    content = document.body?.innerHTML ?? html
  }
  const { document: doc2 } = parseHTML(`<html><body>${content}</body></html>`)
  if (!doc2?.body && !doc2?.documentElement) return { markdown: '', title }
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
  let markdown = td.turndown(doc2.body ?? doc2.documentElement)
  markdown = markdown.replace(/\n{4,}/g, '\n\n\n').trim()
  return { markdown, title }
}

// ── Manual redirect-following fetch ──

async function fetchWithRedirects(initialUrl, maxBytes, timeoutMs, signal, ua) {
  let currentUrl = initialUrl
  let redirects = 0
  const baseHeaders = buildHeaders(ua)

  while (true) {
    const controller = new AbortController()
    const linkedSignal = AbortSignal.any([signal, controller.signal])
    const timeout = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs)

    let resp
    try {
      const headers = { ...baseHeaders }
      const cookieStr = webCookieJar.cookieHeader(currentUrl)
      if (cookieStr) headers['Cookie'] = cookieStr
      resp = await fetch(currentUrl.href, { signal: linkedSignal, redirect: 'manual', headers })
    } catch (err) {
      clearTimeout(timeout)
      // Our own timeout is the only case worth naming differently: everything
      // else never got a response at all, and the envelope carries the host plus
      // the cause code so the message is actionable instead of `fetch failed`.
      const kind = linkedSignal.aborted && !signal.aborted ? 'timeout' : 'network'
      throw describeFetchFailure(err, currentUrl.href, { kind })
    }
    clearTimeout(timeout)

    webCookieJar.store(resp.headers, currentUrl)

    const location = resp.headers.get('location')
    if (
      location &&
      (resp.status === 301 || resp.status === 302 || resp.status === 303 ||
        resp.status === 307 || resp.status === 308)
    ) {
      redirects++
      if (redirects > MAX_REDIRECTS) {
        throw { message: 'Too many redirects', fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
      }
      let nextUrl
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        throw { message: `Invalid redirect location: ${location}`, fatiaoCode: FatiaoErrorCode.FETCH_BAD_URL }
      }
      const safe = assertSafeUrl(nextUrl.href)
      if (!safe.ok) throw safe
      const dnsCheck = await assertResolvedIp(nextUrl.hostname)
      if (!dnsCheck.ok) throw dnsCheck
      currentUrl = nextUrl
      continue
    }

    const contentType = resp.headers.get('content-type') ?? 'unknown'
    const reader = resp.body?.getReader()
    if (!reader) {
      return { ok: resp.ok, status: resp.status, statusText: resp.statusText, body: Buffer.alloc(0), finalUrl: currentUrl.href, contentType }
    }

    const chunks = []
    let total = 0
    const bodyTimeout = setTimeout(() => controller.abort(new Error('Body read timed out')), MAX_CHUNK_WAIT_MS)
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.length
        if (total > maxBytes) {
          reader.cancel()
          throw { message: `Response body exceeds ${maxBytes} bytes`, fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE }
        }
        chunks.push(Buffer.from(value))
      }
    } finally {
      clearTimeout(bodyTimeout)
    }

    return {
      ok: resp.ok,
      status: resp.status,
      statusText: resp.statusText,
      body: Buffer.concat(chunks),
      finalUrl: currentUrl.href,
      contentType,
    }
  }
}

function backoffMs(attempt) {
  return Math.min(300 * 2 ** attempt, 1500) + Math.random() * 200
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchWithRetry(url, maxBytes, timeoutMs, signal) {
  let lastErr = null
  let lastResult = null
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal.aborted) {
      throw { message: 'Aborted', fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
    }
    const ua = pickRandomUA()
    try {
      const result = await fetchWithRedirects(url, maxBytes, timeoutMs, signal, ua)
      if (result.ok) return result
      if (result.status === 403 || result.status === 429 || result.status >= 500) {
        lastResult = result
        if (attempt < MAX_ATTEMPTS - 1) await sleep(backoffMs(attempt))
        continue
      }
      return result
    } catch (err) {
      if (err && typeof err === 'object' && 'fatiaoCode' in err) {
        const fe = err
        if (fe.fatiaoCode === FatiaoErrorCode.FETCH_NETWORK || fe.fatiaoCode === FatiaoErrorCode.FETCH_TIMEOUT) {
          lastErr = fe
          if (attempt < MAX_ATTEMPTS - 1) await sleep(backoffMs(attempt))
          continue
        }
        throw fe
      }
      throw err
    }
  }
  if (lastResult) return lastResult
  if (lastErr) throw lastErr
  throw describeFetchFailure(null, url.href, { kind: 'network' })
}

function looksBlocked(html, status) {
  if (status === 403 || status === 429 || status >= 500) return true
  const lower = html.toLowerCase()
  return (
    lower.includes('challenge-platform') ||
    lower.includes('just a moment') ||
    lower.includes('cf-chl') ||
    lower.includes('captcha') ||
    lower.includes('access denied') ||
    lower.includes('unusual traffic') ||
    lower.includes('are you a robot')
  )
}

// ── Hidden-browser fallback (port of browserFetch.ts; Electron main process) ──

const MAX_CONCURRENT = 2
const MAX_DOM_HTML = 8 * 1024 * 1024
let active = 0
let waiters = []
let sharedSession = null

async function acquire() {
  if (active < MAX_CONCURRENT) {
    active++
    return
  }
  await new Promise((r) => waiters.push(r))
  active++
}

function release() {
  active--
  waiters.shift()?.()
}

function getSharedSession(session, assertSafeUrlLocal) {
  if (!sharedSession) {
    sharedSession = session.fromPartition('fatiao-browser-fetch')
    sharedSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    sharedSession.webRequest.onBeforeRequest((details, callback) => {
      const safe = assertSafeUrlLocal(details.url)
      callback(safe.ok ? {} : { cancel: true })
    })
  }
  return sharedSession
}

async function fetchWithBrowser(rawUrl, timeoutMs) {
  const safe = assertSafeUrl(rawUrl)
  if (!safe.ok) throw { message: safe.message, fatiaoCode: safe.fatiaoCode }

  const { BrowserWindow, session } = await hostRequire('electron')
  const ses = getSharedSession(session, assertSafeUrl)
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
      },
    })
    const wc = win.webContents
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-redirect', (event) => {
      const s = assertSafeUrl(event.url)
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
        () => fail({ message: `Browser fetch timed out after ${timeoutMs}ms`, fatiaoCode: FatiaoErrorCode.FETCH_TIMEOUT }),
        timeoutMs,
      )
      wc.once('did-finish-load', () => {
        wc.executeJavaScript('document.documentElement.outerHTML', true)
          .then((raw) => {
            const h = String(raw ?? '')
            if (h.length > MAX_DOM_HTML) {
              fail({ message: `Rendered DOM exceeds ${MAX_DOM_HTML} bytes`, fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE })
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
        fail({ message: `Page load failed: ${desc} (${code})`, fatiaoCode: FatiaoErrorCode.FETCH_NETWORK })
      })
      void win?.loadURL(rawUrl).catch((e) => fail(e instanceof Error ? e : new Error(String(e))))
    })
    return { html, finalUrl: wc.getURL() }
  } finally {
    release()
    if (win && !win.isDestroyed()) win.destroy()
  }
}

// ── web.fetch tool ──

const webFetchFn = async (args) => {
  const a = args
  const safe = assertSafeUrl(a.url)
  if (!safe.ok) return safe
  const dnsOk = await assertResolvedIp(safe.url.hostname)
  if (!dnsOk.ok) return dnsOk

  const controller = new AbortController()
  try {
    const result = await fetchWithRetry(safe.url, DEFAULT_MAX_BYTES, a.timeoutMs ?? DEFAULT_TIMEOUT_MS, controller.signal)
    const rawHtml = result.body.toString('utf-8')
    if (looksBlocked(rawHtml, result.status)) {
      const b = await fetchWithBrowser(safe.url.href, a.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      if (b.html.length > DEFAULT_MAX_BYTES) {
        return { ok: false, message: `Response body exceeds ${DEFAULT_MAX_BYTES} bytes`, fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE }
      }
      const { markdown, title } = await htmlToMarkdown(b.html, b.finalUrl)
      const bodyError = classifyFetchBodyError(200, 'OK', markdown)
      if (bodyError) return { ok: false, ...bodyError }
      return { ok: true, value: { markdown, title, url: b.finalUrl, contentType: 'text/html' } }
    }
    if (result.status >= 400) {
      return { ok: false, ...classifyFetchBodyError(result.status, result.statusText, '', true) }
    }
    const { markdown, title } = await htmlToMarkdown(rawHtml, result.finalUrl)
    const bodyError = classifyFetchBodyError(result.status, result.statusText, markdown)
    if (bodyError) return { ok: false, ...bodyError }
    return { ok: true, value: { markdown, title, url: result.finalUrl, contentType: result.contentType } }
  } catch (err) {
    if (err && typeof err === 'object' && 'fatiaoCode' in err) {
      const e = err
      return { ok: false, message: e.message, fatiaoCode: e.fatiaoCode }
    }
    // Anything that escaped the layers above without a code is by definition a
    // failure to talk to the host, so it gets the same host + cause sentence
    // rather than a bare `err.message` (measured: `fetch failed`).
    return { ok: false, ...describeFetchFailure(err, safe.url.href, { kind: 'network' }) }
  } finally {
    controller.abort()
  }
}

// ── web.search tool (port of webSearch.ts) ──

const DEFAULT_NUM_RESULTS = 5
const MAX_NUM_RESULTS = 10
const SEARCH_TIMEOUT_MS = 15_000
const MAX_SEARCH_BODY = 2 * 1024 * 1024
const RRF_K = 60

async function readCapped(resp) {
  if (!resp.body) {
    const text = await resp.text()
    if (text.length > MAX_SEARCH_BODY) {
      throw { message: 'Search response too large', fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE }
    }
    return text
  }
  const reader = resp.body.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > MAX_SEARCH_BODY) {
      reader.cancel()
      throw { message: 'Search response too large', fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE }
    }
    chunks.push(Buffer.from(value).toString('utf-8'))
  }
  return chunks.join('')
}

function isBlocked(html, status) {
  if (status === 429 || status === 403) return true
  const lower = html.toLowerCase()
  return (
    lower.includes('unusual traffic') ||
    lower.includes('anomaly') ||
    lower.includes('captcha') ||
    lower.includes('are you a robot') ||
    lower.includes('access denied')
  )
}

async function fetchHtml(url, ua) {
  const u = new URL(url)
  const headers = buildHeaders(ua)
  const cookie = webCookieJar.cookieHeader(u)
  if (cookie) headers.Cookie = cookie
  let resp
  try {
    resp = await fetch(url, { signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS), headers })
  } catch (err) {
    const kind = err instanceof DOMException && err.name === 'TimeoutError' ? 'timeout' : 'network'
    throw describeFetchFailure(err, url, { kind })
  }
  webCookieJar.store(resp.headers, u)
  const html = await readCapped(resp)
  return { html, status: resp.status }
}

function parseEngineHtml(engine, html, extract) {
  return Promise.resolve()
    .then(async () => {
      const { parseHTML } = await hostRequire('linkedom')
      const { document } = parseHTML(html)
      return extract(document)
    })
    .catch((err) => {
      throw {
        message: `${engine}: failed to parse results HTML (${err instanceof Error ? err.message : String(err)})`,
        fatiaoCode: FatiaoErrorCode.SEARCH_PROVIDER,
      }
    })
}

function decodeUddg(raw) {
  const m = raw.match(/[?&]uddg=([^&]+)/)
  if (m) {
    try {
      return decodeURIComponent(m[1])
    } catch {
      // malformed encoding — fall through to raw
    }
  }
  return raw
}

function normalizeUrl(u) {
  try {
    const x = new URL(u)
    x.hash = ''
    x.search = ''
    return x.href.replace(/\/$/, '').toLowerCase()
  } catch {
    return u
  }
}

async function searchDdgLite(query, num, ua) {
  const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}&kl=us-en`
  const { html, status } = await fetchHtml(url, ua)
  if (isBlocked(html, status)) throw { message: 'DuckDuckGo rate limit or block detected', fatiaoCode: FatiaoErrorCode.SEARCH_RATE_LIMIT, blocked: true }
  return parseEngineHtml('ddg', html, (document) => {
    const linkEls = document.querySelectorAll('a.result-link')
    const results = []
    for (let i = 0; i < linkEls.length && results.length < num; i++) {
      const link = linkEls[i]
      const href = link.getAttribute('href')
      if (!href) continue
      const title = (link.textContent ?? '').trim()
      if (!title) continue
      const snippet = (link.parentElement?.querySelector('.result-snippet')?.textContent ?? '').trim()
      results.push({ title, url: decodeUddg(href), snippet })
    }
    return results
  })
}

async function searchBing(query, num, ua) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&mkt=en-US`
  const { html, status } = await fetchHtml(url, ua)
  if (isBlocked(html, status)) throw { message: 'Bing rate limit or block detected', fatiaoCode: FatiaoErrorCode.SEARCH_RATE_LIMIT, blocked: true }
  return parseEngineHtml('bing', html, (document) => {
    const blocks = document.querySelectorAll('li.b_algo')
    const results = []
    for (let i = 0; i < blocks.length && results.length < num; i++) {
      const a = blocks[i].querySelector('h2 a')
      if (!a) continue
      const title = (a.textContent ?? '').trim()
      const href = a.getAttribute('href')
      if (!title || !href) continue
      const snippet = (blocks[i].querySelector('.b_caption p')?.textContent ?? '').trim()
      results.push({ title, url: href, snippet })
    }
    return results
  })
}

async function searchMojeek(query, num, ua) {
  const url = `https://www.mojeek.com/search?q=${encodeURIComponent(query)}&safe=0`
  const { html, status } = await fetchHtml(url, ua)
  if (isBlocked(html, status)) throw { message: 'Mojeek rate limit or block detected', fatiaoCode: FatiaoErrorCode.SEARCH_RATE_LIMIT, blocked: true }
  return parseEngineHtml('mojeek', html, (document) => {
    const items = document.querySelectorAll('ul.results-standard li, .results .result')
    const results = []
    for (let i = 0; i < items.length && results.length < num; i++) {
      const a = items[i].querySelector('a.title, h2 a.title, h2 a') ?? items[i].querySelector('a')
      if (!a) continue
      const title = (a.textContent ?? '').trim()
      const href = a.getAttribute('href')
      if (!title || !href) continue
      const snippet = (items[i].querySelector('p.s, .description')?.textContent ?? '').trim()
      results.push({ title, url: href, snippet })
    }
    return results
  })
}

async function runEngine(name, fn, query, num) {
  let ua = pickRandomUA()
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const results = await fn(query, num, ua)
      return { ok: true, results }
    } catch (err) {
      const e = err
      if (e?.blocked && attempt === 0) {
        ua = pickRandomUA()
        continue
      }
      return { ok: false, error: e }
    }
  }
  return { ok: false, error: { message: `${name} failed`, fatiaoCode: FatiaoErrorCode.SEARCH_PROVIDER } }
}

function mergeRrf(groups) {
  const scores = new Map()
  for (const { results } of groups) {
    for (const [i, r] of results.entries()) {
      const key = normalizeUrl(r.url)
      const entry = scores.get(key) ?? { score: 0, r }
      entry.score += 1 / (RRF_K + i + 1)
      scores.set(key, entry)
    }
  }
  return [...scores.values()].sort((a, b) => b.score - a.score).map((s) => s.r)
}

const webSearchFn = async (args) => {
  const a = args
  const numResults = a.numResults ?? a.num_results ?? DEFAULT_NUM_RESULTS
  const engines = [
    { name: 'ddg', fn: searchDdgLite },
    { name: 'bing', fn: searchBing },
    { name: 'mojeek', fn: searchMojeek },
  ]
  const settled = await Promise.allSettled(
    engines.map(async (e, i) => {
      const delay = i * (150 + Math.random() * 150)
      if (delay > 0) await new Promise((r) => setTimeout(r, delay))
      return runEngine(e.name, e.fn, a.query, numResults)
    }),
  )
  const good = []
  const errors = []
  for (const s of settled) {
    if (s.status === 'fulfilled' && s.value.ok && s.value.results.length > 0) good.push(s.value)
    else if (s.status === 'fulfilled' && !s.value.ok) errors.push(s.value.error)
  }
  if (good.length === 0) {
    const rateLimited = errors.length > 0 && errors.every((e) => e.fatiaoCode === FatiaoErrorCode.SEARCH_RATE_LIMIT)
    const first = errors[0]?.message ?? 'no search engine responded'
    return {
      ok: false,
      message: rateLimited ? `All search engines rate-limited or blocked (${first})` : `Search failed: ${first}`,
      fatiaoCode: rateLimited ? FatiaoErrorCode.SEARCH_RATE_LIMIT : FatiaoErrorCode.SEARCH_PROVIDER,
    }
  }
  const results = mergeRrf(good).slice(0, numResults)
  if (results.length === 0) {
    return { ok: false, message: 'Failed to parse search results from all engines', fatiaoCode: FatiaoErrorCode.SEARCH_PROVIDER }
  }
  return { ok: true, value: { query: a.query, results } }
}

// ── Registration ──

export function register(bridge) {
  hostRequire = bridge.require
  bridge.registerTool('web.fetch', webFetchFn)
  bridge.registerTool('web.search', webSearchFn)
}
