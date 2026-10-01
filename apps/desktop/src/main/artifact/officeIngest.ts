import { basename, extname } from 'path'
import { readFileSync } from 'fs'
import { UI_CJK_STACK } from '@fatiao/shared'
import type { ArtifactContent, ArtifactFormatType } from './schema'
import { parseXlsxFirstSheet, sanitizeOfficeHtml } from './officeHtmlSanitize'
import { convertWithEngine, type ConverterRequest, type EngineOutcome } from './officeEngine'

// xlsx preview is a bare table with no typography, so it rendered in the card's default while doc/deck
// previews got the CJK chain from the wrapper — the sheet looked like a different product. Reuse the
// shared CJK/emoji stack; single-quoted family names keep the double-quoted style attribute valid.
const PREVIEW_TABLE_STYLE = `font-family:${UI_CJK_STACK.replace(/"/g, "'")}`

export type OfficeExt = '.docx' | '.xlsx' | '.pptx'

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
export async function persistDeckMedia(artifactId: string, abs: string, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted?.()
  if (extname(abs).toLowerCase() !== '.pptx') return 0
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  try {
    const buf = readFileSync(abs)
    signal?.throwIfAborted?.()
    const { default: JSZip } = await import('jszip')
    const zip = await (JSZip as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(buf)
    signal?.throwIfAborted?.()
    const { extractPptxMedia } = await import('./pptxMedia')
    const entries = await extractPptxMedia(zip)
    signal?.throwIfAborted?.()
    if (entries.length === 0) return 0
    const { writeMediaFiles } = await import('./pptxMedia')
    return await writeMediaFiles(artifactId, entries)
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
    const { extractPptxMedia } = await import('./pptxMedia')
    const entries = await extractPptxMedia(zip)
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
 * Convert a real Office file into a native artifact (doc / deck / sheet).
 * JS-only — no officecli. Fail-open = format file. Never delete abs.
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
}): Promise<{ content: ArtifactContent; format: ArtifactFormatType }> {
  const fail = (): { content: ArtifactContent; format: ArtifactFormatType } =>
    officeFileContent({
      path: opts.relPath,
      ext: opts.ext,
      name: opts.name,
      size: opts.size,
      mime: opts.mime,
    })

  try {
    opts.signal?.throwIfAborted?.()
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
