import type { ArtifactDocumentType } from './schema'
import { FatiaoErrorCode, fatiaoCodeOf, fatiaoCodedError } from '@fatiao/shared'
import type { SheetCell, SheetModel } from './officeModel'
import { deckPrintCss, injectHeadStyle, collectDegradations, recordDegradation, type Degradation } from './exportFormats'
import { planPdfExport, OFFICE_SOURCE_EXTS, type FidelityPdfExportOptions } from './officeIngest'
import { resolveArtifactPath, resolveArtifactPathForSession } from './store'
import { existsSync, readFileSync, statSync } from 'fs'
import { dirname, extname } from 'path'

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
  /**
   * P0-B4: fail-open degradations, counted per kind (empty array = clean export). Never a reason to
   * fail the export — the renderer only LABELS it (same shape of contract as `pptx.imageOnly`).
   */
  degradations: Degradation[]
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

/**
 * Default wall-clock cap for ONE export request (enqueue → bytes): 4× the per-render bound.
 *
 * P0-B3: the per-render deadline only bounds the actual render. A serial queue (pdf/generate.ts)
 * can still be made unbounded by a long run of items that each finish just under the deadline — so
 * every request also gets a hard total cap, measured from the moment it was submitted. It is
 * deliberately separate from `FATIAO_EXPORT_TIMEOUT_MS` (render bound): the total must be ≥ one
 * render bound or a legitimate render could never finish.
 *
 * `FATIAO_EXPORT_TOTAL_TIMEOUT_MS` overrides it (`0` = no bound). Unset ⇒ the derived default.
 * `FATIAO_EXPORT_TIMEOUT_MS=0` (the documented "no bound" escape hatch) also disables the derived
 * total (0) — "no bound" was the user's explicit choice, not an invitation to bound the queue.
 */
export const EXPORT_TOTAL_TIMEOUT_FACTOR = 4

export function resolveExportTotalTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const perCall = resolveExportTimeoutMs(env)
  const fallback = perCall > 0 ? Math.min(perCall * EXPORT_TOTAL_TIMEOUT_FACTOR, MAX_TIMER_MS) : 0
  const raw = (env.FATIAO_EXPORT_TOTAL_TIMEOUT_MS ?? '').trim()
  if (raw === '') return fallback
  const n = Number(raw)
  // Same validation as the per-render bound: whole ms only, 0 = the only "no bound" value.
  if (!Number.isInteger(n) || n < 0) return fallback
  return Math.min(n, MAX_TIMER_MS)
}

/** Format an ms budget the way the error text does (sub-second stays in ms, never \"0 秒\"). */
function fmtMs(ms: number): string {
  return ms < 1000 ? `${ms} 毫秒` : `${Math.round(ms / 1000)} 秒`
}

/**
 * Thrown when an export/render bound fires. Message is already user-facing (main-process messages
 * are zh). `queueMs` / `runMs` separate the two things the old message conflated: a request that
 * waited in the serialized render queue is NOT the same as a render that ran too long.
 */
export class ExportTimeoutError extends Error {
  /** ms this request waited in the serialized queue before its render started (0 = ran at once). */
  readonly queueMs: number
  /** ms the render actually ran (0 when the bound fired while the request was still queued). */
  readonly runMs: number
  constructor(ms: number, timing?: { queueMs?: number; runMs?: number }) {
    const queueMs = Math.max(0, Math.floor(timing?.queueMs ?? 0))
    const runMs = Math.max(0, Math.floor(timing?.runMs ?? 0))
    const where =
      queueMs > 0 && runMs > 0
        ? `排队 ${fmtMs(queueMs)} + 渲染 ${fmtMs(runMs)}，合计超过 ${fmtMs(ms)} 上限`
        : queueMs > 0
          ? `排队 ${fmtMs(queueMs)} 仍未轮到渲染（上限 ${fmtMs(ms)}）`
          : `运行 ${fmtMs(runMs > 0 ? runMs : ms)} 超过上限 ${fmtMs(ms)}`
    super(`导出超时：${where}，已停止等待。请重试，或改用其他格式导出。`)
    this.name = 'ExportTimeoutError'
    this.queueMs = queueMs
    this.runMs = runMs
  }
}

/**
 * Thrown into a canceled export call so the IPC handler answers `{canceled:true}` instead of writing
 * a file. Never shown to the user: a cancel is a SUCCESS (no file produced), not a failure.
 */
export class ExportCanceledError extends Error {
  constructor() {
    super('导出已取消。')
    this.name = 'ExportCanceledError'
  }
}

// issue #154 (c): "cancel" stops the WAITING, not the RENDER.
// ponytail: cancel = stop waiting + never write the file; the render keeps running.
// ceiling: Chromium's printToPDF / deck raster capture expose no abort from Electron, and
// `pdf/generate.ts`'s serialized queue only advances when its item SETTLES — so cutting the chain
// on cancel would start the next item in parallel with the still-running render. A canceled export
// therefore keeps its queue slot (and may keep burning CPU) until the render finishes or the
// per-render bound fires; only the file write is prevented. This is the honest limit issue #154
// names. Upgrade path: thread a per-run AbortSignal through `exportArtifactFile` once Electron
// exposes an abort for printToPDF / raster capture, then cut the queue chain on cancel.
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
        // This is the CALLER-level wall-clock bound: no queue visibility here, so the reported
        // run time is the nominal bound (the queue itself reports true queueMs/runMs).
        timer = setTimeout(() => reject(new ExportTimeoutError(delay, { runMs: delay })), delay)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ── Serialized render queue with honest deadline accounting (P0-B3) ──
// The old bound armed at CALL time while the render ran inside pdf/generate.ts's serialized queue:
// on a busy queue the second export was declared timed out before it had rendered a page, and the
// message blamed the render for the waiting. Here the per-item deadline starts when the item's
// work actually STARTS; the wait is reported separately as `queueMs`. A per-item `totalMs` cap
// (armed at enqueue) keeps the queue bounded even when no single item stalls.
//
// The clock is injectable so the accounting can be asserted deterministically — see
// exportTimeoutQueueAccount.selfcheck.mjs (virtual clock + controllable fake renderers).
export interface DeadlineClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** Measured, not nominal: how long the request waited, and how long its work actually ran. */
export interface WorkAccounting {
  queueMs: number
  runMs: number
}

export interface DeadlineRun<T> extends WorkAccounting {
  value: T
}

const SYSTEM_CLOCK: DeadlineClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

export function createDeadlineQueue(clock: DeadlineClock = SYSTEM_CLOCK): {
  run<T>(fn: () => Promise<T>, opts?: { deadlineMs?: number; totalMs?: number }): Promise<DeadlineRun<T>>
} {
  // Serial chain: a task's successor only starts after the task's WORK settles (not after its
  // caller-visible promise rejects — otherwise a timed-out render would run in parallel).
  let tail: Promise<unknown> = Promise.resolve()

  function run<T>(fn: () => Promise<T>, opts?: { deadlineMs?: number; totalMs?: number }): Promise<DeadlineRun<T>> {
    const now = clock.now.bind(clock)
    const queuedAt = now()
    const deadlineMs = Math.max(0, Math.floor(opts?.deadlineMs ?? 0))
    const totalMs = Math.max(0, Math.floor(opts?.totalMs ?? 0))

    let resolveVisible!: (v: DeadlineRun<T>) => void
    let rejectVisible!: (e: unknown) => void
    const visible = new Promise<DeadlineRun<T>>((res, rej) => {
      resolveVisible = res
      rejectVisible = rej
    })

    let startedAt: number | null = null
    let renderTimer: unknown = null
    let totalTimer: unknown = null
    let visibleSettled = false
    const settleVisible = (ok: boolean, v: unknown): void => {
      if (visibleSettled) return
      visibleSettled = true
      if (totalTimer != null) clock.clearTimeout(totalTimer)
      if (renderTimer != null) clock.clearTimeout(renderTimer)
      if (ok) resolveVisible(v as DeadlineRun<T>)
      else rejectVisible(v)
    }

    // Total cap armed at ENQUEUE, so it also bounds a request whose predecessor poisoned the chain
    // (a stalled printToPDF is not cancellable and never advances it).
    if (totalMs > 0) {
      totalTimer = clock.setTimeout(() => {
        const elapsed = Math.max(0, Math.floor(now() - queuedAt))
        const runMs = startedAt == null ? 0 : Math.max(0, Math.min(elapsed, Math.floor(now() - startedAt)))
        settleVisible(false, new ExportTimeoutError(totalMs, { queueMs: Math.max(0, elapsed - runMs), runMs }))
      }, Math.min(totalMs, MAX_TIMER_MS))
    }

    const completion = tail.then(async () => {
      const waited = Math.max(0, Math.floor(now() - queuedAt))
      if (totalMs > 0 && waited >= totalMs) {
        // Gave up while queued: do not run the work at all (the caller already saw the timeout).
        settleVisible(false, new ExportTimeoutError(totalMs, { queueMs: waited, runMs: 0 }))
        return
      }
      startedAt = now()
      const queueMs = Math.max(0, Math.floor(startedAt - queuedAt))
      // Never let the render bound exceed what the total cap still allows.
      const runBound =
        totalMs > 0 ? Math.min(deadlineMs > 0 ? deadlineMs : totalMs, Math.max(1, totalMs - queueMs)) : deadlineMs
      const work = fn()
      if (runBound > 0) {
        renderTimer = clock.setTimeout(() => {
          const runMs = Math.max(0, Math.floor(now() - (startedAt as number)))
          settleVisible(false, new ExportTimeoutError(runBound, { queueMs, runMs }))
        }, Math.min(runBound, MAX_TIMER_MS))
      }
      try {
        const value = await work
        settleVisible(true, { value, queueMs, runMs: Math.max(0, Math.floor(now() - (startedAt as number))) })
      } catch (e) {
        settleVisible(false, e)
      }
    })
    tail = completion.then(
      () => {},
      () => {},
    )
    return visible
  }

  return { run }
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
  // The extension may arrive with its leading dot (`extname()` returns `.pdf`), empty, or with
  // stray separators. Normalise it to a bare suffix so the name never becomes `Final Report..pdf`
  // or `My Notes.`.
  const cleanExt = String(ext ?? '').replace(/^\.+/, '').replace(/[\x00-\x1f\\/:*?"<>|]+/g, '').replace(/[. ]+$/, '')
  // `title` can carry path structure — an imported file's name may be "a/b.md", "../../x" or
  // "C:\Users\y\x.docx" — and it flows straight into dialog defaultPath, which would point the
  // save dialog outside the intended directory. Keep only the last real path segment
  // (dropping empty / "." / ".." traversal segments) so the result is always a plain file name.
  const leaf = (title ?? '').split(/[\\/]/).filter((s) => s !== '' && s !== '.' && s !== '..').pop() ?? ''
  // Windows-illegal characters are replaced, control characters stripped, and trailing dots /
  // spaces trimmed (Windows refuses to create names ending with either).
  const cleaned = leaf.replace(/[\x00-\x1f]/g, '').replace(/[\\/:*?"<>|]/g, '_')
  // Drop only the last extension (and any trailing dot/space: "notes." → "notes"), then append.
  // Leading dots are a NAME, not an extension, so they are held back first: that keeps dotfiles
  // ("..hidden" → ".hidden.pdf") while a dots-only/empty base (".", "..", "...") still falls back.
  const body = cleaned.replace(/^\.+/, '').replace(TRAILING_EXT_RE, '')
  let base = ((cleaned.startsWith('.') ? '.' : '') + body).replace(/[. ]+$/g, '')
  if (!body) base = ''
  if (!base || /^\.+$/.test(base)) base = fallback
  // Windows reserved device basenames (CON, PRN, AUX, NUL, COM1-9, LPT1-9) cannot be created;
  // prefixing keeps the readable name while avoiding the device collision.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base = `_${base}`
  return cleanExt ? `${base}.${cleanExt}` : base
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
      // P1-D1: `pdf` is a first-class target now. For an imported .docx this is the engine road
      // (decided by `planPdfExport` inside the pdf branch); for md we authored it stays printToPDF.
      if (ext === 'pdf') return { ext: 'pdf', binary: true }
      if (ext === 'docx') return { ext: 'docx', binary: true }
      if (ext === 'md') return { ext: 'md', binary: false }
      const src = typeof doc.sourcePath === 'string' ? extname(doc.sourcePath).replace(/^\./, '').toLowerCase() : ''
      if (src === 'txt' || src === 'json' || src === 'js') return { ext: src, binary: false }
      return { ext: 'md', binary: false }
    }
    case 'word':
      if (ext === 'pdf') return { ext: 'pdf', binary: true }
      if (ext === 'md') return { ext: 'md', binary: false }
      if (ext === 'docx') return { ext: 'docx', binary: true }
      return { ext: 'docx', binary: true }
    case 'deck':
      if (ext === 'pdf') return { ext: 'pdf', binary: true }
      if (ext === 'pptx') return { ext: 'pptx', binary: true }
      return { ext: 'pptx', binary: true }
    case 'doc':
      if (ext === 'pdf') return { ext: 'pdf', binary: true }
      if (ext === 'md') return { ext: 'md', binary: false }
      if (ext === 'docx') return { ext: 'docx', binary: true }
      return { ext: 'docx', binary: true }
    case 'sheet': {
      // ponytail: sheet single ext override; binary flag fallback kept simple.
      // P1-D1: pdf reaches the print profile `sheet` in wrapHtml.ts, which until now was unreachable
      // (its own comment says so) — this is the caller change it was kept for.
      if (ext === 'pdf') return { ext: 'pdf', binary: true }
      if (ext === 'csv') return { ext: 'csv', binary: false }
      if (ext === 'xlsx') return { ext: 'xlsx', binary: true }
      return { ext: 'xlsx', binary: true }
    }
    case 'spreadsheet': {
      if (ext === 'pdf') return { ext: 'pdf', binary: true }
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
      // F1: for an imported Office file, the working file at `content.path` is a conversion product,
      // not the artifact — an explicitly requested ext different from the working file's own ext must
      // resolve to THAT ext (the save dialog and the resulting header must agree with the click).
      // pdf → engine road, pptx/docx/xlsx → preserved original; the switch rejects the rest with the
      // same coded error (see `originalOfficeBytes`), never a silent downgrade to `.tsx`.
      const office = officeSourceExt(doc)
      if (office && ext && ext !== e) {
        if (ext === 'pdf') return { ext: 'pdf', binary: true }
        if (ext === 'pptx' || ext === 'docx' || ext === 'xlsx') {
          if (ext === office.slice(1)) return { ext, binary: true }
          throw fatiaoCodedError(
            `原格式 ${office} 无法导出 ${ext} 原件（只有 .${ext} 源有这条导出路）`,
            FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT,
          )
        }
        if (ext === 'md' || ext === 'csv') return { ext, binary: false }
      }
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
      // 格式不支持：给错误打上码，IPC catch 据此回 E_ARTIFACT_UNSUPPORTED_FORMAT。
      throw fatiaoCodedError(`Unsupported artifact format: ${(doc.content as { format: string }).format}`, FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT)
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

/**
 * P1-D1: hand an imported-Office digest to the engine, INCLUDING its fail-open accounting.
 *
 * Called only when `planPdfExport` says the card came from somebody else's Office file, so this
 * function is the whole "engine road" as far as the renderer can tell. It never throws on an engine
 * problem: it records the `engine` degradation (P0-B4) and prints the `E_OFFICE_*` code to the log, so
 * the caller can fall through to the Chromium road and still produce a PDF. That is the deliberate
 * contract — the engine is a fidelity BONUS, not a promise, and a user who asked for a PDF must never
 * get an error dialog because a 145 MB payload was missing.
 *
 * Exported (not inlined into the `pdf` case) so the accounting can be asserted end-to-end without a
 * BrowserWindow — see officeFidelityPdf.selfcheck.mjs.
 */
export async function exportImportedOfficePdf(
  doc: ArtifactDocumentType,
  opts: FidelityPdfExportOptions = {},
): Promise<{ ok: true; buffer: Buffer; from: 'stored' | 'engine' } | { ok: false; code: string; message: string }> {
  const { fidelityPdfBytesForExport } = await import('./officeIngest')
  const res = await fidelityPdfBytesForExport(
    {
      id: doc.id,
      sessionId: doc.sessionId,
      sourcePath: doc.sourcePath,
      fidelityPdfRef: doc.fidelityPdfRef,
      // 2026-10-01: the import-time copy of the ORIGINAL — the normal road for a PDF export, since the
      // fidelity bypass is off by default. Absent on cards imported before the field existed.
      originalRef: doc.originalRef,
    },
    opts,
  )
  if (res.ok) return { ok: true, buffer: res.buffer, from: res.from }
  recordDegradation('engine')
  console.warn(`[export] engine fidelity PDF unavailable (${res.code}): ${res.message}`)
  return { ok: false, code: res.code, message: res.message }
}

// ── Imported-Office file cards (F1) ──

/**
 * The recorded 源格式 of an imported Office file, or `null` when the card is not one.
 *
 * Reads the same fact `planPdfExport` reads (`sourcePath`, written once by `importSessionCwdFile`) and
 * reuses `OFFICE_SOURCE_EXTS` instead of keeping a second list that could drift from the engine road.
 */
function officeSourceExt(doc: ArtifactDocumentType): string | null {
  const raw = typeof doc.sourcePath === 'string' ? doc.sourcePath : ''
  const ext = raw ? extname(raw).toLowerCase() : ''
  return OFFICE_SOURCE_EXTS.includes(ext) ? ext : null
}

/** `officeSourceExt` guard: a slides-project deck card's payload is `slides/<id>/index.tsx`. */
function isSlidesProjectDeck(doc: ArtifactDocumentType): boolean {
  const p = (doc.content as { path?: unknown }).path
  if (typeof p !== 'string' || !p) return false
  return /(?:^|\/)slides\/[^/]+\/index\.tsx$/.test(p.replace(/\\/g, '/'))
}

/** 2s slack absorbs fs timestamp granularity (and one file being written ms after the other). */
const DECK_EDIT_SLACK_MS = 2_000

/**
 * Did the user edit the project page after it was imported?
 *
 * Compares the page's mtime against the PRESERVED ORIGINAL's mtime — the one timestamp nothing
 * rewrites after import. `doc.updatedAt` would be wrong: `artifactUpdate`/lazy hydrate bump it, which
 * would hide a real edit behind a "not edited" verdict (that is the silent-rollback defect again).
 * Unreadable/absent original → fall back to the card stamp (best available signal).
 */
function deckEditedSinceImport(entryAbs: string, doc: ArtifactDocumentType): boolean {
  try {
    const ref = typeof doc.originalRef === 'string' ? doc.originalRef : ''
    // No preserved original ⇒ there is no wrong answer to suppress: `originalOfficeBytes` throws its
    // own coded error, so nothing can be silently lost and this gate must stay out of the way.
    if (!ref) return false
    const abs = resolveArtifactPath(ref)
    if (!abs || !existsSync(abs)) return false
    return statSync(entryAbs).mtimeMs > statSync(abs).mtimeMs + DECK_EDIT_SLACK_MS
  } catch {
    return false
  }
}

type WorkspaceDeckBytesFn = (doc: ArtifactDocumentType, format: 'pptx' | 'pdf') => Promise<Buffer | null>
let workspaceDeckBytesSeam: WorkspaceDeckBytesFn | null = null

/** Test seam: `null` restores the production road. */
export function setWorkspaceDeckBytesForTest(fn: WorkspaceDeckBytesFn | null): void {
  workspaceDeckBytesSeam = fn
}

/**
 * QA14 wave4 (MAC-D5 / MAC-C7): bytes for a slides-project deck card — the LIVE project page, not
 * the bytes the user imported.
 *
 * A `.pptx` import stores `content.path = <root>/slides/<id>/index.tsx` and keeps the source as
 * `originalRef`. `originalOfficeBytes()` therefore exported the ORIGINAL, so editing the deck in
 * the workbench and exporting from the card silently threw the edit away (measured: exported .pptx
 * md5 identical to the fixture while the page said `EDITED-DECK-TITLE-XYZ`).
 *
 * Reuses the one live-page export implementation (`workspaceExport.ts`, the `workspace:export`
 * road) — no second renderer.
 *
 * Three outcomes, and the split is the whole point:
 *  · bytes  — the rendered project (edits included)
 *  · null   — nothing rendered, and nothing was LOST: the unedited card keeps its documented
 *             preserved-original road, byte-identical and instant
 *  · THROW  — the page was EDITED but cannot be rendered here: refusing beats handing back the
 *             pre-edit original under a success toast (`deckEditedUnrenderable`)
 */
async function workspaceDeckBytes(
  doc: ArtifactDocumentType,
  format: 'pptx' | 'pdf',
): Promise<Buffer | null> {
  if (!isSlidesProjectDeck(doc)) return null
  let entryAbs = ''
  let edited = false
  try {
    const rel = (doc.content as { path: string }).path
    entryAbs = resolveArtifactPathForSession(rel, doc.sessionId)
    edited = deckEditedSinceImport(entryAbs, doc)
    if (workspaceDeckBytesSeam) {
      const injected = await workspaceDeckBytesSeam(doc, format)
      if (injected && injected.length > 0) return injected
      if (edited) throw deckEditedUnrenderable()
      return null
    }
    // `<root>/slides/<id>/index.tsx` — the importer always writes this three-deep shape.
    const root = dirname(dirname(dirname(entryAbs)))
    const wsm = (await import('../workspace/ipc')) as {
      getWorkspaceWebContents?: (sessionId: string, root: string) => unknown
      openWorkspace?: (
        sessionId: string,
        path: string,
        opts?: { focus?: boolean },
      ) => Promise<{ ok: boolean; value?: { status?: string } }>
    }
    let wc = wsm.getWorkspaceWebContents?.(doc.sessionId, root) as
      | { executeJavaScript: (code: string) => Promise<unknown> }
      | null
      | undefined
    // No live tab: only pay for a dev-server start when the page was actually EDITED after import
    // (mtime newer than the card). An untouched deck keeps the instant byte-identical original —
    // starting a 60s dev server to re-render an unedited import would be a latency regression.
    if (!wc && wsm.openWorkspace && edited) {
      // Read-only export: never steal focus from the card the user just clicked.
      const opened = await wsm.openWorkspace(doc.sessionId, entryAbs, { focus: false })
      if (opened.ok && opened.value?.status === 'ready') {
        wc = wsm.getWorkspaceWebContents?.(doc.sessionId, root) as
          | { executeJavaScript: (code: string) => Promise<unknown> }
          | null
          | undefined
      }
    }
    if (!wc) {
      if (edited) throw deckEditedUnrenderable()
      return null
    }
    const { exportWorkspacePptx, exportWorkspacePdf } = await import('./workspaceExport')
    return format === 'pptx' ? await exportWorkspacePptx(wc) : await exportWorkspacePdf(wc)
  } catch (e) {
    if (fatiaoCodeOf(e)) throw e
    // An EDITED project we cannot render is not a fallback case: shipping the imported bytes there is
    // the defect itself (the user's work vanishes behind a success toast). Keep the specific wait /
    // capture error when we have one (e.g. deckWaitTimeoutMessage) — the generic "go to the workbench"
    // copy is only for unexpected throws. An unedited deck has nothing to lose, so the caller keeps
    // its documented preserved-original road.
    if (edited) {
      if (e instanceof Error && e.message) throw e
      throw deckEditedUnrenderable()
    }
    return null
  }
}

/**
 * Edited-but-unrenderable: refuse rather than hand back the pre-edit original. The copy names the
 * road that DOES work (the workbench export button) instead of just failing.
 */
function deckEditedUnrenderable(): Error {
  return fatiaoCodedError(
    '这个幻灯片已经修改过，但项目页当前无法渲染（需要工作台或 Node 工具链），直接导出会得到导入时的旧原件，所以这次没有导出。请在工作台里用导出按钮。',
    FatiaoErrorCode.ARTIFACT_EXPORT_FAILED,
  )
}

/**
 * F1: bytes for an Office target of an IMPORTED Office file card.
 *
 * The working file at `content.path` is a CONVERSION PRODUCT (the slides project entry `index.tsx`,
 * a preview html) — never an export. The honest source is the copy of the ORIGINAL the importer kept
 * under `<dataRoot>/artifacts/` (`originalRef`, written by `preserveOriginalFile`), and byte identity
 * with what the user imported is the maximum fidelity there is: no re-render, no re-encode.
 *
 * Throws a coded error (never wrong bytes under a right-looking name) when there is no road: a source
 * that is not this exact OOXML kind, or an original copy that is absent/unreadable.
 */
function originalOfficeBytes(doc: ArtifactDocumentType, outExt: string): Buffer {
  const source = officeSourceExt(doc)
  if (source !== `.${outExt}`) {
    throw fatiaoCodedError(
      `原格式 ${source ?? '未知'} 无法导出 ${outExt} 原件（只有 .${outExt} 源有这条导出路）`,
      FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT,
    )
  }
  const ref = typeof doc.originalRef === 'string' ? doc.originalRef : ''
  try {
    const abs = ref ? resolveArtifactPath(ref) : ''
    if (abs && existsSync(abs)) return readFileSync(abs)
  } catch {
    // fall through to the coded error below (e.g. a ref that escapes the data root)
  }
  throw fatiaoCodedError(
    `原件副本不可读（originalRef=${ref || '缺失'}），无法导出 ${outExt} 原件`,
    FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT,
  )
}

// ── Main export ──

/**
 * P0-B4: one degradation sink per export; the tally rides on the result. AsyncLocalStorage keeps a
 * concurrent pptx export from mixing into this one, and a clean export yields `degradations: []`.
 * Degradations NEVER fail the export — they are diagnostics the renderer labels.
 */
export async function exportArtifactFile(
  doc: ArtifactDocumentType,
  opts?: { binary?: boolean; ext?: string; sheetName?: string },
): Promise<ExportResult> {
  const { result, degradations } = await collectDegradations(() => exportArtifactFileInner(doc, opts))
  return { ...result, degradations }
}

async function exportArtifactFileInner(
  doc: ArtifactDocumentType,
  opts?: { binary?: boolean; ext?: string; sheetName?: string },
): Promise<Omit<ExportResult, 'degradations'>> {
  const binary = opts?.binary ?? false
  const ext = opts?.ext
  const format = resolveExportFormat(doc, binary, ext)
  const safeName = sanitizeFilename(doc.title)

  if (doc.content.format === 'file') {
    const e = extname(doc.content.path).replace(/^\./, '').toLowerCase() || 'bin'
    // F1: passthrough is for a card whose bytes ARE the artifact — no requested ext, the card's own
    // ext, or a non-Office file (a genuine binary passthrough, e.g. `.zip`). An imported Office file's
    // working file is a conversion product instead, so an explicitly requested ext that differs from
    // it falls through to the switch below: pdf → engine road, pptx/docx/xlsx → preserved original,
    // anything else → the coded error there. The panel and the save dialog both parse this call, so
    // the same guard is applied to `resolveExportFormat` above; `.tsx` is never the answer for an
    // Office card (imported .pptx cards are `.pptx`-sourced even though `content.path` is `.tsx`).
    if (!(officeSourceExt(doc) && ext && ext !== e)) {
      const abs = resolveArtifactPathForSession(doc.content.path, doc.sessionId)
      if (!existsSync(abs)) throw new Error('File not found')
      const buffer = readFileSync(abs)
      const eAbs = extname(abs).replace(/^\./, '') || 'bin'
      return { filename: `${safeName}.${eAbs}`, ext: eAbs, buffer }
    }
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
      // F1: imported Office file card asked for its own ext → the preserved ORIGINAL bytes.
      if (doc.content.format === 'file') {
        return { filename: `${safeName}.docx`, ext: 'docx', buffer: originalOfficeBytes(doc, 'docx') }
      }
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
        throw fatiaoCodedError('Content format mismatch for docx export', FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT)
      }
      const { markdownToDocxBuffer } = await import('./exportFormats')
      const buf = await markdownToDocxBuffer(markdown)
      return { filename: `${safeName}.docx`, ext: 'docx', buffer: buf }
    }

    // ── XLSX ──
    case 'xlsx': {
      // F1: imported Office file card asked for its own ext → the preserved ORIGINAL bytes.
      if (doc.content.format === 'file') {
        return { filename: `${safeName}.xlsx`, ext: 'xlsx', buffer: originalOfficeBytes(doc, 'xlsx') }
      }
      if (doc.content.format === 'sheet') {
        const { sheetToXlsx } = await import('./xlsxOoxml')
        const buf = await sheetToXlsx(doc.content.sheet)
        return { filename: `${safeName}.xlsx`, ext: 'xlsx', buffer: buf }
      }
      if (doc.content.format !== 'spreadsheet') {
        throw fatiaoCodedError('Content format mismatch for xlsx export', FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT)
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
        throw fatiaoCodedError(`Content format mismatch for ${format.ext} export`, FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT)
      }
      const buf = Buffer.from((doc.content as { markdown: string }).markdown, 'utf-8')
      return { filename: `${safeName}.${format.ext}`, ext: format.ext, buffer: buf }
    }

    // ── CSV ──
    case 'csv': {
      // 一等格式 'sheet'（全表模型）：一次导出只能是一张 CSV，所以多表时必须**显式选表** ——
      // 绝不悄悄只导第一张（那正是「跳过 N 张工作表」的老毛病）。
      if (doc.content.format === 'sheet') {
        const { sheetModelCsvExports } = await import('./convertSpreadsheet')
        const sheets = Array.isArray(doc.content.sheet?.sheets) ? doc.content.sheet.sheets : []
        // 多表且没点名 → 直接要用户选（sheetModelCsvExports 不给 sheetName 时会**返回全部表**，
        // 拿 items[0] 就是悄悄只导第一张 —— 那正是要消灭的行为）。
        if (opts?.sheetName == null && sheets.length > 1) {
          throw fatiaoCodedError(
            `CSV export needs a worksheet name (available: ${sheets.map((s) => s.name).join('、')})`,
            FatiaoErrorCode.ARTIFACT_SHEET_SELECTION_REQUIRED,
          )
        }
        const res = sheetModelCsvExports(doc.content.sheet, { artifactName: safeName, sheetName: opts?.sheetName })
        if (res.items.length === 0) {
          throw fatiaoCodedError(
            res.reason ?? `CSV export needs a worksheet name (available: ${res.sheetNames.join('、')})`,
            sheets.length > 1
              ? FatiaoErrorCode.ARTIFACT_SHEET_SELECTION_REQUIRED
              : FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT,
          )
        }
        const item = res.items[0]
        return { filename: item.fileName, ext: 'csv', buffer: Buffer.from(item.csv, 'utf-8') }
      }
      if (doc.content.format !== 'spreadsheet') {
        throw fatiaoCodedError('Content format mismatch for csv export', FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT)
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
      // F1: a file card whose recorded source is a `.pptx` exports the PRESERVED ORIGINAL — the file
      // the user imported is a valid .pptx, so byte identity is the honest maximum fidelity (and the
      // slides workbench's own `workspace:export` road is not a live dependency of this header menu).
      // `originalOfficeBytes` throws a coded error when there is no preserved copy; never `.tsx`.
      if (doc.content.format === 'file') {
        // QA14 wave4: a slides-project card exports the PROJECT (the user may have edited it);
        // only an unedited card falls back to the imported bytes.
        const rendered = await workspaceDeckBytes(doc, 'pptx')
        if (rendered && rendered.length > 0) {
          return { filename: `${safeName}.pptx`, ext: 'pptx', buffer: rendered, pptx: await inspectPptxSafe(rendered) }
        }
        const bytes = originalOfficeBytes(doc, 'pptx')
        return { filename: `${safeName}.pptx`, ext: 'pptx', buffer: bytes, pptx: await inspectPptxSafe(bytes) }
      }
      if ((doc.content as { format: string }).format === 'deck') {
        const { deckToPptx } = await import('./pptxOoxml')
        const deck = (doc.content as { format: 'deck'; deck: import('./officeModel').DeckModel }).deck
        // ponytail: artifactId available on doc.id; readMediaFile is content-addressed + bounded; non-fatal — placeholders on miss. Upgrade when sidecars grow >64MB (paginate).
        const tPptx = Date.now()
        let pptxBuf: Buffer
        try {
          const { readMediaFile } = await import('./pptxMedia')
          pptxBuf = await deckToPptx(deck, {
            artifactId: doc.id,
            // P0-B4: a ref that cannot be read silently becomes the writer's placeholder (or is
            // dropped); count it as a media degradation instead of losing the image without a word.
            readMedia: async (ref: string) => {
              try {
                const bytes = await readMediaFile(doc.id, ref)
                if (bytes == null) recordDegradation('media')
                return bytes
              } catch (e) {
                recordDegradation('media')
                throw e
              }
            },
          })
        } catch {
          // The whole media pass failed (e.g. dataRoot unset): the deck still exports, without images.
          recordDegradation('media')
          pptxBuf = await deckToPptx(deck)
        }
        return { filename: `${safeName}.pptx`, ext: 'pptx', buffer: pptxBuf, pptx: await inspectPptxSafe(pptxBuf) }
      }
      if (doc.content.format === 'html') {
        const { htmlToPptxBuffer } = await import('./exportFormats')
        const pptxBuf = await htmlToPptxBuffer(doc.content.html)
        return { filename: `${safeName}.pptx`, ext: 'pptx', buffer: pptxBuf, pptx: await inspectPptxSafe(pptxBuf) }
      }
      throw fatiaoCodedError('Content format mismatch for pptx export', FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT)
    }

    // ── PDF ──
    case 'pdf': {
      // File-card PDF road is the engine, full stop: a file card holds no md/html SoR, so there
      // is no honest Chromium fallback. Surface the engine failure with its own E_OFFICE_* code
      // (already recorded as an `engine` degradation inside exportImportedOfficePdf — do not
      // record twice). Non-file digests (sheet/document/word) keep the fall-through below to
      // their own honest Chromium roads.
      // QA14 wave4: same rule as the pptx case — a slides-project card's pdf is the live project
      // (edits included). `null` keeps the documented engine road on the imported original.
      if ((doc.content as { format: string }).format === 'file') {
        const rendered = await workspaceDeckBytes(doc, 'pdf')
        if (rendered && rendered.length > 0) return { filename: `${safeName}.pdf`, ext: 'pdf', buffer: rendered }
      }
      if (planPdfExport(doc).road === 'engine') {
        const byEngine = await exportImportedOfficePdf(doc)
        if (byEngine.ok) return { filename: `${safeName}.pdf`, ext: 'pdf', buffer: byEngine.buffer }
        if ((doc.content as { format: string }).format === 'file') {
          throw fatiaoCodedError(byEngine.message, byEngine.code as FatiaoErrorCode)
        }
        // Non-file digest: the 'engine' degradation is already recorded (and logged with its
        // E_OFFICE_* code). Fall through to the Chromium road below so the user still gets a
        // LABELLED PDF of the model we do hold, instead of an error dialog for a missing payload.
      }
      // Deck/HTML -> PDF keeps the deck fonts: the deck CSS @imports remote families and the print
      // window (javascript:false) would fall back to the system stack. Inlining them as data: URLs is
      // bounded + disk-cached, and measured to work with printBackground (3s, 13 embedded subsets,
      // Noto Sans SC present). Always on: exports must keep the editor fonts.
      const withDeckFonts = async (page: string): Promise<string> => {
        try {
          const { collectDeckWebfonts, inlineWebfonts } = await import('./deckFonts')
          return inlineWebfonts(page, await collectDeckWebfonts(page))
        } catch {
          // P0-B4: inlining failed → the print window falls back to the system font stack. Fail-open
          // (never fail the export) but label it: the PDF/pptx will not carry the deck's faces.
          recordDegradation('fonts')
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
              } else {
                // P0-B4: the media sidecar is missing → the slide renders without that image.
                recordDegradation('media')
              }
            } catch {
              // P0-B4: media read failed (missing/corrupt/oversized) → image dropped from the PDF.
              recordDegradation('media')
            }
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
      // P1-D1: markdown/word digests had no PDF road at all before this, yet an imported .docx lands
      // here (importRoute target 'markdown'). Chromium prints the markdown WE hold — the md is this
      // card's SoR, so that is the honest product of this digest, not a re-render of the original.
      if (doc.content.format === 'document' || doc.content.format === 'word') {
        const { ensurePdfGenerated } = await import('./pdf/generate')
        const result = await ensurePdfGenerated({ id: doc.id, markdown: doc.content.markdown })
        const abs = resolveArtifactPath(result.pdfFile)
        const buffer = readFileSync(abs)
        return { filename: `${safeName}.pdf`, ext: 'pdf', buffer }
      }
      // P1-D1: spreadsheet digests (imported .xlsx/.xls → 'sheet', a CSV import → 'spreadsheet').
      // The `sheet` print profile in wrapHtml.ts has existed since day one and was unreachable — this
      // is exactly the caller change its own comment anticipated (`{ format: 'sheet' }`). No webfont
      // inlining here: the sheet HTML declares no remote families, and asking anyway would only invite
      // a spurious 'fonts' degradation.
      if (doc.content.format === 'sheet' || doc.content.format === 'spreadsheet') {
        const model =
          doc.content.format === 'sheet'
            ? doc.content.sheet
            : spreadsheetToSheetModel(doc.content.columns, doc.content.rows)
        const { renderSheet } = await import('./renderSheet')
        const { ensureHtmlPdfGenerated } = await import('./pdf/generate')
        const result = await ensureHtmlPdfGenerated({ id: doc.id, html: renderSheet(model) }, { format: 'sheet' })
        const abs = resolveArtifactPath(result.pdfFile)
        const buffer = readFileSync(abs)
        return { filename: `${safeName}.pdf`, ext: 'pdf', buffer }
      }
      if (doc.content.format !== 'pdf') {
        throw fatiaoCodedError('Content format mismatch for pdf export', FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT)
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
