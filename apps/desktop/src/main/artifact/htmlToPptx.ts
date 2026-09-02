import { BrowserWindow, app, NativeImage } from 'electron'
import { writeFileSync, unlinkSync } from 'fs'
import { randomBytes } from 'node:crypto'
import { join } from 'path'
import { tmpdir } from 'os'
import PptxGenJS from 'pptxgenjs'

// ── Serialized queue (same pattern as pdf/generate.ts) ──

let _queue: Promise<void> = Promise.resolve()

function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const p = _queue.then(() => fn())
  _queue = p.then(
    () => {},
    () => {},
  )
  return p
}

// ── Hidden BrowserWindow singleton (javascript:true for executeJavaScript) ──

let _pptxWindow: BrowserWindow | null = null
let _pptxWindowReady: Promise<BrowserWindow> | null = null

// Guarded: this module is also pulled into the agentWorker bundle, where
// require('electron') has no app object (ELECTRON_RUN_AS_NODE bare node).
if (app) app.on('will-quit', () => {
  if (_pptxWindow && !_pptxWindow.isDestroyed()) {
    _pptxWindow.destroy()
    _pptxWindow = null
  }
})

function getPptxWindow(): Promise<BrowserWindow> {
  if (_pptxWindow && !_pptxWindow.isDestroyed()) {
    return Promise.resolve(_pptxWindow)
  }
  if (_pptxWindowReady) return _pptxWindowReady

  _pptxWindowReady = (async () => {
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 720,
      webPreferences: {
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: true, // required: executeJavaScript to query section.slide rects
        partition: 'fatiao-pptx:memory',
      },
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (e) => e.preventDefault())
    win.webContents.on('destroyed', () => {
      _pptxWindow = null
      _pptxWindowReady = null
    })
    win.on('closed', () => {
      _pptxWindow = null
      _pptxWindowReady = null
    })
    win.webContents.on('render-process-gone', () => {
      _pptxWindow = null
      _pptxWindowReady = null
    })
    _pptxWindow = win
    return win
  })()

  return _pptxWindowReady
}

// ── Load HTML via temp file (same pattern as pdf/generate.ts's loadHtmlIntoWindow) ──

async function loadHtmlIntoWindow(win: BrowserWindow, html: string): Promise<void> {
  const wc = win.webContents
  const tmp = join(tmpdir(), `fatiao-pptx-${randomBytes(6).toString('hex')}.html`)
  writeFileSync(tmp, html, 'utf-8')
  try {
    const loaded = new Promise<void>((resolve, reject) => {
      wc.once('destroyed', () => reject(new Error('pptx window destroyed during load')))
      const done = (): void => {
        wc.removeListener('did-finish-load', done)
        wc.removeListener('did-fail-load', fail)
        resolve()
      }
      const fail = (_e: unknown, code: number, desc: string): void => {
        wc.removeListener('did-finish-load', done)
        wc.removeListener('did-fail-load', fail)
        if (code === -3) {
          resolve()
          return
        }
        reject(new Error(`PPTX page load failed: ${desc} (${code})`))
      }
      wc.once('did-finish-load', done)
      wc.once('did-fail-load', fail)
    })
    await win.loadFile(tmp)
    await loaded
  } finally {
    try {
      unlinkSync(tmp)
    } catch {
      // temp file already gone — noop
    }
  }
}

// ── Public API ──

interface SlideRect {
  x: number
  y: number
  width: number
  height: number
}

const PPTX_WIDE_WIDTH_INCHES = 13.333
const PPTX_WIDE_HEIGHT_INCHES = 7.5
const MAX_SLIDES = 50

/**
 * Render HTML to a .pptx buffer via hidden BrowserWindow + capturePage screenshots.
 *
 * Strategy (spike-verified on Windows: hidden window capturePage works):
 * 1. Load HTML in hidden BrowserWindow (1280×720 viewport, 16:9)
 * 2. Query section.slide bounding rects via executeJavaScript
 * 3. Capture each rect → PNG buffer
 * 4. Assemble pptxgenjs presentation with one image per slide, fit-to-slide
 *
 * @param html Full HTML document string
 * @returns .pptx file buffer
 */
export async function htmlToPptxBuffer(html: string): Promise<Buffer> {
  return serialized(async () => {
    const win = await getPptxWindow()

    await loadHtmlIntoWindow(win, html)

    // Wait for fonts + layout to settle (web fonts otherwise capture fallback)
    await win.webContents.executeJavaScript(`
      (async () => {
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return true;
      })()
    `)
    await new Promise((r) => setTimeout(r, 150))

    // Query section.slide rects
    const slideInfos = await win.webContents.executeJavaScript(`
      (() => {
        const slides = document.querySelectorAll('section.slide');
        if (slides.length === 0) return null;
        const rects = [];
        for (const el of slides) {
          const r = el.getBoundingClientRect();
          rects.push({ x: r.x, y: r.y, width: r.width, height: r.height });
          if (rects.length >= ${MAX_SLIDES}) break;
        }
        return { rects, scrollHeight: document.body.scrollHeight };
      })()
    `) as { rects: SlideRect[]; scrollHeight: number } | null

    const slides: NativeImage[] = []

    if (slideInfos && slideInfos.rects.length > 0) {
      // Per-slide captures. capturePage only captures the CURRENT VIEWPORT —
      // sections below the fold must be scrolled into view first, or the shot
      // comes back empty (reviewer-verified on Electron 37).
      const count = slideInfos.rects.length
      for (let i = 0; i < count; i++) {
        // Scroll the i-th section to the top of the viewport. Some decks use
        // html,body{height:100vh;overflow:hidden} (single-screen templates) —
        // scrollIntoView is a no-op there, so force the document scrollable
        // first via inline style (beats stylesheets).
        const scrolled = (await win.webContents.executeJavaScript(`
          (() => {
            const els = document.querySelectorAll('section.slide');
            const el = els[${i}];
            if (!el) return false;
            document.body.style.overflow = 'auto';
            document.documentElement.style.overflow = 'auto';
            el.scrollIntoView({ block: 'start' });
            const r = el.getBoundingClientRect();
            if (Math.abs(r.y) > 2) {
              window.scrollTo(0, window.scrollY + r.y);
            }
            return true;
          })()
        `)) as boolean
        if (!scrolled) continue
        await new Promise((r) => setTimeout(r, 80)) // scroll settle
        // Re-read the rect relative to the current viewport, clamped to the
        // visible area (window frame shrinks client area). innerWidth includes
        // the scrollbar gutter so the right edge is not cropped.
        const rect = (await win.webContents.executeJavaScript(`
          (() => {
            const els = document.querySelectorAll('section.slide');
            const el = els[${i}];
            if (!el) return null;
            const r = el.getBoundingClientRect();
            const cw = window.innerWidth;
            const ch = window.innerHeight;
            return {
              x: Math.max(r.x, 0),
              y: Math.max(r.y, 0),
              width: Math.min(r.width, cw - Math.max(r.x, 0)),
              height: Math.min(r.height, ch - Math.max(r.y, 0)),
            };
          })()
        `)) as SlideRect | null
        if (!rect || rect.width <= 0 || rect.height <= 0) continue
        const img = await win.webContents.capturePage({
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        })
        if (!img.isEmpty()) slides.push(img)
      }
    } else {
      // Fallback: resize window to full scroll height + capture whole page.
      // Cap height (OS clamps silently beyond ~8192) and always restore.
      const targetH = Math.min(Math.max(slideInfos?.scrollHeight ?? 720, 720), 8192)
      try {
        await win.setSize(1280, targetH)
        await new Promise((r) => setTimeout(r, 200))
        const img = await win.webContents.capturePage()
        if (!img.isEmpty()) slides.push(img)
      } finally {
        await win.setSize(1280, 720)
      }
    }

    // Cap slides
    const capped = slides.slice(0, MAX_SLIDES)

    // Assemble PPTX
    const pptx = new PptxGenJS()
    pptx.defineLayout({ name: 'WIDE', width: PPTX_WIDE_WIDTH_INCHES, height: PPTX_WIDE_HEIGHT_INCHES })
    pptx.layout = 'WIDE'

    for (const slideImg of capped) {
      const pngBuf = slideImg.toPNG()
      const slide = pptx.addSlide()
      slide.addImage({
        data: `data:image/png;base64,${pngBuf.toString('base64')}`,
        x: 0,
        y: 0,
        w: PPTX_WIDE_WIDTH_INCHES,
        h: PPTX_WIDE_HEIGHT_INCHES,
        sizing: { type: 'contain', w: PPTX_WIDE_WIDTH_INCHES, h: PPTX_WIDE_HEIGHT_INCHES },
      })
    }

    const pptxBuf = (await pptx.write({ outputType: 'nodebuffer' })) as Buffer
    return pptxBuf
  })
}
