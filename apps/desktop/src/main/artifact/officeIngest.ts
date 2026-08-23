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
    if (opts.ext === '.xlsx') {
      const parsed = await parseXlsxFirstSheet(opts.abs)
      if (parsed) {
        return { format: 'spreadsheet', content: { format: 'spreadsheet', ...parsed } }
      }
      return fail()
    }
    if (opts.ext === '.docx') {
      const html = await parseDocxToHtml(opts.abs)
      if (html) return { format: 'html', content: { format: 'html', html: sanitizeOfficeHtml(html) } }
      return fail()
    }
    const html = await parsePptxToHtml(opts.abs)
    if (html) return { format: 'html', content: { format: 'html', html: sanitizeOfficeHtml(html) } }
    return fail()
  } catch {
    return fail()
  }
}
