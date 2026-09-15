/**
 * PDF webfont inlining via hidden BrowserWindow.
 *
 * Main-process fetch hangs in this app (measured: export never returned while
 * renderer fetch to same URL finished in 946ms). Chromium's network stack
 * (BrowserWindow) does not have that problem, so we fetch CSS + font files
 * through a hidden window and inline them as data: URLs before printing.
 *
 * Whole step is bounded by ~20s (Promise.race) and caches bytes on disk
 * (app.getPath('userData')/font-cache) so later exports are instant.
 * On any failure we fall back to html unchanged.
 */
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { deckWebfontUrls, deckUsedCodePoints, parseFontFaces, inlineWebfonts } from './deckFonts'
import type { DeckFontAssets } from './deckFonts'

const UA_WOFF2 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
const FETCH_TIMEOUT_MS = 12000
const OUTER_BUDGET_MS = 20000

let cacheDir: string | null | undefined
async function fontCacheDir(): Promise<string | null> {
  if (cacheDir !== undefined) return cacheDir
  let base = ''
  try {
    const electron = await import('electron')
    const app = (electron as { app?: { getPath?: (n: string) => string } }).app
    if (app?.getPath) base = app.getPath('userData')
  } catch {}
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

// Fetch helpers via hidden window
async function fetchTextViaWindow(
  win: Electron.BrowserWindow,
  url: string,
  timeoutMs: number,
): Promise<string | null> {
  const js = `(async()=>{const u=${JSON.stringify(url)};const ctl=new AbortController();const t=setTimeout(()=>ctl.abort(), ${timeoutMs});try{const r=await fetch(u,{signal:ctl.signal});if(!r.ok) return null;return await r.text()}catch{return null}finally{clearTimeout(t)}})()`
  try {
    const res = (await win.webContents.executeJavaScript(js, true)) as string | null
    return typeof res === 'string' ? res : null
  } catch {
    return null
  }
}

async function fetchBytesViaWindow(
  win: Electron.BrowserWindow,
  url: string,
  timeoutMs: number,
): Promise<Buffer | null> {
  const js = `(async()=>{const u=${JSON.stringify(url)};const ctl=new AbortController();const t=setTimeout(()=>ctl.abort(), ${timeoutMs});try{const r=await fetch(u,{signal:ctl.signal});if(!r.ok) return null;const b=await r.arrayBuffer();const a=new Uint8Array(b);let s='';for(let i=0;i<a.length;i++) s+=String.fromCharCode(a[i]);return btoa(s)}catch{return null}finally{clearTimeout(t)}})()`
  try {
    const b64 = (await win.webContents.executeJavaScript(js, true)) as string | null
    if (typeof b64 !== 'string' || !b64) return null
    return Buffer.from(b64, 'base64')
  } catch {
    return null
  }
}

async function collectViaWindow(html: string, win: Electron.BrowserWindow, deadline: number): Promise<DeckFontAssets | null> {
  const urls = deckWebfontUrls(html)
  if (urls.length === 0) return null
  const used = deckUsedCodePoints(html)
  const dir = await fontCacheDir()
  const faces: DeckFontAssets['faces'] = []
  const seen = new Set<string>()
  for (const cssUrl of urls) {
    if (Date.now() > deadline) break
    let css: string | null = null
    const textKey = 'text ' + UA_WOFF2 + ' ' + cssUrl
    const textFile = dir ? cachePath('css', textKey, dir) : ''
    if (textFile && existsSync(textFile)) {
      try { css = readFileSync(textFile, 'utf8') } catch {}
    }
    if (css == null) {
      css = await fetchTextViaWindow(win, cssUrl, FETCH_TIMEOUT_MS)
      if (css && textFile) { try { writeFileSync(textFile, css) } catch {} }
    }
    if (!css) continue
    const wanted = parseFontFaces(css, used).filter((f) => {
      const k = f.family + '|' + f.weight + '|' + f.style + '|' + f.url
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    for (const face of wanted) {
      if (Date.now() > deadline) break
      const binKey = 'bin ' + UA_WOFF2 + ' ' + face.url
      const binFile = dir ? cachePath('bin', binKey, dir) : ''
      let bytes: Buffer | null = null
      if (binFile && existsSync(binFile)) {
        try { bytes = readFileSync(binFile) } catch {}
      }
      if (!bytes) {
        bytes = await fetchBytesViaWindow(win, face.url, FETCH_TIMEOUT_MS)
        if (bytes && binFile) { try { writeFileSync(binFile, bytes) } catch {} }
      }
      if (!bytes || bytes.length < 512) continue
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

async function inlineInner(html: string): Promise<string> {
  const urls = deckWebfontUrls(html)
  if (urls.length === 0) return html
  const deadline = Date.now() + OUTER_BUDGET_MS - 500
  // Fast path: all CSS+fonts already cached -> no window needed
  // Try cache-only collect first with no window (best effort instant)
  // If any miss, fall through to window
  let needWindow = false
  const dir = await fontCacheDir()
  if (dir) {
    const used = deckUsedCodePoints(html)
    outer: for (const cssUrl of urls) {
      const textKey = 'text ' + UA_WOFF2 + ' ' + cssUrl
      const textFile = cachePath('css', textKey, dir)
      let css: string | null = null
      if (existsSync(textFile)) { try { css = readFileSync(textFile, 'utf8') } catch {} }
      if (!css) { needWindow = true; break }
      const wanted = parseFontFaces(css, used)
      for (const face of wanted) {
        const binKey = 'bin ' + UA_WOFF2 + ' ' + face.url
        const binFile = cachePath('bin', binKey, dir)
        if (!existsSync(binFile)) { needWindow = true; break outer }
      }
    }
    if (!needWindow) {
      // Rebuild from cache synchronously without window
      const faces: DeckFontAssets['faces'] = []
      const seen = new Set<string>()
      for (const cssUrl of urls) {
        const textKey = 'text ' + UA_WOFF2 + ' ' + cssUrl
        const textFile = cachePath('css', textKey, dir)
        let css: string | null = null
        try { css = readFileSync(textFile, 'utf8') } catch { continue }
        if (!css) continue
        const wanted = parseFontFaces(css, used).filter((f) => {
          const k = f.family + '|' + f.weight + '|' + f.style + '|' + f.url
          if (seen.has(k)) return false
          seen.add(k)
          return true
        })
        for (const face of wanted) {
          const binKey = 'bin ' + UA_WOFF2 + ' ' + face.url
          const binFile = cachePath('bin', binKey, dir)
          let bytes: Buffer | null = null
          try { bytes = readFileSync(binFile) } catch { continue }
          if (!bytes || bytes.length < 512) continue
          const woff2 = /woff2/.test(face.url) || bytes.subarray(0, 4).toString('latin1') === 'wOF2'
          const mime = woff2 ? 'font/woff2' : bytes.subarray(0, 4).toString('latin1') === 'OTTO' ? 'font/otf' : 'font/ttf'
          faces.push({ family: face.family, style: face.style, weight: face.weight, src: `data:${mime};base64,${bytes.toString('base64')}`, bytes, woff2 })
        }
      }
      if (faces.length > 0) {
        const css2 = faces.map((f) => `@font-face{font-family:'${f.family}';font-style:${f.style};font-weight:${f.weight};font-display:block;src:url(${f.src}) format('${f.woff2 ? 'woff2' : 'truetype'}')}`).join('\n')
        return inlineWebfonts(html, { css: css2, faces })
      }
      // otherwise fall through to window
      needWindow = true
    }
  } else {
    needWindow = true
  }

  if (!needWindow) return html

  let win: Electron.BrowserWindow | null = null
  try {
    const { BrowserWindow } = await import('electron')
    win = new BrowserWindow({
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        javascript: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        partition: `fatiao-pdf-fonts:memory-${randomBytes(3).toString('hex')}`,
      },
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    await win.loadURL('about:blank')
    const assets = await collectViaWindow(html, win, deadline)
    if (!assets) return html
    return inlineWebfonts(html, assets)
  } catch {
    return html
  } finally {
    try { win?.destroy() } catch {}
  }
}

/**
 * Inline webfonts via hidden window with 20s budget. Never throws / never hangs.
 * On any failure returns html unchanged.
 */
export async function inlinePdfWebfonts(html: string): Promise<string> {
  if (!deckWebfontUrls(html).length) return html
  const timeoutMs = OUTER_BUDGET_MS
  try {
    const result = await Promise.race([
      inlineInner(html),
      new Promise<string>((resolve) => setTimeout(() => resolve(html), timeoutMs)),
    ])
    return typeof result === 'string' ? result : html
  } catch {
    return html
  }
}
