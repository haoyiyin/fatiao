// importRouting.ts — pure decision table for Office → native SoR
// No fs / no electron import. Keep table exhaustive + mutation-testable.
//
// `.xlsx/.xls` target 'sheet' (keep every worksheet). `.docx`→markdown unchanged; `.pptx/.ppt` now
// target 'workspace' (an editable open-slide project page, `via: convertPptxToWorkspace`).
// NOTE for callers: target 'sheet' is fulfilled by convertXlsxToSheets (full SheetModel);
// convertXlsxToCsv (first worksheet only) is kept for callers that only take CSV text.
//
// P1-D2: the legacy OLE rows (`.doc/.xls/.ppt`) carry `legacyTo` — the OOXML sibling the engine must
// normalize them to BEFORE any parser runs. They are NOT parsed directly: the OLE container is not a
// zip, so `convertToMd` / `convertXlsxToSheets` / `convertPptxToWorkspace` cannot read them, and the
// engine's own `→txt`/`→csv` is deliberately not used (see `legacyConvert.ts` header). Keeping the
// mapping in this fs-free table means the decision is exhaustively mutation-testable without loading
// the engine module.

export type ImportTarget = 'markdown' | 'csv' | 'sheet' | 'html' | 'workspace' | 'passthrough'

export type ImportRoute = {
  ext: string          // normalized lower ext with dot, e.g. ".docx"
  target: ImportTarget // native artifact intent
  office: boolean      // true => source is an Office file (a copy is preserved for the engine PDF road)
  lossy: boolean       // true => conversion degrades layout/styles
  via: string | null   // converter module hint
  /**
   * Whether importing this extension deletes the source file. ALWAYS `false` since 2026-10-01: the
   * user decided "别人给的 Office 文件" keeps its original (the engine needs those bytes for the
   * fidelity PDF, and the durable copy lives under `artifacts/<id>.orig.<ext>`). Kept as a field
   * rather than removed because callers/tests read it as the statement of the contract; it used to be
   * `office && inSession`, which is exactly the behaviour that was retired.
   */
  deleteSource: boolean
  /** P1-D2: when set, the engine normalizes the source to this OOXML ext first (e.g. '.doc' → '.docx'). */
  legacyTo: string | null
  /**
   * P1-D2: an Office-family extension the bundled engine CANNOT read (.wps). The import must explain
   * that with `E_OFFICE_UNSUPPORTED`; it is not a conversion target and must never be deleteable.
   */
  unsupportedOffice: boolean
}

type TableRow = {
  target: ImportTarget
  office: boolean
  via: string | null
  legacyTo?: string
  unsupportedOffice?: boolean
}

const TABLE: Record<string, TableRow> = {
  '.docx': { target: 'markdown', office: true, via: 'convertToMd' },
  '.doc':  { target: 'markdown', office: true, via: 'convertToMd', legacyTo: '.docx' },
  '.xlsx': { target: 'sheet', office: true, via: 'convertSpreadsheet' },
  '.xls':  { target: 'sheet', office: true, via: 'convertSpreadsheet', legacyTo: '.xlsx' },
  '.csv':  { target: 'csv', office: false, via: null },
  // `.pptx/.ppt` → an editable open-slide project page (`slides/<id>/index.tsx`), NOT the retired
  // single-file deck html. `.ppt` is engine-normalized to `.pptx` first (`legacyTo`), then converted.
  // `office: true` keeps the original bytes (the engine PDF road + the user's own file).
  '.pptx': { target: 'workspace', office: true, via: 'convertPptxToWorkspace' },
  '.ppt':  { target: 'workspace', office: true, via: 'convertPptxToWorkspace', legacyTo: '.pptx' },
  // .wps (WPS Office's default format) is Office-ish but NOT readable by the bundled engine. It is
  // deliberately `office: false` so nothing ever deletes the user's original — the conversion can
  // only ever fail, and a failed conversion must keep the file.
  '.wps':  { target: 'passthrough', office: false, via: null, unsupportedOffice: true },
  '.html': { target: 'html', office: false, via: null },
  '.htm':  { target: 'html', office: false, via: null },
  '.md':   { target: 'markdown', office: false, via: null },
  '.mdx':  { target: 'markdown', office: false, via: null },
}

export function normalizeExt(ext: string): string {
  if (!ext) return ''
  return ext.trim().toLowerCase()
}

export function isOfficeExt(ext: string): boolean {
  const r = TABLE[normalizeExt(ext)]
  return !!r?.office
}

/**
 * `inSession` is retained for call-site compatibility but no longer changes the result: imports do not
 * delete their source any more (see `ImportRoute.deleteSource`), so nothing here depends on the file
 * living inside the session cwd.
 */
export function getImportRoute(ext: string, _inSession: boolean): ImportRoute {
  const n = normalizeExt(ext)
  const hit = TABLE[n]
  if (hit) {
    return {
      ext: n,
      target: hit.target,
      office: hit.office,
      lossy: hit.office, // only Office conversions are lossy; natives are lossless
      via: hit.via,
      deleteSource: false,
      legacyTo: hit.legacyTo ?? null,
      unsupportedOffice: hit.unsupportedOffice === true,
    }
  }
  return { ext: n, target: 'passthrough', office: false, lossy: false, via: null, deleteSource: false, legacyTo: null, unsupportedOffice: false }
}

// Human-readable structured import result for renderer toast/i18n (A3 consumes keys).
// sheetNames: for target 'sheet' — every worksheet kept in the artifact, in workbook order.
export type ImportResultInfo = {
  converted: boolean
  convertedFrom?: string
  convertedTo?: ImportTarget
  /**
   * @deprecated Since 2026-10-01 imports never delete their source (see `ImportRoute.deleteSource`);
   * the message no longer says "原件已删除" for any input. Kept on the type so older callers/tests still
   * compile and are byte-compatible.
   */
  deletedOriginal: boolean
  /** The import kept a durable copy of the original for the engine PDF road (`originalRef`). */
  preservedCopy?: boolean
  lossy: boolean
  warnings: string[]
  sheetNames?: string[]
  reason?: string
}

export function importResultMessage(info: ImportResultInfo): string {
  if (!info.converted) return info.reason ?? ''
  const map: Record<string, string> = { markdown: 'Markdown', csv: 'CSV', sheet: '表格', html: 'HTML', workspace: '幻灯片工程' }
  const to = info.convertedTo ? (map[info.convertedTo] ?? info.convertedTo) : ''
  // 2026-10-01: never "原件已删除" — imports keep the original. An Office import additionally keeps a
  // copy under artifacts/ so exporting a PDF can re-render the ORIGINAL layout with the engine.
  const del = info.deletedOriginal
    ? '原件已删除'
    : info.preservedCopy
      ? '原件已保留（并留存原件副本，导出 PDF 时按原件排版）'
      : '原件保留'
  const loss = info.lossy ? '转换有损（样式与版式会降级）' : ''
  const sheets = info.convertedTo === 'sheet' && info.sheetNames && info.sheetNames.length > 1
    ? `共 ${info.sheetNames.length} 张工作表已保留（${info.sheetNames.join('、')}），预览显示第一张`
    : ''
  return `已转换为 ${to}、${del}${sheets ? '、' + sheets : ''}${loss ? '、' + loss : ''}`
}
