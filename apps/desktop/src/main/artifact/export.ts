import type { ArtifactDocumentType } from './schema'
import type { SheetCell, SheetModel } from './officeModel'
import { deckPrintCss, injectHeadStyle } from './exportFormats'
import { resolveArtifactPath, resolveArtifactPathForSession } from './store'
import { existsSync, readFileSync } from 'fs'
import { extname } from 'path'

// ── Types ──

/**
 * printToPDF option shared by the `format === 'deck'` branch and the html branch when the html
 * itself is a deck: honour the document's own CSS `@page` size (decks pin one slide per page).
 */
const CSS_PAGE_OPTS = { preferCssPageSize: true }

export interface ExportResult {
  filename: string
  ext: string
  buffer: Buffer
  /** PPTX only: object-level census of the produced package (see `inspectPptxBuffer`). */
  pptx?: PptxInspection
}

export interface ExportFormat {
  ext: string
  binary: boolean
}

// ── Export bound (issue #7 N6) ──
// `artifact:export` used to `await exportArtifactFile(...)` with no bound: a stalled printToPDF /
// raster capture hung the IPC call forever — no file, no error, no message (measured: caller killed
// it itself at 900s / 420s, one attempt never settled at all). Every main-process call site now
// goes through `withExportTimeout`, so a stall surfaces as a localized failure instead of a hang.
//
// Not cancellable: Chromium's printToPDF / deck raster capture expose no abort, so the underlying
// render may still finish (or stay stuck) after the caller gave up. `generatePdf`'s serialized queue
// is therefore still poisonable by a truly stalled render — see `pdf/generate.ts`.
export const EXPORT_TIMEOUT_MS = 300_000

/** setTimeout's own ceiling — a larger delay overflows to 1 ms (Node `TimeoutOverflowWarning`). */
export const MAX_TIMER_MS = 2_147_483_647

/**
 * Bound for one export/render call, in ms. `FATIAO_EXPORT_TIMEOUT_MS` overrides it
 * (`0` = no bound, escape hatch); unset/invalid/negative/fractional falls back to the default and an
 * oversized delay is clamped to `MAX_TIMER_MS` instead of overflowing to 1 ms.
 */
export function resolveExportTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.FATIAO_EXPORT_TIMEOUT_MS ?? '').trim()
  if (raw === '') return EXPORT_TIMEOUT_MS
  const n = Number(raw)
  // Whole ms only. `0.5` would floor to 0 and silently disable the bound (that reads as a typo, not
  // as the escape hatch — `0` is the only value that means "no bound").
  if (!Number.isInteger(n) || n < 0) return EXPORT_TIMEOUT_MS
  // 2147483648 (or 1e12) is finite and >= 0 but does not fit setTimeout's 32-bit delay: it fires at
  // 1 ms and every export fails instantly with a wrong-duration message. Clamp, don't drop.
  return Math.min(n, MAX_TIMER_MS)
}

/** Thrown by `withExportTimeout`; message is already user-facing (main-process messages are zh). */
export class ExportTimeoutError extends Error {
  constructor(ms: number) {
    super(`导出超时：超过 ${ms < 1000 ? `${ms} 毫秒` : `${Math.round(ms / 1000)} 秒`}未完成，已停止等待。请重试，或改用其他格式导出。`)
    this.name = 'ExportTimeoutError'
  }
}

export async function withExportTimeout<T>(
  work: Promise<T>,
  ms: number = resolveExportTimeoutMs(),
): Promise<T> {
  if (!(ms > 0)) return work
  // Clamp here too: `ms` may be passed by a caller instead of coming through the env validator.
  const delay = Math.min(Math.floor(ms), MAX_TIMER_MS)
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        // Ref'd on purpose: the bound must fire even when nothing else keeps the loop alive
        // (an unref'd timer left `await withExportTimeout(never)` unsettled → process exit 13).
        timer = setTimeout(() => reject(new ExportTimeoutError(delay)), delay)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ── PPTX object-level inspection (issue #7 R22) ──
// A deck can silently degrade to one full-page picture per slide (rasterized path) with no editable
// text at all; nothing in the old payload said so. Count the objects in the produced package and let
// the caller LABEL the result `imageOnly` — never fail the export for it.
export interface PptxInspection {
  pages: number
  textObjects: number
  texts: number
  shapes: number
  pictures: number
  imageOnly: boolean
  /**
   * issue #14: pictures whose own area is >= `PPTX_COVER_THRESHOLD` of the slide canvas. This — not
   * `pictures >= pages` — is what marks a deck as "covered" (full-page image over the text).
   */
  coveredPictures: number
  /** Largest single-picture coverage ratio observed (0 when nothing was measurable). */
  maxCoverage: number
  /** The slide canvas read from `p:sldSz` (EMU); `null` when the part or its geometry is absent. */
  canvas: { cx: number; cy: number } | null
  /**
   * True when `p:sldSz` is missing/unparseable. Coverage is then UNKNOWN — we deliberately do NOT
   * label the deck covered (a false "covered" is worse than a missed one), and this field records
   * the situation for diagnosis.
   */
  canvasMissing: boolean
  /**
   * Pictures whose coverage could not be computed: their own `<a:ext cx cy>` was absent/unparseable,
   * or the slide canvas was unknown. Diagnostic only — such a picture never counts as covered.
   */
  picturesWithoutGeometry: number
}

// issue #14: a rasterized/degraded deck carries one picture that fills the slide (coverage ~1.0);
// a normal deck may carry a decorative inline picture (measured on the reporter's deck: a 64x64
// image on a 1280x720 canvas = 0.005% of the area). 0.7 sits far above decorative art and far
// enough below a true full-bleed raster (which is ~1.0, or larger when the picture overflows) that
// small crop/rounding differences do not flip the label.
export const PPTX_COVER_THRESHOLD = 0.7

const PPTX_SLIDE_RE = /^ppt\/slides\/slide\d+\.xml$/
const PPTX_PRESENTATION_PART = 'ppt/presentation.xml'

/** Pull integer `cx`/`cy` (EMU) out of an attribute string, in either order; null if unusable. */
function parseEmuExtent(attrs: string): { cx: number; cy: number } | null {
  const cx = /(?:^|\s)cx="(\d+)"/.exec(attrs)
  const cy = /(?:^|\s)cy="(\d+)"/.exec(attrs)
  if (!cx || !cy) return null
  const w = Number(cx[1])
  const h = Number(cy[1])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return { cx: w, cy: h }
}

/** The slide canvas declared by `p:sldSz` (EMU), or null when the presentation part is silent. */
function parseSlideCanvas(presentationXml: string): { cx: number; cy: number } | null {
  const m = /<p:sldSz\b([^>]*?)\/?>/.exec(presentationXml)
  return m ? parseEmuExtent(m[1]) : null
}

/**
 * The `<a:ext cx cy>` of every `<p:pic>` on a slide, in document order (null when unreadable).
 * `<a:ext>` also appears inside `<a:extLst>` with a `uri` and no geometry, so only a matching pair
 * of positive `cx`/`cy` counts.
 */
function pictureExtents(slideXml: string): Array<{ cx: number; cy: number } | null> {
  const out: Array<{ cx: number; cy: number } | null> = []
  const picRe = /<p:pic\b[^>]*>([\s\S]*?)<\/p:pic>/g
  let pic: RegExpExecArray | null
  while ((pic = picRe.exec(slideXml))) {
    const extRe = /<a:ext\b([^>]*?)\/?>/g
    let ext: RegExpExecArray | null
    let extent: { cx: number; cy: number } | null = null
    while ((ext = extRe.exec(pic[1]))) {
      extent = parseEmuExtent(ext[1])
      if (extent) break
    }
    out.push(extent)
  }
  return out
}

export async function inspectPptxBuffer(buffer: Buffer): Promise<PptxInspection> {
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(buffer)
  const slideNames = Object.keys(zip.files).filter((n) => PPTX_SLIDE_RE.test(n))
  const presentationXml = await zip.file(PPTX_PRESENTATION_PART)?.async('string')
  const canvas = presentationXml ? parseSlideCanvas(presentationXml) : null
  const canvasArea = canvas ? canvas.cx * canvas.cy : 0
  let textObjects = 0
  let texts = 0
  let shapes = 0
  let pictures = 0
  let coveredPictures = 0
  let maxCoverage = 0
  let picturesWithoutGeometry = 0
  for (const name of slideNames) {
    const xml = await zip.file(name)?.async('string')
    if (!xml) continue
    // `[ >]` keeps `<p:spTree>` / `<p:spPr>` out of the `<p:sp>` count.
    textObjects += (xml.match(/<p:txBody[ >]/g) ?? []).length
    texts += (xml.match(/<a:t[ >/]/g) ?? []).length
    shapes += (xml.match(/<p:sp[ >]/g) ?? []).length
    pictures += (xml.match(/<p:pic[ >]/g) ?? []).length
    for (const ext of pictureExtents(xml)) {
      // Unknown canvas OR unreadable picture geometry → coverage cannot be computed: never covered.
      if (!ext || canvasArea <= 0) {
        picturesWithoutGeometry++
        continue
      }
      const coverage = (ext.cx * ext.cy) / canvasArea
      if (coverage > maxCoverage) maxCoverage = coverage
      if (coverage >= PPTX_COVER_THRESHOLD) coveredPictures++
    }
  }
  const pages = slideNames.length
  // imageOnly keeps its original meaning: no editable text at all, OR a text-bearing deck that is
  // actually covered by a full-page picture. `pictures >= pages` alone no longer triggers it.
  const imageOnly = pages > 0 && (textObjects === 0 || coveredPictures > 0)
  return {
    pages,
    textObjects,
    texts,
    shapes,
    pictures,
    imageOnly,
    coveredPictures,
    maxCoverage,
    canvas,
    canvasMissing: canvasArea <= 0,
    picturesWithoutGeometry,
  }
}

/** The label is diagnostics: a package we cannot read must not fail the export (fail-open, loud). */
async function inspectPptxSafe(buffer: Buffer): Promise<PptxInspection | undefined> {
  try {
    return await inspectPptxBuffer(buffer)
  } catch (e) {
    console.warn('[export] pptx inspection failed:', (e as Error)?.message ?? String(e))
    return undefined
  }
}

// ── Image helpers (F2) ──
const IMAGE_ALLOWED_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg'])

function mimeToImageExt(mime: string): string | null {
  const m = mime.toLowerCase().split(';')[0].trim()
  switch (m) {
    case 'image/png': return 'png'
    case 'image/jpeg':
    case 'image/jpg': return 'jpg'
    case 'image/gif': return 'gif'
    case 'image/bmp': return 'bmp'
    case 'image/webp': return 'webp'
    case 'image/svg+xml': return 'svg'
    default: return null
  }
}

// ── Filename sanitizer ──

const ILLEGAL_CHARS_RE = /[\\/:*?"<>|\x00-\x1f]/g

function sanitizeFilename(title: string): string {
  let safe = title.replace(ILLEGAL_CHARS_RE, '')
  // Trim leading/trailing dots and spaces
  safe = safe.replace(/^[. ]+/, '').replace(/[. ]+$/, '')
  if (safe.length === 0) return 'artifact'
  return safe
}

// ── Export filename ──
// An artifact's `title` already contains its extension (the chat card shows "notes.md"),
// so naively appending the target ext yields a doubled extension (报告.docx.docx).
// REPLACE the trailing extension instead of stacking it.
const TRAILING_EXT_RE = /(?:\.[^.\s]*)?[.\s]*$/

export function exportFileName(title: string | undefined, ext: string, fallback = 'artifact'): string {
  // `title` can carry path structure — an imported file's name may be "a/b.md", "../../x" or
  // "C:\Users\y\x.docx" — and it flows straight into dialog defaultPath, which would point the
  // save dialog outside the intended directory. Keep only the last real path segment
  // (dropping empty / "." / ".." traversal segments) so the result is always a plain file name.
  const leaf = (title ?? '').split(/[\\/]/).filter((s) => s !== '' && s !== '.' && s !== '..').pop() ?? ''
  // Drop only the last extension (and any trailing dot/space: "notes." → "notes"), then append.
  // Leading dots are a NAME, not an extension, so they are held back first: that keeps dotfiles
  // ("..hidden" → ".hidden.pdf") while a dots-only/empty base (".", "..", "...") still falls back.
  const body = leaf.replace(/^\.+/, '').replace(TRAILING_EXT_RE, '')
  const base = (leaf.startsWith('.') ? '.' : '') + body
  return `${body ? base : fallback}.${ext}`
}

// ── Resolve export format ──

export function resolveExportFormat(
  doc: ArtifactDocumentType,
  binary: boolean,
  ext?: string,
): ExportFormat {
  switch (doc.content.format) {
    case 'document': {
      // ponytail: ext overrides sourcePath; keeps txt/json/js md routing simple. Add more exts when menus need them.
      if (ext === 'docx') return { ext: 'docx', binary: true }
      if (ext === 'md') return { ext: 'md', binary: false }
      const src = typeof doc.sourcePath === 'string' ? extname(doc.sourcePath).replace(/^\./, '').toLowerCase() : ''
      if (src === 'txt' || src === 'json' || src === 'js') return { ext: src, binary: false }
      return { ext: 'md', binary: false }
    }
    case 'word':
      if (ext === 'md') return { ext: 'md', binary: false }
      if (ext === 'docx') return { ext: 'docx', binary: true }
      return { ext: 'docx', binary: true }
    case 'deck':
      if (ext === 'pdf') return { ext: 'pdf', binary: true }
      if (ext === 'pptx') return { ext: 'pptx', binary: true }
      return { ext: 'pptx', binary: true }
    case 'doc':
      if (ext === 'md') return { ext: 'md', binary: false }
      if (ext === 'docx') return { ext: 'docx', binary: true }
      return { ext: 'docx', binary: true }
    case 'sheet': {
      // ponytail: sheet single ext override; binary flag fallback kept simple.
      if (ext === 'csv') return { ext: 'csv', binary: false }
      if (ext === 'xlsx') return { ext: 'xlsx', binary: true }
      return { ext: 'xlsx', binary: true }
    }
    case 'spreadsheet': {
      if (ext === 'csv') return { ext: 'csv', binary: false }
      if (ext === 'xlsx') return { ext: 'xlsx', binary: true }
      return binary ? { ext: 'xlsx', binary: true } : { ext: 'csv', binary: false }
    }
    case 'html': {
      // ponytail: html never exports as html file; pdf default. Add html ext when menu needs it.
      if (ext === 'pptx') return { ext: 'pptx', binary: true }
      if (ext === 'pdf') return { ext: 'pdf', binary: true }
      return { ext: 'pdf', binary: true }
    }
    case 'pdf':
      return { ext: 'pdf', binary: true }
    case 'file': {
      const e = extname(doc.content.path).replace(/^\./, '').toLowerCase() || 'bin'
      return { ext: e, binary: true }
    }
    case 'image': {
      const c = doc.content as { format: 'image'; path?: string; dataUrl?: string }
      if (typeof c.path === 'string' && c.path) {
        const e = extname(c.path).replace(/^\./, '').toLowerCase()
        if (e && IMAGE_ALLOWED_EXTS.has(e)) return { ext: e, binary: true }
        return { ext: 'bin', binary: true }
      }
      if (typeof c.dataUrl === 'string' && c.dataUrl) {
        const comma = c.dataUrl.indexOf(',')
        const header = comma === -1 ? c.dataUrl : c.dataUrl.slice(0, comma)
        const mimeMatch = /^data:([^;,]+)/i.exec(header)
        const mime = mimeMatch ? mimeMatch[1] : ''
        const mapped = mime ? mimeToImageExt(mime) : null
        return { ext: mapped ?? 'bin', binary: true }
      }
      throw new Error('Image artifact has no source')
    }
    default:
      throw new Error(`Unsupported artifact format: ${(doc.content as { format: string }).format}`)
  }
}

// ── CSV quoting (RFC4180-ish) ──

function csvQuote(value: string): string {
  // Mitigate CSV injection: prefix with single quote when first char is a formula trigger
  // Ref: OWASP CSV Injection
  // Exempt plain numbers: '-5' is data, not a formula, and prefixing it silently turns the
  // number into text for every downstream CSV parser (Excel/Sheets/pandas).
  // '-5%' / '-$5' are NOT exempt — those need a real expression parser, which is out of scope.
  const isNumber = value.length > 0 && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value.trim())
  const dangerous = value.length > 0 && /^[=+\-@\t]/.test(value)
  let safe = dangerous && !isNumber ? `'${value}` : value
  if (!safe.includes(',') && !safe.includes('"') && !safe.includes('\n') && !safe.includes('\r')) {
    return safe
  }
  return `"${safe.replace(/"/g, '""')}"`
}

// ── Legacy `spreadsheet` content → SheetModel ──
// The legacy shape ({ columns, rows }) has no cell/coordinate model, so map it positionally:
// header row is row 1, data rows follow. Every cell (including empty strings) is emitted so row
// structure — and therefore the sheet's dimensions — survives the round trip instead of collapsing.

function colLetterOf(index: number): string {
  let n = index
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

function spreadsheetToSheetModel(columns: string[], rows: string[][]): SheetModel {
  const cells: SheetCell[] = []
  let maxRow = 0
  let maxCol = 0
  const put = (row: number, col: number, v: string): void => {
    cells.push({ ref: `${colLetterOf(col)}${row + 1}`, row, col, value: { t: 's', v } })
    if (row > maxRow) maxRow = row
    if (col > maxCol) maxCol = col
  }
  columns.forEach((header, c) => put(0, c, header))
  rows.forEach((dataRow, ri) => dataRow.forEach((v, c) => put(ri + 1, c, v)))
  return { version: 1, sheets: [{ name: 'Sheet1', cells, maxRow, maxCol }] }
}

// ── Main export ──

export async function exportArtifactFile(
  doc: ArtifactDocumentType,
  opts?: { binary?: boolean; ext?: string },
): Promise<ExportResult> {
  const binary = opts?.binary ?? false
  const ext = opts?.ext
  const format = resolveExportFormat(doc, binary, ext)
  const safeName = sanitizeFilename(doc.title)

  if (doc.content.format === 'file') {
    const abs = resolveArtifactPathForSession(doc.content.path, doc.sessionId)
    if (!existsSync(abs)) throw new Error('File not found')
    const buffer = readFileSync(abs)
    const e = extname(abs).replace(/^\./, '') || 'bin'
    return { filename: `${safeName}.${e}`, ext: e, buffer }
  }

  if (doc.content.format === 'image') {
    const c = doc.content as { format: 'image'; path?: string; dataUrl?: string }
    if (typeof c.path === 'string' && c.path) {
      const abs = resolveArtifactPathForSession(c.path, doc.sessionId)
      if (!existsSync(abs)) throw new Error('File not found')
      const buffer = readFileSync(abs)
      return { filename: `${safeName}.${format.ext}`, ext: format.ext, buffer }
    }
    if (typeof c.dataUrl === 'string' && c.dataUrl) {
      const comma = c.dataUrl.indexOf(',')
      if (comma === -1) throw new Error('Image artifact has no source')
      const b64 = c.dataUrl.slice(comma + 1)
      const buffer = Buffer.from(b64, 'base64')
      return { filename: `${safeName}.${format.ext}`, ext: format.ext, buffer }
    }
    throw new Error('Image artifact has no source')
  }

  switch (format.ext) {
    // ── DOCX ──
    case 'docx': {
      if ((doc.content as { format: string }).format === 'doc') {
        const { docToDocx } = await import('./docxOoxml')
        const m = (doc.content as { format: 'doc'; doc: import('./officeModel').DocModel }).doc
        const docxBuf = await docToDocx(m)
        return { filename: `${safeName}.docx`, ext: 'docx', buffer: docxBuf }
      }
      let markdown: string
      if (doc.content.format === 'html') {
        const TurndownService = (await import('turndown')).default
        const td = new TurndownService({
          headingStyle: 'atx',
          bulletListMarker: '-',
          codeBlockStyle: 'fenced',
          emDelimiter: '*',
        })
        markdown = td.turndown(doc.content.html)
      } else if (doc.content.format === 'word' || doc.content.format === 'document') {
        markdown = doc.content.markdown
      } else {
        throw new Error('Content format mismatch for docx export')
      }
      const { markdownToDocxBuffer } = await import('./exportFormats')
      const buf = await markdownToDocxBuffer(markdown)
      return { filename: `${safeName}.docx`, ext: 'docx', buffer: buf }
    }

    // ── XLSX ──
    case 'xlsx': {
      if (doc.content.format === 'sheet') {
        const { sheetToXlsx } = await import('./xlsxOoxml')
        const buf = await sheetToXlsx(doc.content.sheet)
        return { filename: `${safeName}.xlsx`, ext: 'xlsx', buffer: buf }
      }
      if (doc.content.format !== 'spreadsheet') {
        throw new Error('Content format mismatch for xlsx export')
      }
      // Legacy `spreadsheet` content goes through the same validated writer as `sheet` content.
      // ExcelJS's styles.xml puts an empty <ext/> inside <extLst>, which Excel tolerates but strict
      // ISO-IEC29500 validation (and picky third-party consumers) rejects — so it is not used to
      // write xlsx here any more. CSV (`officeHtmlSanitize.ts`) is unaffected.
      const { sheetToXlsx } = await import('./xlsxOoxml')
      const buf = await sheetToXlsx(spreadsheetToSheetModel(doc.content.columns, doc.content.rows))
      return { filename: `${safeName}.xlsx`, ext: 'xlsx', buffer: buf }
    }

    // ── MD / TXT / JSON (document markdown bytes, original ext) ──
    case 'md':
    case 'txt':
    case 'json': {
      const fmt = doc.content.format
      if (fmt !== 'document' && fmt !== 'word') {
        throw new Error(`Content format mismatch for ${format.ext} export`)
      }
      const buf = Buffer.from((doc.content as { markdown: string }).markdown, 'utf-8')
      return { filename: `${safeName}.${format.ext}`, ext: format.ext, buffer: buf }
    }

    // ── CSV ──
    case 'csv': {
      if (doc.content.format !== 'spreadsheet') {
        throw new Error('Content format mismatch for csv export')
      }
      const lines: string[] = []
      // Header
      lines.push(doc.content.columns.map(csvQuote).join(','))
      // Rows
      for (const row of doc.content.rows) {
        lines.push(row.map(csvQuote).join(','))
      }
      const buf = Buffer.from(lines.join('\r\n') + '\r\n', 'utf-8')
      return { filename: `${safeName}.csv`, ext: 'csv', buffer: buf }
    }

    // HTML is NOT an export target: the menu never offers it and the `artifact:export` allowlist is
    // ['pdf','pptx','docx','md','csv','xlsx'], so this branch was unreachable (removed 2026-09-16).

    // ── PPTX (deck → pptxOoxml, html → htmlToPptxBuffer) ──
    case 'pptx': {
      if ((doc.content as { format: string }).format === 'deck') {
        const { deckToPptx } = await import('./pptxOoxml')
        const deck = (doc.content as { format: 'deck'; deck: import('./officeModel').DeckModel }).deck
        // ponytail: artifactId available on doc.id; readMediaFile is content-addressed + bounded; non-fatal — placeholders on miss. Upgrade when sidecars grow >64MB (paginate).
        const tPptx = Date.now()
        let pptxBuf: Buffer
        try {
          const { readMediaFile } = await import('./pptxMedia')
          pptxBuf = await deckToPptx(deck, { artifactId: doc.id, readMedia: (ref: string) => readMediaFile(doc.id, ref) })
        } catch {
          pptxBuf = await deckToPptx(deck)
        }
        return { filename: `${safeName}.pptx`, ext: 'pptx', buffer: pptxBuf, pptx: await inspectPptxSafe(pptxBuf) }
      }
      if (doc.content.format === 'html') {
        const { htmlToPptxBuffer } = await import('./exportFormats')
        const pptxBuf = await htmlToPptxBuffer(doc.content.html)
        return { filename: `${safeName}.pptx`, ext: 'pptx', buffer: pptxBuf, pptx: await inspectPptxSafe(pptxBuf) }
      }
      throw new Error('Content format mismatch for pptx export')
    }

    // ── PDF ──
    case 'pdf': {
      // Deck/HTML -> PDF keeps the deck fonts: the deck CSS @imports remote families and the print
      // window (javascript:false) would fall back to the system stack. Inlining them as data: URLs is
      // bounded + disk-cached, and measured to work with printBackground (3s, 13 embedded subsets,
      // Noto Sans SC present). Always on: exports must keep the editor fonts.
      const withDeckFonts = async (page: string): Promise<string> => {
        try {
          const { collectDeckWebfonts, inlineWebfonts } = await import('./deckFonts')
          return inlineWebfonts(page, await collectDeckWebfonts(page))
        } catch {
          return page
        }
      }

      if ((doc.content as { format: string }).format === 'deck') {
        const deck = (doc.content as { format: 'deck'; deck: import('./officeModel').DeckModel }).deck
        const { renderDeck } = await import('./renderDeck')
        let html: string
        try {
          const { readMediaFile } = await import('./pptxMedia')
          const cache = new Map<string, string>()
          const refs = new Set<string>()
          for (const s of deck.slides ?? []) {
            for (const b of (s as unknown as { blocks: unknown[] }).blocks ?? []) {
              const r = (b as Record<string, unknown>).mediaRef
              if (typeof r === 'string' && r) refs.add(r)
              const f = (b as Record<string, unknown>).fill as Record<string, unknown> | undefined
              const fr = f?.mediaRef
              if (typeof fr === 'string' && fr) refs.add(fr)
            }
          }
          for (const ref of refs) {
            try {
              const bytes = await readMediaFile(doc.id, ref)
              if (bytes) {
                const ext2 = ref.split('.').pop()?.toLowerCase() ?? 'png'
                const mimeMap: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml' }
                const mime = mimeMap[ext2] ?? 'image/png'
                cache.set(ref, `data:${mime};base64,${bytes.toString('base64')}`)
              }
            } catch {}
          }
          html = renderDeck(deck, { mediaDataUri: (ref: string) => cache.get(ref) ?? null })
        } catch {
          html = renderDeck(deck)
        }
        const inlined = await withDeckFonts(html)
        const { ensureHtmlPdfGenerated } = await import('./pdf/generate')
        // deck → PDF: pass the 'deck' print profile so one slide lands per page at the
        // slide aspect ratio (1280x720, no margin). Preferring the CSS page size makes
        // the profile's @page size/margins actually win over the printToPDF default.
        const result = await ensureHtmlPdfGenerated(
          { id: doc.id, html: inlined },
          { ...CSS_PAGE_OPTS, format: 'deck' },
        )
        const abs = resolveArtifactPath(result.pdfFile)
        const buffer = readFileSync(abs)
        return { filename: `${safeName}.pdf`, ext: 'pdf', buffer }
      }
      if (doc.content.format === 'html') {
        // HTML artifact → PDF via hidden BrowserWindow printToPDF.
        // A deck (html-ppt: <section class="slide"> on a fixed canvas) states its own canvas as
        // --deck-w/--deck-h but ships no print CSS, so this path used to land on Chromium's default
        // A4 portrait sheet (measured 596x843pt) while the PPTX export honoured 16:9 (measured
        // 12192000x6858000 EMU). Declare the page size, then ask printToPDF to prefer it. Arbitrary
        // author HTML keeps the neutral default: deckPrintCss returns null unless .slide sections exist.
        //
        // Imported pptx-converted decks declare their own @page (deckPrintCss returns null) and have
        // no .deck wrapper, so the deck signal must come from isRasterPdfDeck - passing format:'deck'
        // keeps the vector fallback footer-free and CSS-page-sized, and lets the raster path capture
        // the wrapper-less sections.
        const printCss = deckPrintCss(doc.content.html)
        const baseHtml = printCss ? injectHeadStyle(doc.content.html, printCss) : doc.content.html
        const html = await withDeckFonts(baseHtml)
        const { ensureHtmlPdfGenerated, isRasterPdfDeck } = await import('./pdf/generate')
        const isDeck = isRasterPdfDeck(doc.content.html)
        const result = await ensureHtmlPdfGenerated(
          { id: doc.id, html },
          isDeck ? { ...CSS_PAGE_OPTS, format: 'deck' } : printCss ? { preferCssPageSize: true } : undefined,
        )
        const abs = resolveArtifactPath(result.pdfFile)
        const buffer = readFileSync(abs)
        return { filename: `${safeName}.pdf`, ext: 'pdf', buffer }
      }
      if (doc.content.format !== 'pdf') {
        throw new Error('Content format mismatch for pdf export')
      }
      // Resolve the PDF file path: use stored pdfFile if available and exists;
      // otherwise regenerate from markdown.
      let pdfFileRel = doc.content.pdfFile ?? null
      if (pdfFileRel) {
        const abs = resolveArtifactPath(pdfFileRel)
        if (!existsSync(abs)) pdfFileRel = null
      }
      if (!pdfFileRel) {
        // Regenerate PDF from markdown
        const { ensurePdfGenerated } = await import('./pdf/generate')
        const result = await ensurePdfGenerated({
          id: doc.id,
          markdown: doc.content.markdown,
          pdfFile: doc.content.pdfFile,
        })
        pdfFileRel = result.pdfFile
      }
      const abs = resolveArtifactPath(pdfFileRel)
      const buffer = readFileSync(abs)
      return { filename: `${safeName}.pdf`, ext: 'pdf', buffer }
    }

    default:
      throw new Error(`Unsupported export ext: ${format.ext}`)
  }
}
