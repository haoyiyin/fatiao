// exportMenu.ts — renderer-side pure decision for export ordering
// Ordered per product spec: md>docx, csv>xlsx, pdf>pptx.
// Mirrors apps/desktop/src/main/artifact/exportMenu.ts.

export type ExportItemKind = 'md' | 'docx' | 'csv' | 'xlsx' | 'pdf' | 'pptx' | 'html'

export type ExportMenuSpec =
  | { mode: 'hidden' }
  | { mode: 'single' }
  | { mode: 'menu'; items: ExportItemKind[] }

export interface ExportMenuInput {
  format: string
  sourcePath?: string
}

const DOCX_RE = /\.(docx|doc)$/i
const PPTX_RE = /\.pptx?$/i

export function exportMenuItemsFor({ format, sourcePath }: ExportMenuInput): ExportMenuSpec {
  if (format === 'app') return { mode: 'hidden' }
  if (format === 'image') return { mode: 'single' }
  if (format === 'document' || format === 'word' || format === 'doc') {
    return { mode: 'menu', items: ['md', 'docx'] }
  }
  if (format === 'spreadsheet' || format === 'sheet') {
    return { mode: 'menu', items: ['csv', 'xlsx'] }
  }
  if (format === 'deck') return { mode: 'menu', items: ['pdf', 'pptx'] }
  if (format === 'html') {
    const sp = sourcePath ?? ''
    if (PPTX_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'pptx'] }
    if (DOCX_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'pptx'] }
    return { mode: 'menu', items: ['pdf', 'pptx'] }
  }
  const sp = sourcePath ?? ''
  if (PPTX_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'pptx'] }
  if (DOCX_RE.test(sp)) return { mode: 'menu', items: ['md', 'docx'] }
  if (/\.xlsx$/i.test(sp) || /\.csv$/i.test(sp)) return { mode: 'menu', items: ['csv', 'xlsx'] }
  return { mode: 'single' }
}
