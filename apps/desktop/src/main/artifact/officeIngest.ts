import { basename } from 'path'
import type { ArtifactContent, ArtifactFormatType } from './schema'
import { parseXlsxFirstSheet, sanitizeOfficeHtml } from './officeHtmlSanitize'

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
    const raw = renderDeck(model)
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
