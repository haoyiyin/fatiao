
import type { DeckModel, FontInventory } from '@fatiao/shared'
import { missingFonts } from '@fatiao/shared'

/** Optional stage timing (FATIAO_DECK_TIMING=<file>): export speed regressions are invisible otherwise. */
function stageTiming(stage: string, ms: number, extra?: Record<string, unknown>): void {
  const file = process.env.FATIAO_DECK_TIMING
  if (!file) return
  try { appendFileSync(file, JSON.stringify({ stage, ms, ...(extra ?? {}) }) + '\n') } catch { /* best effort */ }
}

/**
 * Fetch the webfonts a deck declares (`@import` / `@font-face`) so exports can actually carry them.
 *
 * A deck built from html-ppt names webfonts (Inter, Noto Sans SC, Playfair Display, JetBrains Mono)
 * loaded from Google Fonts. The export windows load a local temp file, so a remote `@import` only
 * resolves if the network is up AND the print step happens after the fetch finished. Measured on a real
 * deck: Inter / Noto / Playfair / JetBrains had 0 hits in the produced PDF and PPTX, which fell back to
 * Segoe UI + Microsoft YaHei — exactly what the user reports as "fonts lost".
 *
 * Inlining turns the CSS into `data:` URLs, which removes both the timing race and the network
 * dependency at print time. CJK families are filtered by `unicode-range` against the deck text:
 * Noto Sans SC in full is 21 MB, while the subsets a real deck needs are tens of KB each.
 *
 * Everything here is best effort under a hard budget: a throttled font CDN must degrade the export to
 * system fonts, never hang it (measured: an unbounded burst hit rate limiting and a hanging export).
 */
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

export type DeckFontFace = {
  family: string
  style: string
  weight: string
  /** data: URL ready CSS source (inlined bytes) */
  src: string
  /** raw font bytes (kept for pptx embedding, which needs a real font program) */
  bytes: Buffer
  /** true when the source was a woff2 file (pptx embedding needs ttf, so callers check this) */
  woff2: boolean
}

export type DeckFontAssets = { css: string; faces: DeckFontFace[] }

/** Old Android UA makes Google Fonts serve TTF (pptx embedding needs a font program, not woff2). */
const UA_TTF = 'Mozilla/5.0 (Linux; U; Android 2.2; en-us; Nexus One Build/FRF91) AppleWebKit/533.1 (KHTML, like Gecko) Version/4.0 Mobile Safari/533.1'
/** Modern UA keeps woff2, which is what the PDF/measure path should embed (much smaller). */
const UA_WOFF2 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
/** Total budget for the whole font step. Past this we export with whatever arrived. */
const REQUEST_BUDGET_MS = 25_000
/** A webfont CSS sheet is a few KB; anything bigger is an error page, not a stylesheet. */
const TEXT_MAX_BYTES = 2_000_000

/** Disk cache: one copy per (ua, url) makes later exports instant and stops hammering the CDN. */
let cacheDir: string | null | undefined
async function fontCacheDir(): Promise<string | null> {
  if (cacheDir !== undefined) return cacheDir
  let base = ''
  try {
    const electron = await import('electron')
    const app = (electron as { app?: { getPath?: (n: string) => string } }).app
    if (app?.getPath) base = app.getPath('userData')
  } catch { /* plain node / selfcheck */ }
  if (!base) base = join(tmpdir(), 'fatiao-font-cache')
  try {
    const dir = join(base, 'font-cache')
    mkdirSync(dir, { recursive: true })
    cacheDir = dir
  } catch {
    cacheDir = null
  }
  return cacheDir
}

function cachePath(kind: string, key: string, dir: string): string {
  return join(dir, kind + '-' + createHash('sha1').update(key).digest('hex').slice(0, 20))
}

/**
 * Everything is fetched through a hidden Chromium window, because main-process fetch hangs in this app:
 * a PDF export that fetched fonts with `net.fetch` never returned, while the renderer pulled the same
 * URL in 946ms with status 200 (undici also ignores the system proxy). One window per User-Agent, kept
 * for the whole collection and destroyed afterwards - the old user agent is what makes Google serve
 * TTF rather than woff2, so the UA has to live on the session, not on a request header.
 */
type FontWindow = { win: unknown; key: string }
const fontWindows = new Map<string, FontWindow>()

function uaKey(ua: string): string {
  return ua.includes('Android') ? 'ttf' : 'woff2'
}

async function getFontWindow(ua: string): Promise<{ webContents: { executeJavaScript: (js: string, userGesture?: boolean) => Promise<unknown> } } | null> {
  const key = uaKey(ua)
  const existing = fontWindows.get(key)
  if (existing && !(existing.win as { isDestroyed?: () => boolean }).isDestroyed?.()) {
    return existing.win as { webContents: { executeJavaScript: (js: string, userGesture?: boolean) => Promise<unknown> } }
  }
  try {
    const electron = await import('electron')
    const { BrowserWindow, session } = electron as unknown as {
      BrowserWindow: new (o: unknown) => { webContents: { executeJavaScript: (js: string, userGesture?: boolean) => Promise<unknown> }; loadURL: (u: string) => Promise<void>; destroy: () => void; isDestroyed: () => boolean; webContents_: unknown }
      session: { fromPartition: (p: string) => { setUserAgent: (ua: string) => void } }
    }
    const partition = `fatiao-fonts-${key}:memory`
    session.fromPartition(partition).setUserAgent(ua)
    const win = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true, backgroundThrottling: false, partition },
    })
    ;(win as unknown as { webContents: { setWindowOpenHandler: (f: () => { action: string }) => void } }).webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    await win.loadURL('about:blank')
    fontWindows.set(key, { win, key })
    return win
  } catch {
    return null
  }
}

/** Body of `url` as base64, or null. Bounded by timeoutMs and never throws.
 * `maxBytes` is checked against Content-Length BEFORE the body is read: ttf mode asks Google for a
 * whole family, and a CJK family is a 10-21 MB file that base64 would blow up to 28 MB through
 * executeJavaScript - filtered later it still cost minutes (measured: pptx export 196s). */
async function getViaWindow(url: string, ua: string, timeoutMs: number, maxBytes: number): Promise<string | null> {
  const win = await getFontWindow(ua)
  if (!win) return null
  const js = `(async()=>{const u=${JSON.stringify(url)};const cap=${maxBytes};const ctl=new AbortController();const t=setTimeout(()=>ctl.abort(), ${timeoutMs});try{const r=await fetch(u,{cache:'no-store',signal:ctl.signal});if(!r.ok) return null;const cl=Number(r.headers.get('content-length')||0);if(cap>0&&cl>cap) return '';const b=await r.arrayBuffer();if(cap>0&&b.byteLength>cap) return '';const a=new Uint8Array(b);let s='';for(let i=0;i<a.length;i+=8192) s+=String.fromCharCode.apply(null,a.subarray(i,i+8192));return btoa(s)}catch{return null}finally{clearTimeout(t)}})()`
  try {
    const b64 = await Promise.race([
      win.webContents.executeJavaScript(js, true) as Promise<unknown>,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs + 2000)),
    ])
    return typeof b64 === 'string' && b64 ? b64 : null
  } catch {
    return null
  }
}

/** Drop the hidden fetch windows (called when a collection finishes). */
export function disposeFontWindows(): void {
  for (const { win } of fontWindows.values()) {
    try { (win as { destroy: () => void }).destroy() } catch { /* already gone */ }
  }
  fontWindows.clear()
}

/** Plain-node path (selfchecks): no Electron, so use global fetch. */
async function getViaFetch(url: string, ua: string, timeoutMs: number, maxBytes: number): Promise<string | null> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': ua }, signal: ctl.signal })
    if (!res.ok) return null
    const len = Number(res.headers.get('content-length') ?? 0)
    if (maxBytes > 0 && len > maxBytes) return null
    const bytes = Buffer.from(await res.arrayBuffer())
    if (maxBytes > 0 && bytes.length > maxBytes) return null
    return bytes.toString('base64')
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Main-process fetch with an explicit User-Agent. This is the only transport where the UA is a request
 * header and not a session setting, and it is what makes Google serve TTF: a hidden window turns out
 * NOT to honour its session UA in this app (measured: ttf mode still received the 38-face woff2 CSS,
 * so every Latin face was filtered out and the pptx shipped without them).
 * Bounded by AbortSignal + an outer race, so a wedged request costs one timeout, not the export.
 */
async function getViaNetFetch(url: string, ua: string, timeoutMs: number, maxBytes: number): Promise<string | null> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const electron = await import('electron')
    const netFetch = (electron as { net?: { fetch?: (u: string, o: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response> } }).net?.fetch
    if (!netFetch) return null
    const res = await Promise.race([
      netFetch(url, { headers: { 'User-Agent': ua, Accept: '*/*' }, signal: ctl.signal, cache: 'no-store' } as never),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs + 1500)),
    ])
    if (!res || !res.ok) return null
    const len = Number(res.headers.get('content-length') ?? 0)
    if (maxBytes > 0 && len > maxBytes) return null
    const bytes = Buffer.from(await res.arrayBuffer())
    if (maxBytes > 0 && bytes.length > maxBytes) return null
    return bytes.toString('base64')
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function getBase64(url: string, ua: string, timeoutMs: number, maxBytes = 0): Promise<string | null> {
  let electronPresent = false
  try {
    await import('electron')
    electronPresent = true
  } catch { /* plain node */ }
  if (!electronPresent) return getViaFetch(url, ua, timeoutMs, maxBytes)
  const viaNet = await getViaNetFetch(url, ua, timeoutMs, maxBytes)
  if (viaNet) return viaNet
  return getViaWindow(url, ua, timeoutMs, maxBytes)
}


/**
 * TTF mode asks for a TTF; woff2 in its place means the UA was not honoured. Caching that under the
 * TTF key poisons every later export (measured: a poisoned disk cache kept returning the 38-face woff2
 * CSS no matter which transport ran, so the pptx shipped without its Latin fonts).
 */
function wrongFormatForUa(ua: string, payload: Buffer | string): boolean {
  if (!ua.includes('Android')) return false
  const head = typeof payload === 'string' ? payload.slice(0, 4000) : payload.subarray(0, 4).toString('latin1')
  return typeof payload === 'string' ? /\.woff2/.test(head) : head === 'wOF2'
}

async function fetchText(url: string, ua: string, timeoutMs: number, deadline: number): Promise<string | null> {
  if (Date.now() > deadline) return null
  const key = 'text ' + ua + ' ' + url
  const dir = await fontCacheDir()
  const file = dir ? cachePath('css', key, dir) : ''
  if (file && existsSync(file)) {
    try {
      const cached = readFileSync(file, 'utf8')
      if (!wrongFormatForUa(ua, cached)) return cached
    } catch { /* refetch below */ }
  }
  const b64 = await getBase64(url, ua, timeoutMs, TEXT_MAX_BYTES)
  if (!b64) return null
  try {
    const text = Buffer.from(b64, 'base64').toString('utf8')
    if (wrongFormatForUa(ua, text)) return null
    if (file) { try { writeFileSync(file, text) } catch { /* best effort */ } }
    return text
  } catch {
    return null
  }
}

async function fetchBytes(url: string, ua: string, timeoutMs: number, deadline: number, maxBytes = 0): Promise<Buffer | null> {
  if (Date.now() > deadline) return null
  const key = 'bin ' + ua + ' ' + url
  const dir = await fontCacheDir()
  const file = dir ? cachePath('bin', key, dir) : ''
  if (file && existsSync(file)) {
    try {
      const cached = readFileSync(file)
      if (!wrongFormatForUa(ua, cached)) return cached
    } catch { /* refetch below */ }
  }
  const b64 = await getBase64(url, ua, timeoutMs, maxBytes)
  if (!b64) return null
  try {
    const bytes = Buffer.from(b64, 'base64')
    if (wrongFormatForUa(ua, bytes)) return null
    if (file) { try { writeFileSync(file, bytes) } catch { /* best effort */ } }
    return bytes
  } catch {
    return null
  }
}

/** Remote stylesheet urls the deck pulls in (any https host; decks ship Google Fonts, nothing depends on that). */
export function deckWebfontUrls(html: string): string[] {
  const urls = new Set<string>()
  const add = (...groups: (string | undefined)[]): void => {
    const url = groups.find((g) => typeof g === 'string' && g.length > 0)
    if (url) urls.add(url)
  }
  // url(...) form first - quoted or bare. The Google Fonts URL carries ';' inside wght@200;300, so
  // anything that stops at ';' truncates it and we would fetch/lay out a single weight instead of
  // the declared family. Inside parentheses every character is allowed except the closing one.
  for (const m of html.matchAll(/@import\s+url\(\s*(?:'([^']*)'|"([^"]*)"|([^)'"]*?))\s*\)/gi)) add(m[1], m[2], m[3])
  for (const m of html.matchAll(/@import\s+(?:'([^']*)'|"([^"]*)")/gi)) add(m[1], m[2])
  return [...urls].map((u) => u.trim()).filter(Boolean)
}

/** Minimal entity decode - the charset only feeds the unicode-range filter, so exactness is cheap. */
function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** Code points the deck actually renders: the whole point of the unicode-range filter. */
export function deckUsedCodePoints(html: string): Set<number> {
  const text = decodeEntities(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' '))
  const set = new Set<number>()
  for (const ch of text) set.add(ch.codePointAt(0) as number)
  return set
}

function rangeHits(range: string, points: Set<number>): boolean {
  for (const part of range.split(',')) {
    const t = part.trim().replace(/^U\+/i, '')
    if (!t) continue
    const [a, b] = t.split('-')
    const lo = parseInt(a, 16)
    const hi = b ? parseInt(b, 16) : lo
    if (!Number.isFinite(lo)) continue
    for (const cp of points) if (cp >= lo && cp <= hi) return true
  }
  return false
}

export function parseFontFaces(css: string, used: Set<number>): { family: string; style: string; weight: string; url: string }[] {
  const out: { family: string; style: string; weight: string; url: string }[] = []
  for (const block of css.matchAll(/@font-face\s*\{([\s\S]*?)\}/g)) {
    const body = block[1]
    const family = /font-family\s*:\s*['"]?([^;'"]+)['"]?/i.exec(body)?.[1]?.trim()
    const url = /url\(\s*['"]?(https?:[^'")]+)['"]?\s*\)/i.exec(body)?.[1]
    if (!family || !url) continue
    const range = /unicode-range\s*:\s*([^;}]+)/i.exec(body)?.[1] ?? ''
    if (range && used.size > 0 && !rangeHits(range, used)) continue
    out.push({
      family,
      style: /font-style\s*:\s*([^;}]+)/i.exec(body)?.[1]?.trim() ?? 'normal',
      weight: /font-weight\s*:\s*([^;}]+)/i.exec(body)?.[1]?.trim() ?? '400',
      url,
    })
  }
  return out
}

/** Run tasks with a small concurrency cap: a 38-way burst to the CDN is what got throttled. */
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

/**
 * Download the deck's webfonts as inlineable CSS (+ raw bytes for pptx embedding). Bounded by a total
 * budget: a slow or throttled host yields fewer faces and the export degrades to system fonts.
 */
export async function collectDeckWebfonts(html: string, opts?: { ttf?: boolean; timeoutMs?: number; maxFaceBytes?: number }): Promise<DeckFontAssets | null> {
  try {
    return await collectInner(html, opts)
  } finally {
    disposeFontWindows()
  }
}

async function collectInner(html: string, opts?: { ttf?: boolean; timeoutMs?: number; maxFaceBytes?: number }): Promise<DeckFontAssets | null> {
  const urls = deckWebfontUrls(html)
  const t0 = Date.now()
  if (urls.length === 0) return null
  const ua = opts?.ttf ? UA_TTF : UA_WOFF2
  const timeoutMs = opts?.timeoutMs ?? 12000
  // pptx embedding needs a real font program, and a CJK family ships as one 10-21 MB TTF: cap it and
  // the deck's CJK falls back to a system font (which is what the declared a:ea says anyway).
  const maxFaceBytes = opts?.maxFaceBytes ?? Number.POSITIVE_INFINITY
  const deadline = Date.now() + REQUEST_BUDGET_MS
  const used = deckUsedCodePoints(html)
  const faces: DeckFontFace[] = []
  const seen = new Set<string>()
  const mode = opts?.ttf ? 'ttf' : 'woff2'
  for (const rawUrl of urls) {
    // Chromium's HTTP cache happily returns the woff2 stylesheet it stored for this URL earlier, no
    // matter which UA we send now (measured: ttf mode kept receiving the 38-face woff2 CSS and every
    // Latin face was dropped). A mode marker makes the two variants distinct cache entries.
    const cssUrl = rawUrl + (rawUrl.includes('?') ? '&' : '?') + 'ft_format=' + mode
    const css = await fetchText(cssUrl, ua, timeoutMs, deadline)

    if (!css) continue
    const wanted = parseFontFaces(css, used).filter((face) => {
      const key = face.family + '|' + face.weight + '|' + face.style + '|' + face.url
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    const fetched = await mapLimited(wanted, 6, async (face) => ({ face, bytes: await fetchBytes(face.url, ua, timeoutMs, deadline, maxFaceBytes === Number.POSITIVE_INFINITY ? 0 : maxFaceBytes) }))
    for (const { face, bytes } of fetched) {
      if (!bytes || bytes.length < 512 || bytes.length > maxFaceBytes) continue
      const woff2 = /woff2/.test(face.url) || bytes.subarray(0, 4).toString('latin1') === 'wOF2'
      const mime = woff2 ? 'font/woff2' : bytes.subarray(0, 4).toString('latin1') === 'OTTO' ? 'font/otf' : 'font/ttf'
      faces.push({ family: face.family, style: face.style, weight: face.weight, src: `data:${mime};base64,${bytes.toString('base64')}`, bytes, woff2 })
    }
  }
  if (faces.length === 0) return null
  stageTiming('fonts', Date.now() - t0, { faces: faces.length, ttf: !!opts?.ttf })
  const css = faces
    .map((f) => `@font-face{font-family:'${f.family}';font-style:${f.style};font-weight:${f.weight};font-display:block;src:url(${f.src}) format('${f.woff2 ? 'woff2' : 'truetype'}')}`)
    .join('\n')
  return { css, faces }
}

/**
 * Statement at-rules, removed quote-aware. The Google Fonts URL carries semicolons inside its own
 * weight list (`family=Inter:wght@200;300;400`), so a plain `[^;]*` strip stops inside the URL,
 * leaves the tail (`400&display=swap');`) as invalid CSS, and the parser recovery eats the next
 * block: the deck's `:root` token table. Every colour then falls back to initial (black on white)
 * while the layout survives, which reads as "the theme was ignored" (measured on a 5-slide deck:
 * `--bg` empty, all text #000000, slide bg #FFFFFF). Same pattern deckCss.parseDeckStyles fixed.
 */
const STATEMENT_AT_RULE = /@(?:import|charset|namespace|use|layer)\s+(?:[^;"'{}()]|\([^)]*\)|"[^"]*"|'[^']*')*;/gi

function countCustomProps(css: string): number {
  return (css.match(/--[a-zA-Z0-9-]+\s*:/g) || []).length
}

/** Replace the deck's remote `@import`s with the inlined `@font-face` rules. */
export function inlineWebfonts(html: string, assets: DeckFontAssets | null): string {
  if (!assets || !assets.css) return html
  const tag = `<style data-fatiao-webfonts>${assets.css}</style>`
  const inject = (page: string): string =>
    /<\/head>/i.test(page) ? page.replace(/<\/head>/i, `${tag}</head>`) : `${tag}${page}`
  const stripped = html.replace(STATEMENT_AT_RULE, '')
  // Fail-safe against the class of bug above: a strip that drops author custom properties is
  // corrupting the stylesheet, so keep the @imports and only add the faces. The fonts still apply
  // (the injected @font-face rules come later in the cascade); the deck keeps its colours.
  if (countCustomProps(stripped) < countCustomProps(html)) return inject(html)
  return inject(stripped)
}

/** Families that actually got embedded (case-insensitive) - pptx should name these, not a substitute. */
export function embeddedFamilies(assets: DeckFontAssets | null): Set<string> {
  const set = new Set<string>()
  for (const f of assets?.faces ?? []) set.add(f.family.toLowerCase())
  return set
}

// ── CJK text-subset (Google Fonts `text=` param) ───────────────────────────
// Google Fonts `text=` returns a @font-face whose file contains ONLY those glyphs. With UA_TTF it
// is a ~30-150KB TTF instead of the full 21MB. We only do one URL per family (no merging) and
// stay under ~1.5MB total; otherwise we fall back to the system YaHei path.

export const CJK_FAMILY_HINTS = ['noto sans sc', 'noto serif sc', 'source han', '思源'] as const
export const SUBSET_URL_LIMIT = 1800
export const SUBSET_BUDGET_BYTES = 1_500_000

export function isCjkFamily(family: string): boolean {
  const low = family.toLowerCase()
  return CJK_FAMILY_HINTS.some((h) => low.includes(h))
}

export function encodeGoogleFamily(family: string): string {
  return encodeURIComponent(family).replace(/%20/g, '+')
}

export function buildSubsetUrl(family: string, chars: string): string {
  return `https://fonts.googleapis.com/css2?family=${encodeGoogleFamily(family)}&text=${encodeURIComponent(chars)}`
}

/** Families the deck mentions that look CJK-capable (from @import family=… and font-family declarations). */
export function deckCjkFamilies(html: string): string[] {
  const found = new Map<string, string>() // lower -> canonical
  // @import URLs: family=Name+With+Plus
  for (const u of deckWebfontUrls(html)) {
    const m = /[?&]family=([^&]+)/i.exec(u)
    if (!m) continue
    const raw = decodeURIComponent(m[1].replace(/\+/g, ' ')).split(':')[0].split('&')[0].split('wght')[0].trim()
    // Google API may encode as "Noto+Sans+SC" -> "Noto Sans SC"
    const fam = raw.replace(/\+/g, ' ').trim()
    if (fam && isCjkFamily(fam)) {
      const low = fam.toLowerCase()
      if (!found.has(low)) found.set(low, fam)
    }
  }
  // font-family declarations anywhere in the html/css
  for (const m of html.matchAll(/font-family\s*:\s*([^;}\n]+)/gi)) {
    for (const part of m[1].split(',')) {
      const fam = part.trim().replace(/^['"]|['"]$/g, '').trim()
      if (fam && isCjkFamily(fam)) {
        const low = fam.toLowerCase()
        if (!found.has(low)) found.set(low, fam)
      }
    }
  }
  // bare mention fallback (e.g. family not yet in a declaration but named in deck)
  const lowHtml = html.toLowerCase()
  for (const hint of CJK_FAMILY_HINTS) {
    if (!lowHtml.includes(hint)) continue
    // map hint to a canonical Google family (best guess for bare mentions)
    let canonical = ''
    if (hint === 'noto sans sc') canonical = 'Noto Sans SC'
    else if (hint === 'noto serif sc') canonical = 'Noto Serif SC'
    else if (hint === 'source han') {
      // pick Source Han Sans SC as representative; if html mentions serif keep serif
      canonical = lowHtml.includes('serif') ? 'Source Han Serif SC' : 'Source Han Sans SC'
    } else if (hint === '思源') canonical = lowHtml.includes('serif') ? 'Source Han Serif SC' : 'Source Han Sans SC'
    if (canonical) {
      const low = canonical.toLowerCase()
      if (!found.has(low)) found.set(low, canonical)
    }
  }
  return [...found.values()]
}

/** Unique characters in deck order (deduped, entities decoded, tags stripped). */
export function deckSubsetChars(html: string): string {
  const text = decodeEntities(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' '))
  const seen = new Set<string>()
  let out = ''
  for (const ch of text) {
    if (ch.trim() === '') continue // skip whitespace to keep URL short; space glyph already in every font
    if (seen.has(ch)) continue
    seen.add(ch)
    out += ch
  }
  return out
}

/** Chunk chars so each subset URL stays <= limit (measured after encode). Pure, no I/O. */
export function chunkSubsetChars(chars: string, family: string, limit = SUBSET_URL_LIMIT): string[] {
  const prefix = `https://fonts.googleapis.com/css2?family=${encodeGoogleFamily(family)}&text=`
  const budget = limit - prefix.length
  if (budget <= 0) return []
  const chunks: string[] = []
  let cur = ''
  let curEncLen = 0
  for (const ch of chars) {
    const enc = encodeURIComponent(ch).length
    // +0 for first char in chunk, otherwise enc length
    if (cur && curEncLen + enc > budget) {
      chunks.push(cur)
      cur = ch
      curEncLen = enc
    } else {
      cur += ch
      curEncLen += enc
    }
    // single char alone exceeds budget (very unlikely; 12 bytes max per char)
    if (curEncLen > budget) {
      // split unavoidable — emit as its own chunk (will still exceed, caller will treat as overflow)
      chunks.push(cur)
      cur = ''
      curEncLen = 0
    }
  }
  if (cur) chunks.push(cur)
  return chunks
}

export type SubsetFace = { family: string; bytes: Buffer; weight: string; style: string }
export type SubsetResult = { faces: SubsetFace[]; note: string; chars: string; families: string[] }

/**
 * Fetch one TTF subset per CJK family named by the deck. Only succeeds when the ENTIRE
 * unique-char set fits in a single `text=` URL (<=~1800 chars) and total bytes stay under
 * SUBSET_BUDGET_BYTES. Otherwise returns null (fallback to YaHei).
 */
export async function collectDeckSubsetFonts(html: string, opts?: { timeoutMs?: number }): Promise<SubsetResult | null> {
  const families = deckCjkFamilies(html)
  if (families.length === 0) return null
  const chars = deckSubsetChars(html)
  if (!chars) return null
  const timeoutMs = opts?.timeoutMs ?? 12000
  const deadline = Date.now() + REQUEST_BUDGET_MS
  const faces: SubsetFace[] = []
  let total = 0
  for (const family of families) {
    const url = buildSubsetUrl(family, chars)
    if (url.length > SUBSET_URL_LIMIT) {
      // spec: only when whole set fits in a single URL; no multi-chunk merging
      continue
    }
    const css = await fetchText(url, UA_TTF, timeoutMs, deadline)
    if (!css) continue
    // css contains one @font-face with the subset url
    const used = new Set<number>()
    for (const ch of chars) used.add(ch.codePointAt(0) as number)
    const wanted = parseFontFaces(css, used)
    // Google's subset css normally has no unicode-range, or a range matching the subset
    const candidates = wanted.length ? wanted : (() => {
      const m = /url\(\s*['"]?(https?:[^'\")]+)['"]?\s*\)/i.exec(css)
      return m ? [{ family, style: 'normal', weight: '400', url: m[1] } as const] : []
    })()
    let got: Buffer | null = null
    for (const c of candidates) {
      got = await fetchBytes((c as { url: string }).url, UA_TTF, timeoutMs, deadline, SUBSET_BUDGET_BYTES)
      if (got) break
    }
    if (!got || got.length < 512) continue
    if (got.length > SUBSET_BUDGET_BYTES) continue
    if (total + got.length > SUBSET_BUDGET_BYTES) continue
    total += got.length
    faces.push({ family, bytes: got, weight: '400', style: 'normal' })
  }
  if (faces.length === 0) return null
  const note = `CJK subset: ${faces.length} face(s), ${chars.length} unique chars, ${total} bytes, families: ${families.join(', ')} (single-URL only, budget ${SUBSET_BUDGET_BYTES})`
  return { faces, note, chars, families }
}

// ── declared-font diagnostics (P0-A4) ─────────────────────────────────────────────────────────
// A deck's latin/ea/cs are DECLARED typefaces; the viewer may not have them. These helpers collect
// the declarations and run them through the shared missingFonts against an INJECTED inventory, so
// the production caller can feed document.fonts.check()/queryLocalFonts() (renderer) or the render
// engine's font list (once wired) without this module knowing anything about the host.

/** Unique declared typefaces across a deck's blocks and runs, in encounter order (case-insensitive). */
export function declaredFamiliesOfDeck(model: DeckModel | null | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (f: unknown): void => {
    if (typeof f !== 'string') return
    const v = f.trim()
    if (!v) return
    const k = v.toLowerCase()
    if (seen.has(k)) return
    seen.add(k)
    out.push(v)
  }
  for (const slide of model?.slides ?? []) {
    for (const block of slide?.blocks ?? []) {
      add(block.latin)
      add(block.ea)
      add(block.cs)
      for (const para of block.paras ?? []) {
        for (const run of para.runs ?? []) {
          add(run.latin)
          add(run.ea)
          add(run.cs)
        }
      }
    }
  }
  return out
}

/** Declared deck families the inventory does not cover (aliases/substitutes resolve, see missingFonts). */
export function missingDeckFonts(model: DeckModel | null | undefined, inventory: FontInventory): string[] {
  return missingFonts(declaredFamiliesOfDeck(model), inventory)
}

