import { basename } from 'path'
import type { ArtifactContent, ArtifactFormatType } from './schema'
import {
  parseXlsxFirstSheet,
  sanitizeOfficeHtml,
  parseDocxToHtml,
  parsePptxToHtml,
} from './officeHtmlSanitize'

export type OfficeExt = '.docx' | '.xlsx' | '.pptx'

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

/**
 * Render office file to sanitized html string for use as file-card preview.
 * Null = not previewable / parse failed. Caller decides previewHtml vs previewRef.
 */
export async function ingestOfficeHtml(opts: {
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
      const raw = `<table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`
      return await sanitizeOfficeHtml(raw)
    }
    if (opts.ext === '.docx') {
      const html = await parseDocxToHtml(opts.abs, opts.signal)
      opts.signal?.throwIfAborted?.()
      if (!html) return null
      return await sanitizeOfficeHtml(html)
    }
    const html = await parsePptxToHtml(opts.abs, opts.signal)
    opts.signal?.throwIfAborted?.()
    if (!html) return null
    return await sanitizeOfficeHtml(html)
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError' || opts.signal?.aborted) throw e
    return null
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * Convert a real Office file into a native artifact (html / spreadsheet).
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
    if (opts.ext === '.xlsx') {
      const parsed = await parseXlsxFirstSheet(opts.abs, opts.signal)
      opts.signal?.throwIfAborted?.()
      if (parsed) {
        return { format: 'spreadsheet', content: { format: 'spreadsheet', ...parsed } }
      }
      return fail()
    }
    if (opts.ext === '.docx') {
      const html = await parseDocxToHtml(opts.abs, opts.signal)
      opts.signal?.throwIfAborted?.()
      if (html) return { format: 'html', content: { format: 'html', html: await sanitizeOfficeHtml(html) } }
      return fail()
    }
    const html = await parsePptxToHtml(opts.abs, opts.signal)
    opts.signal?.throwIfAborted?.()
    if (html) return { format: 'html', content: { format: 'html', html: await sanitizeOfficeHtml(html) } }
    return fail()
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError' || opts.signal?.aborted) throw e
    return fail()
  }
}
