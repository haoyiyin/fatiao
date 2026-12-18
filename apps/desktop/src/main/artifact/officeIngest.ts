import { basename, dirname, extname, join } from 'path'
import { existsSync, mkdirSync, readFileSync, statSync } from 'fs'
import { FatiaoErrorCode, UI_CJK_STACK } from '@fatiao/shared'
import type { ArtifactContent, ArtifactFormatType } from './schema'
import { parseXlsxFirstSheet, sanitizeOfficeHtml } from './officeHtmlSanitize'
import { convertWithEngine, type ConverterRequest, type EngineOutcome } from './officeEngine'
import { withPrivateTempDir } from './privateTemp'
import { copyFileAtomicSync } from './writeAtomic'
import { artifactByteRef } from './store'
import { isLegacyOfficeExt, legacyNeedsEngineMessage, withNormalizedOoxml } from './legacyConvert'

// xlsx preview is a bare table with no typography, so it rendered in the card's default while doc/deck
// previews got the CJK chain from the wrapper — the sheet looked like a different product. Reuse the
// shared CJK/emoji stack; single-quoted family names keep the double-quoted style attribute valid.
const PREVIEW_TABLE_STYLE = `font-family:${UI_CJK_STACK.replace(/"/g, "'")}`

/**
 * Every extension `ingestOffice` accepts. The first three are parsed directly; the legacy OLE three
 * (P1-D2) are normalized to their OOXML sibling by the engine first — see `legacyConvert.ts`.
 */
export type OfficeExt = '.docx' | '.xlsx' | '.pptx' | '.doc' | '.xls' | '.ppt'

// ponytail: MIME whitelist for deck preview data URIs — mirrors pptxMedia/pptxOoxml ALLOWED_EXTS; upgrade when Office embeds video/audio that need sidecars.
const MIME_FOR_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  emf: 'image/x-emf',
  wmf: 'image/x-wmf',
  tiff: 'image/tiff',
}

function mimeForExt(ext: string): string | null {
  const k = ext.toLowerCase().replace(/^\./, '')
  return MIME_FOR_EXT[k] ?? null
}

// ponytail: single writer for deck media sidecars — re-opens zip (entries not carried from parseDeck), content-addressed + idempotent; failure non-fatal (placeholder fallback). Upgrade to carry entries when parseDeck/ingestOffice return them.
export async function persistDeckMedia(
  artifactId: string,
  abs: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted?.()
  if (extname(abs).toLowerCase() !== '.pptx') return 0
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  try {
    const buf = readFileSync(abs)
    signal?.throwIfAborted?.()
    const { default: JSZip } = await import('jszip')
    const zip = await (JSZip as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(buf)
    signal?.throwIfAborted?.()
    const { extractPptxMedia, createZipReadBudget } = await import('./pptxMedia')
    const entries = await extractPptxMedia(zip, createZipReadBudget())
    signal?.throwIfAborted?.()
    if (entries.length === 0) return 0
    const { writeMediaFiles } = await import('./pptxMedia')
    return await writeMediaFiles(artifactId, entries, sessionId)
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError' || signal?.aborted) throw e as Error
    try { console.warn('[artifact] persistDeckMedia non-fatal:', e instanceof Error ? e.message : String(e)) } catch {}
    return 0
  }
}

// ponytail: preview resolver is sync, so build Map<ref,dataUri> in memory from already-extracted entries; do not hit fs in hot render path. Re-opens zip (parseDeck closed its zip). Upgrade to carry entries from parseDeck when that API streams bytes.
async function buildPreviewDataUriMap(abs: string, signal?: AbortSignal): Promise<Map<string, string> | null> {
  signal?.throwIfAborted?.()
  try {
    const buf = readFileSync(abs)
    signal?.throwIfAborted?.()
    const { default: JSZip } = await import('jszip')
    const zip = await (JSZip as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(buf)
    signal?.throwIfAborted?.()
    const { extractPptxMedia, createZipReadBudget } = await import('./pptxMedia')
    const entries = await extractPptxMedia(zip, createZipReadBudget())
    signal?.throwIfAborted?.()
    if (entries.length === 0) return null
    const map = new Map<string, string>()
    for (const e of entries) {
      const mime = mimeForExt(e.ext)
      if (!mime) continue
      map.set(e.ref, `data:${mime};base64,${e.bytes.toString('base64')}`)
    }
    return map.size ? map : null
  } catch {
    return null
  }
}

/** Fail-open: keep bytes on disk, card as generic file (no officecli). */
export function officeFileContent(opts: {
  path: string
  ext: OfficeExt
  name?: string
  size?: number
  mime?: string
}): { content: ArtifactContent; format: 'file' } {
  return {
    format: 'file',
    content: {
      format: 'file',
      path: opts.path,
      name: opts.name ?? basename(opts.path),
      ...(opts.size !== undefined ? { size: opts.size } : {}),
      ...(opts.mime !== undefined ? { mime: opts.mime } : {}),
    },
  }
}

/** A caller-requested engine PDF for an imported office file. */
export type IngestOfficePdfRequest = ConverterRequest & {
  abs: string
  ext: OfficeExt
  /** Must not exist yet: the engine rejects an existing output path (see officeEngine.convertWithEngine). */
  outPath: string
  signal?: AbortSignal
}

/**
 * The `.docx/.pptx/.xlsx → PDF` road of the import pipeline (P1-C2). `render()` is the engine's
 * PDF entry point, so this is the one op the card path needs.
 *
 * This is deliberately additive: a file card can carry `previewHtml` / `previewRef` — HTML only — so
 * the PDF is written for the callers that can carry one (PDF export of an imported file, and the
 * preview once the card schema grows a PDF slot) and it never changes what `ingestOffice` /
 * `ingestOfficeHtml` return. Fail-closed and non-throwing: an engine that is not staged answers
 * `{ ok: false, code: E_OFFICE_BINARY_MISSING }` and the caller keeps today's path. An abort still
 * throws (the caller's own cancellation must reach the abort machinery).
 */
export async function ingestOfficePdf(opts: IngestOfficePdfRequest): Promise<EngineOutcome> {
  return convertWithEngine({
    inputPath: opts.abs,
    outputPath: opts.outPath,
    op: 'render',
    signal: opts.signal,
    engineRoot: opts.engineRoot,
    platform: opts.platform,
    probeFrom: opts.probeFrom,
    timeoutMs: opts.timeoutMs,
    fontFallbacks: opts.fontFallbacks,
  })
}

/**
 * Render office file to sanitized html string for use as file-card preview.
 * Null = not previewable / parse failed. Caller decides previewHtml vs previewRef.
 */
async function previewOfficeHtml(opts: {
  abs: string
  ext: OfficeExt
  signal?: AbortSignal
}): Promise<string | null> {
  opts.signal?.throwIfAborted?.()
  // P1-D2: an OLE source HAS no preview of its own — normalize it to OOXML first, then preview that
  // file through the very same code a native import uses. No engine (or an unsupported source) means
  // no preview; the caller still gets a file card plus the engine's code, never a silent blank card.
  if (isLegacyOfficeExt(opts.ext)) {
    const res = await withNormalizedOoxml({ abs: opts.abs, ext: opts.ext, signal: opts.signal }, (ooxmlAbs, ooxmlExt) =>
      previewOfficeHtml({ abs: ooxmlAbs, ext: ooxmlExt, signal: opts.signal }),
    )
    return res.ok ? res.value : null
  }
  try {
    if (opts.ext === '.xlsx') {
      const parsed = await parseXlsxFirstSheet(opts.abs, opts.signal)
      opts.signal?.throwIfAborted?.()
      if (!parsed) return null
      // Spreadsheet → table html for preview
      const th = parsed.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join('')
      const trs = parsed.rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')
      const raw = `<table style="${PREVIEW_TABLE_STYLE}"><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`
      return await sanitizeOfficeHtml(raw)
    }
    if (opts.ext === '.docx') {
      const { parseDoc } = await import('./parseDoc')
      opts.signal?.throwIfAborted?.()
      const model = await parseDoc(opts.abs, opts.signal)
      opts.signal?.throwIfAborted?.()
      if (!model) return null
      const { renderDoc } = await import('./renderDoc')
      const raw = renderDoc(model)
      if (!raw) return null
      return await sanitizeOfficeHtml(raw)
    }
    const { parseDeck } = await import('./parseDeck')
    opts.signal?.throwIfAborted?.()
    const model = await parseDeck(opts.abs, opts.signal)
    opts.signal?.throwIfAborted?.()
    if (!model) return null
    const { renderDeck } = await import('./renderDeck')
    // ponytail: mediaDataUri built in-memory from extracted entries; re-opens zip because parseDeck closed it. Upgrade to carry entries when parseDeck exposes zip.
    let mediaMap: Map<string, string> | null = null
    try {
      mediaMap = await buildPreviewDataUriMap(opts.abs, opts.signal)
    } catch (e) {
      if ((e as DOMException)?.name === 'AbortError' || opts.signal?.aborted) throw e
      mediaMap = null
    }
    opts.signal?.throwIfAborted?.()
    // ponytail: renderDeck output already fb-latched inside renderDeck (no sanitize needed); sanitize only non-deck paths above. Upgrade when deck text needs sanitizer.
    let raw = mediaMap ? renderDeck(model, { mediaDataUri: (ref) => mediaMap!.get(ref) ?? null }) : renderDeck(model)
    if (!raw) return null
    return await sanitizeOfficeHtml(raw)
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError' || opts.signal?.aborted) throw e
    return null
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * File-card preview for an imported office file — the existing entry point, unchanged.
 *
 * The only addition is the opt-in engine road: when the caller passes `pdfFallback` (and the native
 * preview produced nothing) we ask the engine for a PDF of the same file through this same entry.
 * Without `pdfFallback` this is byte-for-byte today's behaviour; with it, an engine that is not
 * staged changes nothing but a log line. The card contract (html string | null) is untouched — the
 * PDF is the caller's deliverable, and a failure is never allowed to break the import.
 */
export async function ingestOfficeHtml(opts: {
  abs: string
  ext: OfficeExt
  signal?: AbortSignal
  /** Opt-in: render the source to `outPath` (PDF) when the native preview cannot be built. */
  pdfFallback?: Omit<IngestOfficePdfRequest, 'abs' | 'ext' | 'signal'>
}): Promise<string | null> {
  const html = await previewOfficeHtml(opts)
  if (html === null && opts.pdfFallback) {
    const pdf = await ingestOfficePdf({ abs: opts.abs, ext: opts.ext, signal: opts.signal, ...opts.pdfFallback })
    if (!pdf.ok) {
      // Non-fatal by design: the card keeps the (absent) preview it had, plus one visible reason.
      try {
        console.warn(`[artifact] engine PDF fallback for ${opts.ext} skipped: ${pdf.code} ${pdf.message}`)
      } catch {
        /* logging must never break an import */
      }
    }
  }
  return html
}

/**
 * Why an ENGINE-BACKED import could not be built (`.doc/.xls/.ppt` needing a normalization whose
 * engine is missing/refusing). `content` is still a valid file card — the code travels so callers can
 * say WHICH failure it was instead of a generic “解析失败” (P0-B1 codes + never silent).
 */
export type IngestOfficeOutcome = {
  content: ArtifactContent
  format: ArtifactFormatType
  failure?: { code: FatiaoErrorCode; message: string }
}

/**
 * Convert a real Office file into a native artifact (doc / deck / sheet).
 * JS-only — no officecli. Fail-open = format file. Never delete abs.
 *
 * P1-D2: a legacy `.doc/.xls/.ppt` is first normalized to its OOXML sibling by the engine, and the
 * EXISTING parser is then run on that OOXML (never on an engine-produced txt/csv). The engine's
 * failure code rides back on `.failure` so the caller can surface `E_OFFICE_*` rather than a shrug.
 */
export async function ingestOffice(opts: {
  abs: string
  ext: OfficeExt
  cwd?: string
  relPath: string
  name?: string
  size?: number
  mime?: string
  signal?: AbortSignal
  /**
   * Engine overrides for the P1-D2 normalization step (a caller/test that must pin the staged root).
   * Absent = the discovered staged engine, i.e. the production behaviour.
   */
  engine?: ConverterRequest
}): Promise<IngestOfficeOutcome> {
  const fail = (failure?: { code: FatiaoErrorCode; message: string }): IngestOfficeOutcome => {
    const card = officeFileContent({
      path: opts.relPath,
      ext: opts.ext,
      name: opts.name,
      size: opts.size,
      mime: opts.mime,
    })
    return failure ? { ...card, failure } : card
  }

  try {
    opts.signal?.throwIfAborted?.()
    if (isLegacyOfficeExt(opts.ext)) {
      const res = await withNormalizedOoxml(
        { abs: opts.abs, ext: opts.ext, signal: opts.signal, ...(opts.engine ?? {}) },
        (ooxmlAbs, ooxmlExt) => ingestOffice({ ...opts, abs: ooxmlAbs, ext: ooxmlExt }),
      )
      if (!res.ok) return fail({ code: res.code, message: legacyNeedsEngineMessage(opts.ext, res.code, res.message) })
      return res.value
    }
    if (opts.ext === '.docx') {
      const { parseDoc } = await import('./parseDoc')
      opts.signal?.throwIfAborted?.()
      const model = await parseDoc(opts.abs, opts.signal)
      opts.signal?.throwIfAborted?.()
      if (model) return { format: 'doc', content: { format: 'doc', doc: model } }
      return fail()
    }
    if (opts.ext === '.pptx') {
      const { parseDeck } = await import('./parseDeck')
      opts.signal?.throwIfAborted?.()
      const model = await parseDeck(opts.abs, opts.signal)
      opts.signal?.throwIfAborted?.()
      if (model) return { format: 'deck', content: { format: 'deck', deck: model } }
      return fail()
    }
    // .xlsx
    const { parseSheet } = await import('./parseSheet')
    opts.signal?.throwIfAborted?.()
    const model = await parseSheet(opts.abs, opts.signal)
    opts.signal?.throwIfAborted?.()
    if (model) return { format: 'sheet', content: { format: 'sheet', sheet: model } }
    return fail()
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError' || opts.signal?.aborted) throw e
    return fail()
  }
}

// ══════════════════════════════════════════════════════════════════════════════════════════════
// P1-D1 · fidelity PDF: WHICH digests the engine may render, and the two roads to a PDF
// ══════════════════════════════════════════════════════════════════════════════════════════════
//
// WHY ONLY "别人给的文件" TAKES THE ENGINE (user decision, 2026-10-01)
// ---------------------------------------------------------------------------------------------
// An imported `.docx/.pptx/.xlsx` carries its OWN layout: its fonts, its pagination, its slide
// geometry. Re-drawing it from the md/csv/html model we built is a RE-SETTING — the user would get a
// document that merely resembles the one they handed us, and our HTML model is not authoritative for
// a file we did not author. The split is therefore:
//   • content someone ELSE authored  → the engine renders the ORIGINAL bytes (fidelity is the point);
//   • content WE authored (md/deck/html/sheet) → Chromium printToPDF, because for those the HTML *is*
//     the source; letting the engine re-lay-out our own HTML is a regression, not a fidelity win.
// The road is chosen from a FACT the card records — never from a preference, a title, or a guess.

/**
 * The Office extensions whose import road is native AND that the engine can render to PDF — the set
 * `planPdfExport` reads to choose the engine road for a PDF export.
 *
 * WIDENED TO ALL SIX ON 2026-10-01 (user decision), after the D2 normalize road landed:
 *   • `.doc/.ppt/.xls` are "别人给的文件" exactly like the OOXML three — the user's rule was “导入别人的
 *     Office 文件之后再导出 PDF 要拿到原件排版”, and a legacy OLE file is still somebody else's layout.
 *     Leaving them out meant their PDF fell back to Chromium re-setting OUR md/csv/html model.
 *   • Widening is only sound because the ORIGINAL is now preserved at import (see
 *     `preserveOriginalFile` / `originalRefFor`): before this round the importer deleted the source
 *     after a successful conversion, so the engine road had no bytes to render and always fell back.
 * Keeping the set here (not a second list next to the parsers) is deliberate: `planPdfExport` and the
 * import-side fidelity bypass both gate on it, so there is exactly one definition of "engine PDF source".
 */
export const OFFICE_SOURCE_EXTS: readonly string[] = ['.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt']

export type PdfExportRoad =
  /** Imported Office source → the ORIGINAL bytes go to the engine. */
  | { road: 'engine'; sourceExt: string }
  /** Anything else (self-produced md/deck/html, or a non-office import) → Chromium printToPDF. */
  | { road: 'chromium'; reason: 'not-office-origin' }

/**
 * Decide the PDF road for a digest from a fact the CARD ITSELF records: `sourcePath` is the imported
 * file's session-cwd-relative name, written once by `importSessionCwdFile` (`tools.ts`) and preserved
 * by every later writer (`ipc.ts` hydrate/update pass it through). Its extension is therefore the
 * recorded 源格式 — the very same fact `exportMenuItemsFor` already reads for its `DOCX_RE`/`PPTX_RE`
 * lineage branches.
 *
 * NOT a path heuristic: we never look at where the file sits, whether it still exists, or what the
 * title says. A card with no `sourcePath` (every agent-authored artifact) is self-produced by
 * construction. Residual ambiguity, stated rather than hidden: an agent that authors a `.docx` and
 * re-imports it also lands on the engine road — that is the same bytes-through-the-engine outcome and
 * is why the predicate reads the recorded source name instead of trying to divine intent.
 */
export function planPdfExport(doc: { sourcePath?: string }): PdfExportRoad {
  const raw = typeof doc?.sourcePath === 'string' ? doc.sourcePath : ''
  const ext = raw ? extname(raw).toLowerCase() : ''
  if (OFFICE_SOURCE_EXTS.includes(ext)) return { road: 'engine', sourceExt: ext }
  return { road: 'chromium', reason: 'not-office-origin' }
}

// ── ① the import-side bypass: a fidelity PREVIEW, opt-in, never the SoR ─────────────────────────

export const FIDELITY_PDF_ENV = 'FATIAO_OFFICE_FIDELITY_PDF'

/**
 * Default OFF. The bypass costs a full engine render (3–5 s for a small file, up to the engine
 * timeout) ON the import critical path, and the engine is not staged on every host yet — so it stays
 * opt-in (`FATIAO_OFFICE_FIDELITY_PDF=1`) until the packaged smoke (P0-B5) covers it. When off, the
 * import behaves byte-for-byte as before and `planPdfExport` simply finds no stored preview.
 */
export function fidelityPdfEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[FIDELITY_PDF_ENV] === '1'
}

/**
 * dataRoot-relative REF of an artifact's fidelity PDF — one id-named byte file inside the OWNER
 * session's `.artifacts/` (same form as `content.previewRef`): `sessions/<rel>/.artifacts/<id>.fidelity.pdf`.
 */
export function fidelityPdfRefFor(artifactId: string, sessionId: string): string {
  return artifactByteRef(artifactId, `${artifactId}.fidelity.pdf`, sessionId)
}

// ── ①b the import-side PRESERVED ORIGINAL: one id-named byte file in the session's `.artifacts/` ──

/**
 * dataRoot-relative REF of an artifact's PRESERVED ORIGINAL — the imported Office file's bytes kept
 * for the engine PDF road. Same form as `fidelityPdfRefFor` (the owner session's `.artifacts/`), so
 * it inherits the existing delete/cleanup habits of that directory. `<id>.orig.docx` reads as one
 * suffix unit (the stored `ext` already carries its dot), not the doubled `.orig..docx` a literal
 * `orig.<ext>` gives.
 */
export function originalRefFor(artifactId: string, ext: string, sessionId: string): string {
  // The ext comes from `extname(abs)` (always `.docx`-shaped), but an id/ext pair flowing into a path
  // must never be able to climb out of the bytes dir; keep only a plain dotted suffix.
  const safeExt = ext.toLowerCase().replace(/[^a-z0-9.]/g, '')
  return artifactByteRef(artifactId, `${artifactId}.orig${safeExt}`, sessionId)
}

export type PreserveOriginalOutcome =
  | { ok: true; ref: string; bytes: number }
  | { ok: false; code: FatiaoErrorCode; message: string }

/**
 * Copy the ORIGINAL imported Office file into the app data directory so a later PDF export can hand
 * the engine the bytes the user was given — even though the file also still lives in the session cwd.
 *
 * WHY A COPY AND NOT A REFERENCE TO THE SESSION PATH:
 *   • the session cwd is the user's scratch space — they may rename/move/delete the file, or the
 *     session folder may be cleaned out; the export road must not silently lose fidelity because of that;
 *   • every other durable artifact product is an id-named byte file in the owner session's
 *     `.artifacts/` (`previewRef`, `fidelityPdfRef`), i.e. still dataRoot-relative, so the export
 *     resolver has one jail to reason about instead of a second, weaker path (session-cwd-relative)
 *     that project sessions keep OUTSIDE dataRoot.
 * The copy is written with the same atomic 0600 writer the other user-visible products use, so a crash
 * can never leave a half-copied "original" that the engine would then render as a corrupt PDF.
 *
 * Non-fatal by contract: a failed copy returns a code and the caller keeps importing (the md/csv/html
 * SoR is untouched); it only costs this card the engine PDF road.
 */
export function preserveOriginalFile(opts: {
  abs: string
  ext: string
  artifactId: string
  sessionId: string
  dataRoot: string
}): PreserveOriginalOutcome {
  const ref = originalRefFor(opts.artifactId, opts.ext, opts.sessionId)
  try {
    const out = join(opts.dataRoot, ref)
    mkdirSync(dirname(out), { recursive: true })
    copyFileAtomicSync(opts.abs, out)
    const bytes = statSync(out).size
    // A zero-byte "copy" is not an original; refuse it so the export road fails closed (the engine
    // would only reject the empty file) instead of pretending bytes exist.
    if (bytes === 0) return { ok: false, code: FatiaoErrorCode.OFFICE_ENGINE, message: '保留的原件为空（复制未写出内容）。' }
    return { ok: true, ref, bytes }
  } catch (e) {
    return { ok: false, code: FatiaoErrorCode.OFFICE_ENGINE, message: `原件副本写入失败：${e instanceof Error ? e.message : String(e)}` }
  }
}

export type FidelityPdfOutcome =
  | { ok: true; ref: string; bytes: number; backend?: 'native' | 'wasm'; missingFonts: string[]; reused: boolean }
  | { ok: false; code: FatiaoErrorCode; message: string }

/**
 * Import-time bypass: render the ORIGINAL file to `<session dir>/.artifacts/<id>.fidelity.pdf` while
 * the original is still on disk, so the card can carry a fidelity preview AND a later PDF export has
 * the engine's product. Since 2026-10-01 the importer also KEEPS the original (the `originalRef`
 * byte file in the same dir) and no longer deletes the session-cwd source, so this bypass is only about
 * showing the render at import time — the export road can re-render from the preserved copy when the
 * bypass is off.
 *
 * NEVER throws and NEVER fails an import on its own: an engine that is not staged answers
 * `{ ok: false, code: E_OFFICE_BINARY_MISSING }` and the caller keeps the md/csv/html SoR it already
 * built. An abort still propagates (the caller's cancellation must reach the abort machinery).
 */
export async function renderFidelityPdf(opts: {
  abs: string
  ext: OfficeExt
  artifactId: string
  sessionId: string
  dataRoot: string
  signal?: AbortSignal
  engineRoot?: string
  platform?: string
  probeFrom?: string
  timeoutMs?: number
}): Promise<FidelityPdfOutcome> {
  const ref = fidelityPdfRefFor(opts.artifactId, opts.sessionId)
  let outPath: string
  try {
    outPath = join(opts.dataRoot, ref)
    mkdirSync(dirname(outPath), { recursive: true })
  } catch (e) {
    return { ok: false, code: FatiaoErrorCode.OFFICE_ENGINE, message: `保真 PDF 输出目录不可用：${e instanceof Error ? e.message : String(e)}` }
  }
  // Idempotent re-import: reuse the existing render (the engine also REFUSES an existing output path,
  // so calling it again would be a guaranteed failure, not an overwrite).
  try {
    const size = existsSync(outPath) ? statSync(outPath).size : 0
    if (size > 0) return { ok: true, ref, bytes: size, missingFonts: [], reused: true }
  } catch {
    /* unreadable → fall through to a fresh render */
  }
  const res = await ingestOfficePdf({
    abs: opts.abs,
    ext: opts.ext,
    outPath,
    signal: opts.signal,
    engineRoot: opts.engineRoot,
    platform: opts.platform,
    probeFrom: opts.probeFrom,
    timeoutMs: opts.timeoutMs,
  })
  if (!res.ok) return res
  let bytes = 0
  try {
    bytes = statSync(outPath).size
  } catch {
    bytes = 0
  }
  // A zero-byte "success" is not a PDF; treat it as an engine failure so the caller never stores a
  // preview that renders as a blank viewer.
  if (bytes === 0) return { ok: false, code: FatiaoErrorCode.OFFICE_ENGINE, message: '保真 PDF 为空（引擎未写出内容）。' }
  return { ok: true, ref, bytes, backend: res.backend, missingFonts: res.missingFonts, reused: false }
}

// ── ② the export-side reader: stored preview first, live engine second, and never a throw ───────

export type FidelityPdfExportDoc = {
  id: string
  sessionId: string
  sourcePath?: string
  fidelityPdfRef?: string
  /**
   * Preserved ORIGINAL copy (dataRoot-relative REF, written by `preserveOriginalFile` at import). This
   * is the road a normal user hits: the fidelity bypass is off by default, so no `fidelityPdfRef`
   * exists and the engine must re-render these bytes.
   */
  originalRef?: string
}

export type FidelityPdfExportOptions = {
  engineRoot?: string
  platform?: string
  probeFrom?: string
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * Injectable seams. Production leaves them empty; the selfcheck installs them so every branch
 * (stored-preview hit, live-engine hit, missing original, engine failure) can be driven without
 * Electron and without a real 145 MB payload in /tmp.
 */
export type FidelityPdfSeams = {
  /** Stand-in for the engine write. Default: the real `ingestOfficePdf`. */
  render?: (req: IngestOfficePdfRequest) => Promise<EngineOutcome>
  /** Where the ORIGINAL bytes are. Default: read the preserved copy `<dataRoot>/<originalRef>` first,
   *  then jail `sourcePath` to the session (store.ts) as the optional fallback. */
  originalAbsOf?: (doc: FidelityPdfExportDoc) => string | null
  /** The preserved-copy reader's session-path fallback. Default: jail `sourcePath` to the session. */
  sourceAbsOf?: (doc: FidelityPdfExportDoc) => string | null
  /** The stored fidelity preview. Default: read `<dataRoot>/<fidelityPdfRef>`. */
  readStored?: (doc: FidelityPdfExportDoc) => Buffer | null
}

let fidelitySeams: FidelityPdfSeams | null = null

/** Test seam: install/clear injectable fidelity seams for THIS process. */
export function setFidelityPdfSeamsForTest(seams: FidelityPdfSeams | null): void {
  fidelitySeams = seams
}

async function defaultReadStored(doc: FidelityPdfExportDoc): Promise<Buffer | null> {
  const ref = typeof doc.fidelityPdfRef === 'string' ? doc.fidelityPdfRef : ''
  if (!ref) return null
  try {
    // Lazy: `store` owns the dataRoot jail, and officeIngest must stay importable without it
    // (selfchecks parse previews with no dataRoot at all).
    const { resolveArtifactPath } = await import('./store')
    const abs = resolveArtifactPath(ref)
    if (!existsSync(abs)) return null
    return readFileSync(abs)
  } catch {
    return null
  }
}

async function defaultOriginalAbsOf(doc: FidelityPdfExportDoc): Promise<string | null> {
  const ref = typeof doc.originalRef === 'string' ? doc.originalRef : ''
  if (!ref) return null
  try {
    // Lazy for the same reason as `defaultReadStored`: officeIngest must stay importable with no dataRoot.
    const { resolveArtifactPath } = await import('./store')
    const abs = resolveArtifactPath(ref)
    return existsSync(abs) && statSync(abs).isFile() ? abs : null
  } catch {
    return null
  }
}

async function defaultSourceAbsOf(doc: FidelityPdfExportDoc): Promise<string | null> {
  const raw = typeof doc.sourcePath === 'string' ? doc.sourcePath : ''
  if (!raw) return null
  try {
    const { resolveArtifactPathForSession } = await import('./store')
    const abs = resolveArtifactPathForSession(raw, doc.sessionId)
    return existsSync(abs) && statSync(abs).isFile() ? abs : null
  } catch {
    return null
  }
}

export type FidelityPdfBytes =
  | { ok: true; buffer: Buffer; from: 'stored' | 'engine' }
  | { ok: false; code: FatiaoErrorCode; message: string }

/**
 * The bytes a PDF export of an imported-Office digest should ship.
 *
 * Order matters, and the last two are the SAME engine; the copy is preferred over the session source
 * because it is the durable one (see `preserveOriginalFile` for why a copy, not the session path):
 *  ① the import bypass already rendered this file → reuse it (no engine cost). Only present when the
 *     opt-in `FATIAO_OFFICE_FIDELITY_PDF=1` bypass ran at import;
 *  ② the PRESERVED ORIGINAL COPY (dataRoot-relative `originalRef`) → render it now. This is the normal case
 *     (branch ① is off by default) and works even after the user deletes the file from their cwd;
 *  ③ the session-cwd source, if it is still there (the importer no longer deletes it, but the user may
 *     have cleared it) → render it too.
 * The live render goes into a private 0700 temp dir so the output path is guaranteed fresh (the engine
 * refuses to overwrite) and is torn down on every exit path.
 *
 * Fail-closed and non-throwing: no stored preview and neither an original copy nor a session source
 * comes back as `E_OFFICE_BINARY_MISSING`. The CALLER decides what to do — by contract it labels the
 * export (`degradations: engine`) and falls through to the Chromium road; it never turns this into a
 * failed export. An abort still throws.
 */
export async function fidelityPdfBytesForExport(
  doc: FidelityPdfExportDoc,
  opts: FidelityPdfExportOptions & { seams?: FidelityPdfSeams } = {},
): Promise<FidelityPdfBytes> {
  const seams = opts.seams ?? fidelitySeams ?? {}

  // ① the stored bypass product is the cheapest and exactly the bytes the user already saw.
  const stored = seams.readStored ? seams.readStored(doc) : await defaultReadStored(doc)
  if (stored && stored.length > 0) return { ok: true, buffer: stored, from: 'stored' }

  // ② the preserved copy, ③ then the session source as the optional fallback. One resolver each so a
  // test can drive either half without the other.
  const fromCopy = seams.originalAbsOf ? seams.originalAbsOf(doc) : await defaultOriginalAbsOf(doc)
  const abs = fromCopy ?? (seams.sourceAbsOf ? seams.sourceAbsOf(doc) : await defaultSourceAbsOf(doc))
  if (!abs) {
    return {
      ok: false,
      code: FatiaoErrorCode.OFFICE_BINARY_MISSING,
      message: '原件副本与会话内的原件都不在磁盘上，且没有保真 PDF 旁路产物（导入时未开启保真预览，或原件已被清理）。',
    }
  }

  const render = seams.render ?? ingestOfficePdf
  const ext = extname(abs).toLowerCase() as OfficeExt
  return withPrivateTempDir('fatiao-fidelity-pdf-', async (dir): Promise<FidelityPdfBytes> => {
    const outPath = join(dir, 'fidelity.pdf')
    const res = await render({
      abs,
      ext,
      outPath,
      signal: opts.signal,
      engineRoot: opts.engineRoot,
      platform: opts.platform,
      probeFrom: opts.probeFrom,
      timeoutMs: opts.timeoutMs,
    })
    if (!res.ok) return res
    try {
      const buffer = readFileSync(outPath)
      if (buffer.length === 0) return { ok: false, code: FatiaoErrorCode.OFFICE_ENGINE, message: '引擎产出为空 PDF。' }
      return { ok: true, buffer, from: 'engine' }
    } catch (e) {
      return { ok: false, code: FatiaoErrorCode.OFFICE_ENGINE, message: `引擎产出不可读：${e instanceof Error ? e.message : String(e)}` }
    }
  })
}
