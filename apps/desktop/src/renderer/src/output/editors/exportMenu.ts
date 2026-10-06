// exportMenu.ts — renderer-side pure decision for export ordering
// Ordered per product spec: md>docx, csv>xlsx, pdf>pptx.
// Mirrors apps/desktop/src/main/artifact/exportMenu.ts.

export type ExportItemKind = 'md' | 'docx' | 'csv' | 'xlsx' | 'pdf' | 'pptx'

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
/**
 * P1-D1: sources whose PDF export main routes through the LibreOffice engine. Keep this in lockstep
 * with `OFFICE_SOURCE_EXTS` in main/artifact/officeIngest.ts — the menu may only OFFER what the main
 * process will actually take the engine road for, otherwise 'export PDF' silently becomes printToPDF
 * and the user gets a re-set document while the UI implies fidelity.
 *
 * SYNC NOTE (why this is a hand-copied regex and not an import): the renderer bundle must not import
 * main-process code, so the set is duplicated here. As of 2026-10-01 `OFFICE_SOURCE_EXTS` is the six
 * Office families below.
 */
const ENGINE_PDF_SRC_RE = /\.(docx|xlsx|pptx|doc|xls|ppt)$/i

export function exportMenuItemsFor({ format, sourcePath }: ExportMenuInput): ExportMenuSpec {
  if (format === 'app') return { mode: 'hidden' }
  if (format === 'image') return { mode: 'single' }
  const sp = sourcePath ?? ''
  if (format === 'document' || format === 'word' || format === 'doc') {
    // An imported .docx can ship the engine's PDF of the original — offer it, and offer it FIRST
    // (it is the fidelity one; md stays right next to it because md is the editable SoR).
    if (ENGINE_PDF_SRC_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'md', 'docx'] }
    // Non-Office source (authored md): md stays the editable SoR and first; pdf is appended because the
    // fatiao-docs skill promises "export gives .docx / .pdf in one click" (main printToPDF handles md).
    return { mode: 'menu', items: ['md', 'docx', 'pdf'] }
  }
  if (format === 'spreadsheet' || format === 'sheet') {
    if (ENGINE_PDF_SRC_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'csv', 'xlsx'] }
    return { mode: 'menu', items: ['csv', 'xlsx'] }
  }
  if (format === 'deck') return { mode: 'menu', items: ['pdf', 'pptx'] }
  if (format === 'html') {
    if (PPTX_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'pptx'] }
    if (DOCX_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'pptx'] }
    return { mode: 'menu', items: ['pdf', 'pptx'] }
  }
  if (PPTX_RE.test(sp)) return { mode: 'menu', items: ['pdf', 'pptx'] }
  if (DOCX_RE.test(sp)) return { mode: 'menu', items: ['md', 'docx'] }
  if (/\.xlsx$/i.test(sp) || /\.csv$/i.test(sp)) return { mode: 'menu', items: ['csv', 'xlsx'] }
  return { mode: 'single' }
}
