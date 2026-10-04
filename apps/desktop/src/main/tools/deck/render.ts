/**
 * Offscreen deck renderer (L1). Loads a deck HTML string in a hidden Electron window, runs the
 * injected measurement script, and (for `renderDeck`) captures one PNG per page plus a
 * `render.json` evidence file.
 *
 * Hard constraints (docs/plans/slides-node-runtime.md §4 L1):
 *  - no external process: no Python, no system browser, no `child_process`. Electron's own
 *    Chromium (the same approach as `artifact/deckMeasure.ts` + `artifact/pdf/rasterPdf.ts`) is
 *    the only renderer.
 *  - importable from a plain-node selfcheck: electron is only reached through a dynamic import
 *    inside the functions, never at module top level.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { withPrivateTempDir } from '../../artifact/privateTemp'
import { MEASURE_JS } from './measureInject'
import { evaluateStatic, evaluateComputed, toRenderMeasurement, type Finding, type RawMeasurement, type RawPage, type RenderMeasurement } from './gates'

export interface RenderPage {
  page: number
  png: string
  pngSha1: string
  pngBytes: number
  metrics: unknown
  findings: Finding[]
}

export interface RenderResult {
  pages: RenderPage[]
  deckSha: string
  seconds: number
  degraded?: boolean
  reason?: string
}

export interface EngineAvailability {
  available: boolean
  reason?: string
}

/** True when Electron's hidden-window renderer can run at all. Never throws. */
export function engineAvailable(): EngineAvailability {
  if (typeof process.versions.electron !== 'string') {
    return { available: false, reason: 'not running inside Electron' }
  }
  return { available: true }
}

/** Async probe that also verifies the Electron app is ready and the module is loadable. */
export async function probeEngine(): Promise<EngineAvailability> {
  const base = engineAvailable()
  if (!base.available) return base
  const el = await loadElectron()
  if (!el) return { available: false, reason: 'Electron module unavailable' }
  if (el.app?.isReady && !el.app.isReady()) return { available: false, reason: 'Electron app is not ready yet' }
  return { available: true }
}

export function sha1Hex(data: string | Buffer): string {
  return createHash('sha1').update(data).digest('hex')
}

interface ElectronCtor {
  BrowserWindow: new (opts: Record<string, unknown>) => unknown
  app?: { isReady?: () => boolean }
}

/** Resolve Electron main from ESM or CJS without a top-level import. */
async function loadElectron(): Promise<ElectronCtor | null> {
  try {
    const mod = (await import('electron')) as unknown as { BrowserWindow?: unknown; app?: unknown; default?: { BrowserWindow?: unknown } }
    const direct = mod.BrowserWindow ?? mod.default?.BrowserWindow
    if (typeof direct === 'function') return { BrowserWindow: direct as ElectronCtor['BrowserWindow'], app: mod.app as ElectronCtor['app'] }
  } catch {
    /* fall through to CJS require */
  }
  try {
    const { createRequire } = await import('node:module')
    const base = `${process.cwd()}/noop.js`
    const cjs = createRequire(base)('electron') as { BrowserWindow?: unknown; app?: unknown }
    if (typeof cjs.BrowserWindow === 'function') return { BrowserWindow: cjs.BrowserWindow as ElectronCtor['BrowserWindow'], app: cjs.app as ElectronCtor['app'] }
  } catch {
    /* not available */
  }
  return null
}

const MEASURE_FREEZE_CSS =
  '.deck{transform:none!important}.slide{opacity:1!important;transform:none!important;visibility:visible!important}' +
  '[class*="anim-"]{animation:none!important;transition:none!important;opacity:1!important;transform:none!important;filter:none!important;clip-path:none!important}' +
  '.anim-stagger-list>*{opacity:1!important;transform:none!important;filter:none!important}'

const CAPTURE_FREEZE_CSS = (canvas: { w: number; h: number }): string =>
  [
    `html,body{margin:0!important;padding:0!important;overflow:hidden!important;background:#000!important;width:${canvas.w}px!important;height:${canvas.h}px!important}`,
    `.deck{transform:none!important;width:${canvas.w}px!important;height:${canvas.h}px!important;position:absolute!important;top:0!important;left:0!important;margin:0!important}`,
    '.slide{position:absolute!important;inset:0!important;opacity:1!important;visibility:visible!important;transform:none!important;transition:none!important;pointer-events:none!important}',
    '.slide:not(.fatiao-raster-target){opacity:0!important;visibility:hidden!important}',
    '.progress-bar,.overview,.notes-overlay,.hint-bar,.deck-pager{display:none!important}',
    '[class*="anim-"]{animation:none!important;transition:none!important;opacity:1!important;transform:none!important}',
  ].join('')

function injectHead(html: string, css: string, marker: string): string {
  const block = `<style data-fatiao-${marker}>${css}</style>`
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${block}</head>`) : `${block}${html}`
}

interface RawWindowResult {
  raw: RawMeasurement | null
  pngs: Buffer[] | null
  /** Why the window phase failed (exception text). Without this the caller can only say
   * "no .slide pages could be measured", which is false when the throw happened during
   * capture — diagnosability, not decoration. */
  error?: string
  /** Capture-phase bookkeeping for the same reason (slides seen vs measured). */
  captureSeen?: number
}

interface DeckWindow {
  webContents: {
    executeJavaScript: (s: string, b?: boolean) => Promise<unknown>
    capturePage: (r?: { x: number; y: number; width: number; height: number }) => Promise<unknown>
    setWindowOpenHandler: (h: () => { action: string }) => void
    on: (e: string, h: () => void) => void
  }
  destroy: () => void
  loadFile: (p: string) => Promise<void>
  setContentSize: (w: number, h: number) => void
  getContentSize: () => [number, number]
}

/**
 * One hidden window, one load: measure always; capture pages only when `capture` is true.
 * Exported for the engine selfcheck's no-spawn assertion (it never runs without Electron).
 */
async function runWindow(
  html: string,
  canvas: { w: number; h: number },
  capture: boolean,
): Promise<RawWindowResult> {
  return withPrivateTempDir('fatiao-deck-render-', async (dir) => {
    const el = await loadElectron()
    if (!el) return { raw: null, pngs: null }
    let win: DeckWindow | null = null
    try {
      win = new el.BrowserWindow({
        show: false,
        width: 800,
        height: 600,
        useContentSize: true,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: true,
          backgroundThrottling: false,
          partition: 'fatiao-deck:memory',
        },
      }) as unknown as DeckWindow
      if (!win) return { raw: null, pngs: null }
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', () => {})
      const measureHtml = injectHead(html, MEASURE_FREEZE_CSS, 'deck-measure')
      const tmp = join(dir, 'deck.html')
      writeFileSync(tmp, measureHtml, 'utf-8')
      await win.loadFile(tmp)
      await win.webContents.executeJavaScript('document.fonts.ready.then(function(){return true})', true).catch(() => null)
      await new Promise((r) => setTimeout(r, 150))
      const rawStr = (await win.webContents.executeJavaScript(MEASURE_JS, true)) as string | null
      const raw = rawStr ? (JSON.parse(rawStr) as RawMeasurement) : null
      if (!capture || !raw || raw.pages.length === 0) return { raw, pngs: null }
      // Switch to the capture freeze: reveal one slide at a time.
      await win.webContents
        .executeJavaScript(
          `(function(){var s=document.querySelector('[data-fatiao-deck-measure]');if(s)s.remove();var st=document.createElement('style');st.setAttribute('data-fatiao-deck-capture','');st.textContent=${JSON.stringify(CAPTURE_FREEZE_CSS(canvas))};document.head.appendChild(st);return true})()`,
          true,
        )
        .catch(() => null)
      const collectorJs =
        '(function(){var d=document.querySelector(".deck");var out=[];if(d){for(var i=0;i<d.children.length;i++){var c=d.children[i];if((c.tagName==="SECTION"||c.tagName==="DIV")&&/\\bslide\\b/.test(c.className||""))out.push(c)}return out}var all=document.querySelectorAll("section.slide");for(var j=0;j<all.length;j++){var s=all[j];var nested=false;for(var p=s.parentElement;p;p=p.parentElement){if(p.tagName==="SECTION"&&/\\bslide\\b/.test(p.className||"")){nested=true;break}}if(!nested)out.push(s)}return out})()'
      const total = (await win.webContents.executeJavaScript(`(function(){return ${collectorJs}.length})()`, true)) as number
      const expected = raw.pages.length
      if (!total || total !== expected) return { raw, pngs: null, captureSeen: total }
      win.setContentSize(canvas.w, canvas.h)
      await new Promise((r) => setTimeout(r, 250))
      const pngs: Buffer[] = []
      for (let i = 0; i < total; i++) {
        await win.webContents.executeJavaScript(
          `(function(){var s=${collectorJs};for(var j=0;j<s.length;j++){s[j].classList.toggle("fatiao-raster-target", j===${i})}return true})()`,
          true,
        )
        await win.webContents
          .executeJavaScript('new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true)})})})', true)
          .catch(() => null)
        await new Promise((r) => setTimeout(r, 60))
        const img = (await win.webContents.capturePage({ x: 0, y: 0, width: canvas.w, height: canvas.h })) as { toPNG: () => Buffer }
        pngs.push(img.toPNG())
      }
      return { raw, pngs }
    } catch (e) {
      return { raw: null, pngs: null, error: e instanceof Error ? (e.stack ?? e.message) : String(e) }
    } finally {
      try {
        win?.destroy()
      } catch {
        /* already gone */
      }
    }
  })
}

/** Measure the deck without capturing. Returns null when the engine cannot run. */
export async function measureRaw(html: string, canvas: { w: number; h: number }): Promise<RawMeasurement | null> {
  if (!engineAvailable().available) return null
  const { raw } = await runWindow(html, canvas, false)
  return raw
}

/**
 * Capture a single 1920x1080 (or `canvas`-sized) PNG of an inlined HTML document. A thin,
 * reusable wrapper over the same Electron offscreen path `renderDeck` uses (window -> freeze
 * -> capturePage -> toPNG); it returns the first captured frame, so a one-slide page (a
 * theme cover) needs no `.deck` page dequeue. Returns `null` when the engine cannot run —
 * never throws, same degradation contract as `measureRaw`.
 *
 * Lane L3 (`preview.ts`) calls this with a self-contained cover page. `runWindow` measures
 * the page first regardless of capture, which the cover satisfies because it keeps its
 * `section.slide` (so `raw.pages.length === 1`).
 */
export async function capturePagePng(html: string, canvas: { w: number; h: number }): Promise<Buffer | null> {
  if (!engineAvailable().available) return null
  const { pngs } = await runWindow(html, canvas, true)
  return pngs && pngs.length > 0 ? pngs[0] : null
}

export function reviewDir(outDir: string): string {
  return join(outDir, '.review')
}

export function renderJsonPath(outDir: string): string {
  return join(reviewDir(outDir), 'render.json')
}

export interface RenderJson {
  deckSha: string
  canvas: { w: number; h: number }
  createdAt: number
  pages: { page: number; file: string; pngSha1: string; pngBytes: number; metrics: RenderMeasurement; findings: Finding[] }[]
  findings: Finding[]
  engine: string
}

/**
 * Render the deck: one PNG per page into `<outDir>/.review/pages/page-N.png` plus a
 * `.review/render.json` evidence file (per-page measurement + findings + PNG sha1).
 * Never throws — an unavailable engine yields `degraded:true`.
 */
export async function renderDeck(
  html: string,
  opts: { outDir: string; canvas: { w: number; h: number } },
): Promise<RenderResult> {
  const started = Date.now()
  const deckSha = sha1Hex(html)
  const staticFindings = evaluateStatic(html)
  const availability = engineAvailable()
  if (!availability.available) {
    return { pages: [], deckSha, seconds: 0, degraded: true, reason: availability.reason }
  }
  const { raw, pngs, error, captureSeen } = await runWindow(html, opts.canvas, true)
  if (!raw || raw.pages.length === 0) {
    return {
      pages: [],
      deckSha,
      seconds: (Date.now() - started) / 1000,
      degraded: true,
      reason: error ? `the offscreen window failed: ${error}` : 'no .slide pages could be measured',
    }
  }
  if (!pngs || pngs.length !== raw.pages.length) {
    return {
      pages: [],
      deckSha,
      seconds: (Date.now() - started) / 1000,
      degraded: true,
      reason: `page capture did not match the measured page count (measured ${raw.pages.length}, slides seen by the capture collector: ${captureSeen ?? 'n/a'})`,
    }
  }
  const computed = evaluateComputed(raw)
  const pagesDir = join(reviewDir(opts.outDir), 'pages')
  mkdirSync(pagesDir, { recursive: true })
  const pagesOut: RenderPage[] = []
  const jsonPages: RenderJson['pages'] = []
  for (let i = 0; i < raw.pages.length; i++) {
    const rawPage: RawPage = raw.pages[i]
    const png = pngs[i]
    const file = `pages/page-${i + 1}.png`
    writeFileSync(join(reviewDir(opts.outDir), file), png)
    const pageFindings = [...staticFindings.filter((f) => f.slide === null), ...computed.filter((f) => f.slide === rawPage.page)]
    const pngSha1 = sha1Hex(png)
    pagesOut.push({ page: rawPage.page, png: file, pngSha1, pngBytes: png.length, metrics: toRenderMeasurement(rawPage), findings: pageFindings })
    jsonPages.push({ page: rawPage.page, file, pngSha1, pngBytes: png.length, metrics: toRenderMeasurement(rawPage), findings: pageFindings })
  }
  const allFindings = [...staticFindings, ...computed]
  const renderJson: RenderJson = {
    deckSha,
    canvas: opts.canvas,
    createdAt: Date.now(),
    pages: jsonPages,
    findings: allFindings,
    engine: 'electron-offscreen',
  }
  writeFileSync(renderJsonPath(opts.outDir), JSON.stringify(renderJson, null, 2), 'utf-8')
  return { pages: pagesOut, deckSha, seconds: (Date.now() - started) / 1000 }
}

/** Read the evidence file a previous `renderDeck` wrote, or null when it is missing/corrupt. */
export function readRenderJson(outDir: string): RenderJson | null {
  try {
    const p = renderJsonPath(outDir)
    if (!existsSync(p)) return null
    return JSON.parse(readFileSync(p, 'utf-8')) as RenderJson
  } catch {
    return null
  }
}

export function fileSha1Hex(path: string): string | null {
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return null
    return sha1Hex(readFileSync(path))
  } catch {
    return null
  }
}
