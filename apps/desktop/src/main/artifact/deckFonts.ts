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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
 * GET through Electron when we are in the app: main-process `fetch` (undici) ignores the system proxy,
 * while a deck rendered in a Chromium window never had that problem. Falls back to global fetch.
 */
async function httpGet(url: string, ua: string, timeoutMs: number): Promise<Response | null> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    try {
      const electron = await import('electron')
      const netFetch = (electron as { net?: { fetch?: (u: string, o: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response> } }).net?.fetch
      if (netFetch) return await netFetch(url, { headers: { 'User-Agent': ua }, signal: ctl.signal })
    } catch { /* not electron (selfcheck / plain node) */ }
    return await fetch(url, { headers: { 'User-Agent': ua }, signal: ctl.signal })
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function fetchText(url: string, ua: string, timeoutMs: number, deadline: number): Promise<string | null> {
  if (Date.now() > deadline) return null
  const key = 'text ' + ua + ' ' + url
  const dir = await fontCacheDir()
  const file = dir ? cachePath('css', key, dir) : ''
  if (file && existsSync(file)) {
    try { return readFileSync(file, 'utf8') } catch { /* refetch below */ }
  }
  const res = await httpGet(url, ua, timeoutMs)
  if (!res || !res.ok) return null
  try {
    const text = await res.text()
    if (file) { try { writeFileSync(file, text) } catch { /* best effort */ } }
    return text
  } catch {
    return null
  }
}

async function fetchBytes(url: string, ua: string, timeoutMs: number, deadline: number): Promise<Buffer | null> {
  if (Date.now() > deadline) return null
  const key = 'bin ' + ua + ' ' + url
  const dir = await fontCacheDir()
  const file = dir ? cachePath('bin', key, dir) : ''
  if (file && existsSync(file)) {
    try { return readFileSync(file) } catch { /* refetch below */ }
  }
  const res = await httpGet(url, ua, timeoutMs)
  if (!res || !res.ok) return null
  try {
    const bytes = Buffer.from(await res.arrayBuffer())
    if (file) { try { writeFileSync(file, bytes) } catch { /* best effort */ } }
    return bytes
  } catch {
    return null
  }
}

/** Remote stylesheet urls the deck pulls in (any https host; decks ship Google Fonts, nothing depends on that). */
export function deckWebfontUrls(html: string): string[] {
  const urls = new Set<string>()
  for (const m of html.matchAll(/@import\s+(?:url\(\s*)?['"]?(https:\/\/[^'")\s;]+)['"]?\s*\)?/gi)) urls.add(m[1])
  return [...urls]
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
  const urls = deckWebfontUrls(html)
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
  for (const cssUrl of urls) {
    const css = await fetchText(cssUrl, ua, timeoutMs, deadline)
    if (!css) continue
    const wanted = parseFontFaces(css, used).filter((face) => {
      const key = face.family + '|' + face.weight + '|' + face.style + '|' + face.url
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    const fetched = await mapLimited(wanted, 6, async (face) => ({ face, bytes: await fetchBytes(face.url, ua, timeoutMs, deadline) }))
    for (const { face, bytes } of fetched) {
      if (!bytes || bytes.length < 512 || bytes.length > maxFaceBytes) continue
      const woff2 = /woff2/.test(face.url) || bytes.subarray(0, 4).toString('latin1') === 'wOF2'
      const mime = woff2 ? 'font/woff2' : bytes.subarray(0, 4).toString('latin1') === 'OTTO' ? 'font/otf' : 'font/ttf'
      faces.push({ family: face.family, style: face.style, weight: face.weight, src: `data:${mime};base64,${bytes.toString('base64')}`, bytes, woff2 })
    }
  }
  if (faces.length === 0) return null
  const css = faces
    .map((f) => `@font-face{font-family:'${f.family}';font-style:${f.style};font-weight:${f.weight};font-display:block;src:url(${f.src}) format('${f.woff2 ? 'woff2' : 'truetype'}')}`)
    .join('\n')
  return { css, faces }
}

/** Replace the deck's remote `@import`s with the inlined `@font-face` rules. */
export function inlineWebfonts(html: string, assets: DeckFontAssets | null): string {
  if (!assets || !assets.css) return html
  const stripped = html.replace(/@import\s+(?:url\(\s*)?['"]?(https:\/\/[^'")\s;]+)['"]?\s*\)?\s*;/gi, '')
  const tag = `<style data-fatiao-webfonts>${assets.css}</style>`
  return /<\/head>/i.test(stripped) ? stripped.replace(/<\/head>/i, `${tag}</head>`) : `${tag}${stripped}`
}

/** Families that actually got embedded (case-insensitive) - pptx should name these, not a substitute. */
export function embeddedFamilies(assets: DeckFontAssets | null): Set<string> {
  const set = new Set<string>()
  for (const f of assets?.faces ?? []) set.add(f.family.toLowerCase())
  return set
}

/** Raw font programs for pptx embedding: TTF-family bytes only, largest last so a cap can drop them. */
export function embeddableFaces(assets: DeckFontAssets | null): { family: string; bytes: Buffer; weight: string; style: string }[] {
  return (assets?.faces ?? [])
    .filter((f) => !f.woff2)
    .map((f) => ({ family: f.family, bytes: f.bytes, weight: f.weight, style: f.style }))
        .sort((a, b) => a.bytes.length - b.bytes.length)
}
