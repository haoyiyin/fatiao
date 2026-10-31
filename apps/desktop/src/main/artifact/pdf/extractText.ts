/**
 * PDF text-layer extraction at import time (QA-149 lane B).
 *
 * Why: the `.pdf` import branch copied the bytes and handed the card `markdown: ''`, so the agent
 * could not read an imported PDF at all. The text layer is now extracted while the import runs
 * (user decision: 导入时就抽取文本), using the already-installed `pdfjs-dist` — no new dependency,
 * no electron, no worker file writes (the legacy build falls back to its in-module fake worker).
 *
 * FAIL-OPEN IS THE CONTRACT: every failure path — no text layer, over a cap, unreadable / non-PDF
 * bytes, pdfjs throw, wall-clock timeout, caller abort — returns `{ text: '', pageCount: 0 }`.
 * The import must still produce a card, so an empty `markdown` means "scan or extraction skipped",
 * never "import failed".
 *
 * BOUNDED: file-size cap, page cap, char cap, one event-loop yield per page so a big PDF cannot
 * freeze the main process, a wall-clock timeout, and the caller's `AbortSignal`.
 */
import { readFileSync, statSync } from 'node:fs'
import type { PDFDocumentLoadingTask } from 'pdfjs-dist'

/** Above this the file is not parsed at all (the import card still lands). */
export const PDF_TEXT_MAX_FILE_BYTES = 32 * 1024 * 1024
/** Pages parsed per document; the real page count is still reported. */
export const PDF_TEXT_MAX_PAGES = 300
/** Same ceiling as `ArtifactContentSchema`'s `markdown` cap (524 288). */
export const PDF_TEXT_MAX_CHARS = 524288
/** Whole-extraction wall clock; past it the document is destroyed and the partial text is kept. */
export const PDF_TEXT_TIMEOUT_MS = 20_000

export type PdfTextResult = { text: string; pageCount: number }

/** Fresh empty result — never a shared object a caller could mutate. */
function empty(): PdfTextResult {
  return { text: '', pageCount: 0 }
}

/**
 * The `.pdf` card content: extracted text trimmed + capped to the schema's markdown limit,
 * the real page count only when it is a positive int (the schema rejects 0).
 * `pdfFile` is the ref the CALLER already copied the bytes to — a legacy `artifacts/<id>.pdf`
 * ref never resolves after the revert, so `artifactGetPdf` would silently regenerate the file
 * instead of returning the imported bytes. Kept a pure string-in/string-out function (no data
 * root, no fs) so the renderer can share it.
 * Split out so the import wiring is testable without pulling electron into a selfcheck.
 */
export function pdfImportContent(
  text: string,
  pageCount: number,
  pdfFile: string,
): { format: 'pdf'; markdown: string; pdfFile: string; pageCount?: number } {
  const markdown = text.trim().slice(0, PDF_TEXT_MAX_CHARS)
  const base = { format: 'pdf' as const, markdown, pdfFile }
  return Number.isInteger(pageCount) && pageCount > 0 ? { ...base, pageCount } : base
}

export async function extractText(absPath: string, signal?: AbortSignal): Promise<PdfTextResult> {
  let data: Uint8Array
  try {
    const st = statSync(absPath)
    if (!st.isFile() || st.size === 0 || st.size > PDF_TEXT_MAX_FILE_BYTES) return empty()
    data = new Uint8Array(readFileSync(absPath))
  } catch {
    return empty()
  }

  let loading: PDFDocumentLoadingTask | undefined
  let destroyed = false
  const destroy = async (): Promise<void> => {
    if (destroyed) return
    destroyed = true
    try {
      await loading?.destroy()
    } catch {
      /* already gone */
    }
  }
  const timer = setTimeout(() => {
    void destroy()
  }, PDF_TEXT_TIMEOUT_MS)
  timer.unref?.()

  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    loading = pdfjs.getDocument({
      data,
      // Never eval the PDF's own JS, never touch system fonts: a hostile/broken file must stay inert.
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0,
    })
    const doc = await loading.promise
    const pageCount = doc.numPages
    const pages = Math.min(pageCount, PDF_TEXT_MAX_PAGES)
    const parts: string[] = []
    let chars = 0
    for (let i = 1; i <= pages && chars < PDF_TEXT_MAX_CHARS; i++) {
      if (signal?.aborted || destroyed) break
      const page = await doc.getPage(i)
      const content = await page.getTextContent()
      const pageText = content.items
        .map((item) => ('str' in item && typeof item.str === 'string' ? item.str : ''))
        .join(' ')
      chars += pageText.length + 2
      parts.push(pageText)
      // One yield per page: a 300-page PDF must not block the main process' event loop.
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    return { text: parts.join('\n').trim().slice(0, PDF_TEXT_MAX_CHARS), pageCount }
  } catch {
    return empty()
  } finally {
    clearTimeout(timer)
    await destroy()
  }
}
