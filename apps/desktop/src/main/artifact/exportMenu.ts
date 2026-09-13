// exportMenu.ts — main-side pure decision for export ordering
// Ordered per product spec: md>docx, csv>xlsx, pdf>pptx.
// Kept renderer-compatible shape so both sides agree.

export type ExportItemKind = 'md' | 'docx' | 'csv' | 'xlsx' | 'pdf' | 'pptx' | 'html'

export type ExportMenuSpec =
  | { mode: 'hidden' }
  | { mode: 'single' }
  | { mode: 'menu'; items: ExportItemKind[] }

export interface ExportMenuInput {
  format: string // ArtifactFormat / content.format
  sourcePath?: string
}

const DOCX_RE = /\.(docx|doc)$/i
const PPTX_RE = /\.pptx?$/i

export function exportMenuItemsFor({ format, sourcePath }: ExportMenuInput): ExportMenuSpec {
  if (format === 'app') return { mode: 'hidden' }
  if (format === 'image') return { mode: 'single' }
  // markdown/document & word → md first
  if (format === 'document' || format === 'word' || format === 'doc') {
    return { mode: 'menu', items: ['md', 'docx'] }
  }
  // csv/grid: spreadsheet / sheet
  if (format === 'spreadsheet' || format === 'sheet') {
    return { mode: 'menu', items: ['csv', 'xlsx'] }
  }
  // deck: present as html-presented → pdf first
  if (format === 'deck') return { mode: 'menu', items: ['pdf', 'pptx'] }
  if (format === 'html') {
    const sp = sourcePath ?? ''
    // html lineage pptx → pdf+pptx
    if (PPTX_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'pptx'] }
    if (DOCX_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'pptx'] } // also paginated doc → pdf preferred
    return { mode: 'menu', items: ['pdf', 'pptx'] }
  }
  // file/office fallthrough
  const sp = sourcePath ?? ''
  if (PPTX_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'pptx'] }
  if (DOCX_RE.test(sp)) return { mode: 'menu', items: ['md', 'docx'] }
  if (/\.xlsx$/i.test(sp) || /\.csv$/i.test(sp)) return { mode: 'menu', items: ['csv', 'xlsx'] }
  return { mode: 'single' }
}
