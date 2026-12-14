import { BrowserWindow, app } from 'electron'
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'fs'

/** Unlink a file, ignoring ENOENT (hash cache cleanup). */
function tryUnlinkSync(fp: string): void {
  try {
    unlinkSync(fp)
  } catch {
    // already gone — noop
  }
}
import { createHash } from 'node:crypto'
import { dirname, join } from 'path'
import { wrapHtmlDocument } from './wrapHtml'
import type { PdfPrintFormat } from './wrapHtml'
import { withPrivateTempDir } from '../privateTemp'
import { artifactByteRef, assertSafeArtifactId, pdfPath } from '../store'
import {
  createDeadlineQueue,
  resolveExportTimeoutMs,
  resolveExportTotalTimeoutMs,
  type DeadlineRun,
  type WorkAccounting,
} from '../export'
import { recordDegradation } from '../exportFormats'
import { writeFileAtomicSync } from '../writeAtomic'

/** Retry-aware atomic commit for PDF bytes (Windows EPERM/EBUSY safe). */
function writePdfAtomic(pdfFileAbs: string, buf: Buffer): void {
  const dir = dirname(pdfFileAbs)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileAtomicSync(pdfFileAbs, buf)
}

// ── HTML escape ──

function htmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// ── Inline markdown parser ──
// Operates on HTML-escaped text so user input never appears as raw HTML.

function parseInline(escaped: string): string {
  let result = escaped
  // code spans — highest precedence, no further parsing inside
  result = result.replace(/`([^`]+)`/g, '<code>$1</code>')
  // bold
  result = result.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  // links [text](url) — only http / https / mailto hrefs; rest → plain text
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, text, url) => {
    if (/^(https?:|mailto:)/i.test(url)) {
      return `<a href="${url.replace(/"/g, '&quot;')}">${text}</a>`
    }
    return text
  })
  return result
}

// ── Markdown subset → full HTML document ──

export function mdToHtml(markdown: string): string {
  const lines = markdown.split('\n')
  const body: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // Fenced code block ```
    if (line.startsWith('```')) {
      i++ // skip opening ```
      const codeLines: string[] = []
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(htmlEscape(lines[i]))
        i++
      }
      i++ // skip closing ```
      body.push(`<pre><code>${codeLines.join('\n')}</code></pre>`)
      continue
    }

    // Empty line — skip
    if (line.trim() === '') {
      i++
      continue
    }

    // Heading 3
    const h3 = /^### (.+)$/.exec(line)
    if (h3) {
      body.push(`<h3>${parseInline(htmlEscape(h3[1]))}</h3>`)
      i++
      continue
    }

    // Heading 2
    const h2 = /^## (.+)$/.exec(line)
    if (h2) {
      body.push(`<h2>${parseInline(htmlEscape(h2[1]))}</h2>`)
      i++
      continue
    }

    // Heading 1
    const h1 = /^# (.+)$/.exec(line)
    if (h1) {
      body.push(`<h1>${parseInline(htmlEscape(h1[1]))}</h1>`)
      i++
      continue
    }

    // Horizontal rule ---
    if (/^-{3,}$/.test(line.trim())) {
      body.push('<hr>')
      i++
      continue
    }

    // Blockquote > (consecutive lines grouped)
    if (line.startsWith('> ')) {
      const bqLines: string[] = []
      while (i < lines.length && lines[i].startsWith('> ')) {
        bqLines.push(parseInline(htmlEscape(lines[i].slice(2))))
        i++
      }
      body.push(`<blockquote>${bqLines.map((l) => `<p>${l}</p>`).join('')}</blockquote>`)
      continue
    }

    // Unordered list - or * (consecutive items grouped)
    if (/^[-*] .+$/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^[-*] .+$/.test(lines[i])) {
        items.push(`<li>${parseInline(htmlEscape(lines[i].slice(2)))}</li>`)
        i++
      }
      body.push(`<ul>${items.join('')}</ul>`)
      continue
    }

    // Ordered list 1. (consecutive items grouped)
    if (/^\d+\. .+$/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\d+\. .+$/.test(lines[i])) {
        const content = lines[i].replace(/^\d+\. /, '')
        items.push(`<li>${parseInline(htmlEscape(content))}</li>`)
        i++
      }
      body.push(`<ol>${items.join('')}</ol>`)
      continue
    }

    // Paragraph (default): collect consecutive non-special non-blank lines
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].startsWith('```') &&
      !/^#{1,3} /.test(lines[i]) &&
      !/^-{3,}$/.test(lines[i].trim()) &&
      !lines[i].startsWith('> ') &&
      !/^[-*] .+$/.test(lines[i]) &&
      !/^\d+\. .+$/.test(lines[i])
    ) {
      paraLines.push(parseInline(htmlEscape(lines[i])))
      i++
    }
    if (paraLines.length > 0) {
      body.push(`<p>${paraLines.join('<br>')}</p>`)
    }
  }

  const bodyHtml = body.length > 0 ? body.join('\n') : ''

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
@page {
  margin: 2cm 1.5cm;
}

/* PDF paper white background.
   In the browser viewport Chrome may render a default white sheet, but for
   printToPDF we set html background explicitly so the PDF canvas has a
   guaranteed white paper appearance on every platform. */
html {
  background: #fff;
}

body {
  font-family: -apple-system, 'Segoe UI', 'Microsoft YaHei', 'PingFang SC',
    'Noto Sans SC', 'SimSun', 'Segoe UI Emoji', 'Apple Color Emoji', 'Noto Color Emoji', sans-serif;
  font-size: 14px;
  line-height: 1.7;
  color: #1a1a1a;
  max-width: 100%;
  margin: 0;
  padding: 0;
}

h1, h2, h3 {
  margin-top: 1.2em;
  margin-bottom: 0.6em;
  font-weight: 600;
  line-height: 1.3;
}
h1 { font-size: 1.8em; }
h2 { font-size: 1.4em; }
h3 { font-size: 1.15em; }

ul, ol {
  padding-left: 1.8em;
  margin: 0.5em 0;
}
li { margin: 0.2em 0; }

pre {
  background: #f5f5f5;
  border: 1px solid #e0e0e0;
  border-radius: 4px;
  padding: 0.8em 1em;
  overflow-x: auto;
  font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
  font-size: 0.9em;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  margin: 0.6em 0;
}
pre code {
  background: none;
  padding: 0;
  font-family: inherit;
  font-size: inherit;
}

code {
  background: #f0f0f0;
  padding: 0.15em 0.35em;
  border-radius: 3px;
  font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
  font-size: 0.9em;
}

blockquote {
  margin: 0.8em 0;
  padding: 0.4em 1em;
  border-left: 3px solid #ccc;
  color: #555;
  background: #fafafa;
}
blockquote p {
  margin: 0.3em 0;
}

hr {
  border: none;
  border-top: 1px solid #ddd;
  margin: 1.5em 0;
}

a {
  color: #2563eb;
  text-decoration: underline;
}

strong {
  font-weight: 600;
}

/* table placeholder — tables v1 not implemented */
table {
  border-collapse: collapse;
  width: 100%;
  margin: 0.8em 0;
}
th, td {
  border: 1px solid #ddd;
  padding: 0.4em 0.6em;
  text-align: left;
}
</style>
</head>
<body>
${bodyHtml}
</body>
</html>`
}

// ── Hash ──

function hashMarkdown(md: string): string {
  return createHash('sha256').update(md).digest('hex')
}

/**
 * Pipeline version for HTML→PDF. Bumped when the render pipeline changes
 * (e.g. vector → raster for decks) so the on-disk .htmlhash cache naturally
 * misses and the PDF is re-rendered once. Folded into the cache key as
 * VERSION + "\\n" + wrapHtmlDocument(html, {format}).
 */
export const HTML_PDF_PIPELINE_VERSION = "raster-1"

/**
 * Pure cache key for the HTML→PDF pipeline. Exported for unit-testing
 * version invalidation without mutating the module.
 */
export function htmlPdfCacheKey(
  html: string,
  format: PdfPrintFormat | undefined,
  version: string,
): string {
  const wrapped = wrapHtmlDocument(html, { format })
  return createHash('sha256').update(`${version}\n${wrapped}`).digest('hex')
}

// ── Serialized queue (P0-B3: deadline measured from RUN start, not from call/enqueue) ──
// All PDF generation goes through this queue — one BrowserWindow can only
// handle one load/print cycle at a time.  This prevents races where two
// concurrent calls would both call loadURL on the same window.
//
// The per-render deadline used to be armed by the CALLER before the work was even queued, so a busy
// queue declared later exports "timed out" without a page rendered and blamed the render for the
// wait. `createDeadlineQueue` starts the deadline when the item actually starts and reports the wait
// as `queueMs`; `totalMs` caps queue-wait + render per request.

const renderQueue = createDeadlineQueue()

function serialized<T>(fn: () => Promise<T>): Promise<DeadlineRun<T>> {
  return renderQueue.run(fn, {
    deadlineMs: resolveExportTimeoutMs(),
    totalMs: resolveExportTotalTimeoutMs(),
  })
}

// ── Hidden BrowserWindow singleton for printToPDF ──

let _pdfWindow: BrowserWindow | null = null
let _pdfWindowReady: Promise<BrowserWindow> | null = null

// Destroy the hidden window on app quit (safe to register before app.whenReady).
// Guarded: this module is also pulled into the agentWorker bundle, where
// require('electron') has no app object (ELECTRON_RUN_AS_NODE bare node).
if (app) app.on('will-quit', () => {
  if (_pdfWindow && !_pdfWindow.isDestroyed()) {
    _pdfWindow.destroy()
    _pdfWindow = null
  }
})

function getPdfWindow(): Promise<BrowserWindow> {
  if (_pdfWindow && !_pdfWindow.isDestroyed()) {
    return Promise.resolve(_pdfWindow)
  }
  if (_pdfWindowReady) return _pdfWindowReady

  _pdfWindowReady = (async () => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // 安全：禁 JS + 内存 partition 隔离，防产物 HTML 内 script 执行/读写主会话 storage
        // （预览 iframe sandbox="" 同样禁脚本，两者一致）
        javascript: false,
        partition: 'fatiao-pdf:memory',
      },
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (e) => e.preventDefault())
    // 窗口崩溃/销毁后清零，下次调用重建（否则恒返已毁窗口，PDF 生成卡死）
    win.webContents.on('destroyed', () => {
      _pdfWindow = null
      _pdfWindowReady = null
    })
    win.on('closed', () => {
      _pdfWindow = null
      _pdfWindowReady = null
    })
    win.webContents.on('render-process-gone', () => {
      _pdfWindow = null
      _pdfWindowReady = null
      if (!win.isDestroyed()) win.destroy()
    })
    _pdfWindow = win
    return win
  })()

  return _pdfWindowReady
}

// ── PDF generation ──

// Load HTML into the hidden window via a temp file.
// Chromium caps top-level `data:` URL navigation at ~2MB (encodeURIComponent
// triples CJK bytes), which would silently kill large Chinese markdown docs —
// loadFile avoids the limit entirely.
async function loadHtmlIntoWindow(win: BrowserWindow, html: string): Promise<void> {
  const wc = win.webContents
  // Each load gets its own 0700 scratch dir instead of a bare world-readable .html in the shared
  // tmpdir. The dir is torn down once the load settles — the same moment the old code unlinked the
  // file — so the printToPDF that follows, which reads the loaded document out of the renderer, is
  // unaffected. File name is stable inside the dir; uniqueness now comes from the dir itself.
  await withPrivateTempDir('fatiao-pdf-', async (dir) => {
    const tmp = join(dir, 'page.html')
    writeFileSync(tmp, html, 'utf-8')
    const loaded = new Promise<void>((resolve, reject) => {
      // 加载中途窗口销毁/渲染进程崩溃 → reject，防 serialized 队列永久毒化
      const onDestroyed = (): void => reject(new Error('pdf window destroyed during load'))
      const onGone = (): void => reject(new Error('pdf render-process-gone during load'))
      const cleanup = (): void => {
        wc.removeListener('did-finish-load', done)
        wc.removeListener('did-fail-load', fail)
        wc.removeListener('destroyed', onDestroyed)
        wc.removeListener('render-process-gone', onGone)
      }
      wc.once('destroyed', onDestroyed)
      wc.on('render-process-gone', onGone)
      const done = (): void => {
        cleanup()
        resolve()
      }
      const fail = (_e: unknown, code: number, desc: string): void => {
        cleanup()
        // ERR_ABORTED is normal when navigating away quickly
        if (code === -3) {
          resolve()
          return
        }
        reject(new Error(`PDF page load failed: ${desc} (${code})`))
      }
      wc.once('did-finish-load', done)
      wc.once('did-fail-load', fail)
    })
    await win.loadFile(tmp)
    await loaded
  })
}

export function isRasterPdfDeck(html: string, format?: PdfPrintFormat): boolean {
  if (format === 'deck') return true
  // A slide section is the deck signal on its own: imported pptx-converted decks and renderDeck
  // output carry `section.slide` but no `.deck` wrapper. Without a slide there is nothing to
  // capture, so a bare `.deck` container stays on the vector path.
  //
  // Element-level, not substring: the old test looked for the bare text `section` plus a
  // `\bslide\b` class prefix anywhere in the raw html. That matched prose ("Section list"), a
  // commented-out `<!-- <section class="slide"> -->`, a `<style>` rule naming `.slide`, and
  // `slide-thumb`/`slide-nav`-prefixed classes — so a plain html report was routed to the raster
  // deck path (footer dropped, a 1920x1080 @page injected, slides flattened). A real `section.slide`
  // ELEMENT is the only signal that means there are slides to capture: parsing makes comment/style
  // bodies text nodes, and the `.slide` selector matches the exact class token, not a prefix.
  if (typeof html !== 'string' || html === '') return false
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { parseHTML } = require('linkedom')
    const wrapped = /<html[\s>]/i.test(html) ? html : `<html><head></head><body>${html}</body></html>`
    const { document } = parseHTML(wrapped) as { document: Document }
    return document.querySelector('section.slide') !== null
  } catch {
    return false
  }
}

async function tryRasterPdf(html: string, pdfFileAbs: string, format?: PdfPrintFormat): Promise<boolean> {
  // Only decks go raster; keep single decision site (generate.ts) per task
  if (!isRasterPdfDeck(html, format)) return false
  try {
    const { resolveCanvas, captureDeckPngs, assembleRasterHtml } = await import('./rasterPdf')
    const canvas = resolveCanvas(html)
    const captured = await captureDeckPngs(html, canvas)
    if (!captured || captured.pngs.length === 0) {
      // P0-B4: a deck that should rasterize produced no pages → the export falls back to vector
      // (layouts can shift). Fail-open, but label it.
      recordDegradation('raster')
      return false
    }
    const assembled = assembleRasterHtml(captured.pngs, canvas)
    // Reuse JS-off print window; deck pages are full-bleed, no header/footer inside slide
    const win = await getPdfWindow()
    const wrapped = wrapHtmlDocument(assembled)
    await loadHtmlIntoWindow(win, wrapped)
    const buf = await win.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: false,
    })
    writePdfAtomic(pdfFileAbs, buf)
    return true
  } catch (e) {
    // P0-B4: raster capture failed → vector fallback. The deck still exports; label the downgrade.
    recordDegradation('raster')
    console.warn('[rasterPdf] fall back to vector:', (e as Error)?.message ?? String(e))
    return false
  }
}

function generatePdf(html: string, pdfFileAbs: string, opts?: { preferCssPageSize?: boolean; format?: PdfPrintFormat }): Promise<WorkAccounting> {
  return serialized(async () => {
    // Raster path for decks: one render per slide -> PNG -> assembled doc -> printToPDF
    // Capture never uses the shared pdf window; assembly/printing reuses it.
    // On any failure we fall back to vector (existing behaviour) and never fail the export.
    if (opts?.format === 'deck' || isRasterPdfDeck(html, opts?.format)) {
      const ok = await tryRasterPdf(html, pdfFileAbs, opts?.format)
      if (ok) return
    }
    const win = await getPdfWindow()

    const wrapped = wrapHtmlDocument(html, { format: opts?.format })
    await loadHtmlIntoWindow(win, wrapped)

    // Print to PDF
    const isDeck = opts?.format === 'deck'
    const buf = await win.webContents.printToPDF({
      printBackground: true,
      ...(opts?.preferCssPageSize ? { preferCSSPageSize: true } : { pageSize: 'A4' as const }),
      displayHeaderFooter: !isDeck,
      ...(isDeck ? {} : {
        headerTemplate: '<span></span>',
        footerTemplate: `<div style="width:100%;text-align:center;font-size:10px;color:#888;"><span class="pageNumber"></span> / <span class="totalPages"></span></div>`,
      }),
    })

    // Write via retry-aware atomic commit for crash safety
    writePdfAtomic(pdfFileAbs, buf)
  }).then((r) => ({ queueMs: r.queueMs, runMs: r.runMs }))
}

// ── Public API ──

/**
 * Generate (or reuse) a PDF file for a PDF-format artifact.
 *
 * Idempotent: if a PDF for `doc.id` already exists and its markdown hash
 * matches `doc.markdown`, the cached file is returned immediately.
 * Otherwise the markdown is converted to HTML and rendered via a hidden
 * BrowserWindow + printToPDF.
 *
 * All generation is serialized through a module-level queue so concurrent
 * calls do not race on the single hidden BrowserWindow.
 *
 * @returns `{ pdfFile }` where pdfFile is the dataRoot-relative REF of the PDF
 *          (e.g. `sessions/20260805/143052/.artifacts/art_xxx.pdf`), i.e. the
 *          `artifactByteRef` form every stored ref uses.
 */
export async function ensurePdfGenerated(
  doc: { id: string; markdown: string; pdfFile?: string | null; sessionId?: string },
  _opts?: Record<string, unknown>,
): Promise<{ pdfFile: string; timing?: WorkAccounting }> {
  assertSafeArtifactId(doc.id)

  const newHash = hashMarkdown(doc.markdown)

  // Idempotency: check if cached PDF exists and hash matches
  const pdfFileAbs = pdfPath(doc.id, doc.sessionId)
  const pdfFileRef = artifactByteRef(doc.id, `${doc.id}.pdf`, doc.sessionId)
  if (existsSync(pdfFileAbs)) {
    // Check hash cache file alongside the PDF
    const hashFile = `${pdfFileAbs}.mdhash`
    try {
      const oldHash = readFileSync(hashFile, 'utf-8').trim()
      if (oldHash === newHash) return { pdfFile: pdfFileRef }
    } catch {
      // hash file missing or unreadable — regenerate
    }
  }

  // Convert markdown to HTML
  const html = mdToHtml(doc.markdown)

  // The bytes dir only appears once something is written into it; the hash/PDF writes below are
  // not `writeFileAtomicSync`, so create it here rather than let a fresh session fail the export.
  mkdirSync(dirname(pdfFileAbs), { recursive: true })

  // Generate PDF (serialized) — markdown artifacts are documents: portrait + text margins
  const timing = await generatePdf(html, pdfFileAbs, { format: 'doc' })

  // Write hash cache
  const hashFile = `${pdfFileAbs}.mdhash`
  writeFileSync(hashFile, newHash, 'utf-8')
  // Invalidate the other generator's hash (html renders a different PDF)
  tryUnlinkSync(`${pdfFileAbs}.htmlhash`)

  return { pdfFile: pdfFileRef, timing }
}

/**
 * Generate (or reuse) a PDF file from a design-oriented HTML artifact.
 *
 * Same idempotency model as `ensurePdfGenerated`: if a PDF for `id` already
 * exists with matching HTML hash it is returned immediately.  The HTML string
 * is passed directly into the hidden BrowserWindow + printToPDF pipeline —
 * **no mdToHtml conversion**.
 *
 * All generation is serialized through the same module-level queue.
 */
export async function ensureHtmlPdfGenerated(
  doc: { id: string; html: string; pdfFile?: string | null; sessionId?: string },
  opts?: { preferCssPageSize?: boolean; format?: PdfPrintFormat },
): Promise<{ pdfFile: string; timing?: WorkAccounting }> {
  assertSafeArtifactId(doc.id)

  const newHash = htmlPdfCacheKey(doc.html, opts?.format, HTML_PDF_PIPELINE_VERSION)
  const wrappedForHash = wrapHtmlDocument(doc.html, { format: opts?.format })

  const pdfFileAbs = pdfPath(doc.id, doc.sessionId)
  const pdfFileRef = artifactByteRef(doc.id, `${doc.id}.pdf`, doc.sessionId)
  if (existsSync(pdfFileAbs)) {
    // Separate hash file from markdown generator (.mdhash) to avoid cross-format
    // cache hits when the same artifact id flips between pdf/html formats
    const hashFile = `${pdfFileAbs}.htmlhash`
    try {
      const oldHash = readFileSync(hashFile, 'utf-8').trim()
      if (oldHash === newHash) return { pdfFile: pdfFileRef }
    } catch {
      // hash file missing or unreadable — regenerate
    }
  }

  mkdirSync(dirname(pdfFileAbs), { recursive: true })
  // Generate PDF directly from HTML (no mdToHtml) — wrapped at generatePdf choke point; hash above is of wrapped output
  const timing = await generatePdf(wrappedForHash, pdfFileAbs, { preferCssPageSize: opts?.preferCssPageSize, format: opts?.format })

  // Write hash cache
  const hashFile = `${pdfFileAbs}.htmlhash`
  writeFileSync(hashFile, newHash, 'utf-8')
  // Invalidate the other generator's hash (html renders a different PDF)
  tryUnlinkSync(`${pdfFileAbs}.mdhash`)

  return { pdfFile: pdfFileRef, timing }
}
