import type { ArtifactFormat } from '../../types/session'

/**
 * Pure export-menu decision for the artifact editor shell. It computes *which*
 * menu items an artifact's export control should offer; the component maps each
 * item kind back to a label (via i18n) and an export extension. Kept free of
 * React/antd so it can be imported directly by a .selfcheck.mjs.
 *
 * "Lineage" rule (user requirement D): a pure web artifact (format 'html' with
 * no office source) must NOT offer Word/PPTX export — it is a web page, not a
 * document. But an *office-lineage* html artifact (a docx/pptx whose preview was
 * hydrated into an editable html) MUST keep its native re-export, because that
 * is the only way to get the edited result back into the original format.
 * Lineage is read from `sourcePath` (the original file's extension).
 */

export type ExportItemKind = 'html' | 'pdf' | 'pptx' | 'docx'

export type ExportMenuSpec =
  | { mode: 'hidden' } // app — no export control
  | { mode: 'single' } // one native download button (no sub-menu)
  | { mode: 'menu'; items: ExportItemKind[] }

export interface ExportMenuInput {
  format: ArtifactFormat
  sourcePath?: string
}

const DOCX_RE = /\.(docx|doc)$/i
const XLSX_RE = /\.xlsx$/i
const PPTX_RE = /\.pptx?$/i
// A `format:'file'` card whose original file is a modern office document.
// Note: only docx/xlsx/pptx here — legacy .doc/.ppt only ever appear on
// `format:'html'` artifacts (their preview), never on a file card.
const OFFICE_FILE_RE = /\.(docx|xlsx|pptx)$/i

export function exportMenuItemsFor({ format, sourcePath }: ExportMenuInput): ExportMenuSpec {
  if (format === 'app') return { mode: 'hidden' }
  if (format === 'image') return { mode: 'single' }

  const sp = sourcePath ?? ''
  const officeFile = format === 'file' && OFFICE_FILE_RE.test(sp)
  const isPptx = PPTX_RE.test(sp)
  const isDocx = DOCX_RE.test(sp)

  // Spreadsheet office file: original bytes are the native export (single button).
  if (officeFile && XLSX_RE.test(sp)) return { mode: 'single' }

  // Deck (ppt blueprint): PPTX + PDF.
  if (format === 'deck') return { mode: 'menu', items: ['pptx', 'pdf'] }

  if (officeFile || format === 'html') {
    if (officeFile) {
      // Word office file (hydrated DocEditor) — user C: no PDF. Single item → collapse to single.
      if (isDocx) return { mode: 'single' }
      // Presentation office file — PDF stays (same as deck).
      if (isPptx) return { mode: 'menu', items: ['pptx', 'pdf'] }
    }
    // format === 'html'
    // Presentation-lineage html: keep PPTX (native re-export) + PDF.
    if (isPptx) return { mode: 'menu', items: ['html', 'pdf', 'pptx'] }
    // Word-lineage html: keep Word (native re-export), drop PDF (user C).
    if (isDocx) return { mode: 'menu', items: ['html', 'docx'] }
    // Pure web artifact — user D: no Word/PPTX.
    return { mode: 'menu', items: ['html', 'pdf'] }
  }

  return { mode: 'single' }
}
