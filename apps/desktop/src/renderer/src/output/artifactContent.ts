// ── Renderer-local artifact content normalizer ──
//
// Mirrored office JSON models — keep in sync with apps/desktop/src/main/artifact/officeModel.ts
// (renderer does not import from main; see useAgentBridge comment: renderer owns its own copy).
// Keep this block identical to officeModel.ts; only the EditorContent union / mappers add the
// type:'doc'|'sheet'|'deck' wrappers.

export type DocRun = { text: string; bold?: boolean; italic?: boolean }
export type DocBlock =
  | { kind: 'paragraph'; runs: DocRun[] }
  | { kind: 'heading'; level: 1 | 2 | 3; runs: DocRun[] }
  | { kind: 'listItem'; ordered: boolean; level: number; runs: DocRun[] }
  | { kind: 'table'; rows: DocRun[][][] }
export type DocModel = { version: 1; blocks: DocBlock[] }

export type CellValue = { t: 's'; v: string } | { t: 'n'; v: number } | { t: 'b'; v: boolean } | { t: 'e' }
export type SheetCell = { ref: string; row: number; col: number; value: CellValue }
export type SheetTab = { name: string; cells: SheetCell[]; maxRow: number; maxCol: number }
export type SheetModel = { version: 1; sheets: SheetTab[] }

export type DeckBlock = { x: number; y: number; w: number; h: number; lines: string[]; color?: string; size?: number }
export type DeckSlide = { bg: string; fg: string; blocks: DeckBlock[] }
export type DeckModel = { version: 1; width: 1280; height: 720; slides: DeckSlide[] }
//
// Disk (main) schema uses `format` as the discriminatedUnion key:
//   { format: 'document', markdown } | { format: 'spreadsheet', columns, rows } | ...
//
// Renderer editors consume a `type`-keyed shape:
//   { type: 'document', markdown } | { type: 'spreadsheet', columns, rows } | ...
//
// These helpers bridge the two shapes so editors can remain unchanged.

export type EditorContent =
  | { type: 'document'; markdown: string }
  | { type: 'word'; markdown: string }
  | { type: 'spreadsheet'; columns: string[]; rows: string[][] }
  | { type: 'app'; payload: unknown }
  | { type: 'image'; path?: string; dataUrl?: string; alt?: string }
  | { type: 'html'; html: string }
  | { type: 'pdf'; markdown: string; pdfFile?: string; text?: string; pageCount?: number }
  | FileContent
  | { type: 'office'; path: string; name?: string; mime?: string; size?: number; sub: 'docx' | 'xlsx' | 'pptx' }
  | { type: 'doc'; doc: DocModel }
  | { type: 'sheet'; sheet: SheetModel }
  | { type: 'deck'; deck: DeckModel }

// ── Named sub-types (re-exported via useArtifactDraft for editor compatibility) ──
export interface DocContent {
  type: 'document'
  markdown: string
}

export interface WordContent {
  type: 'word'
  markdown: string
}

export interface SheetContent {
  type: 'spreadsheet'
  columns: string[]
  rows: string[][]
}

export interface AppContent {
  type: 'app'
  payload: unknown
}

export interface ImageContent {
  type: 'image'
  path?: string
  dataUrl?: string
  alt?: string
}

export interface HtmlContent {
  type: 'html'
  html: string
  // file-origin carry-through: when html comes from format:'file' docx/ppt preview
  path?: string
  name?: string
  previewRef?: string
  sourcePath?: string
  sourceName?: string
  sourcePreviewRef?: string
}

export interface PdfContent {
  type: 'pdf'
  markdown: string
  pdfFile?: string
  text?: string
  pageCount?: number
}

export interface FileContent {
  type: 'file'
  path: string
  name?: string
  mime?: string
  size?: number
  previewHtml?: string
  previewRef?: string
}

export interface OfficeContent {
  type: 'office'
  path: string
  name?: string
  mime?: string
  size?: number
  sub: 'docx' | 'xlsx' | 'pptx'
}

export interface DocEditorContent {
  type: 'doc'
  doc: DocModel
}

export interface SheetEditorContent {
  type: 'sheet'
  sheet: SheetModel
}

export interface DeckEditorContent {
  type: 'deck'
  deck: DeckModel
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Convert disk shape (keyed on `format`) → editor shape (keyed on `type`). */
export function toEditorContent(content: unknown): EditorContent {
  if (!isRecord(content)) {
    return { type: 'app', payload: content }
  }

  const format = content['format']

  if (format === 'document' && typeof content['markdown'] === 'string') {
    return { type: 'document', markdown: content['markdown'] as string }
  }

  if (format === 'word' && typeof content['markdown'] === 'string') {
    return { type: 'word', markdown: content['markdown'] as string }
  }

  if (format === 'spreadsheet' && Array.isArray(content['columns']) && Array.isArray(content['rows'])) {
    return {
      type: 'spreadsheet',
      columns: content['columns'] as string[],
      rows: content['rows'] as string[][],
    }
  }

  if (format === 'app') {
    return { type: 'app', payload: content['payload'] }
  }

  if (format === 'image') {
    return {
      type: 'image',
      path: typeof content['path'] === 'string' ? content['path'] : undefined,
      dataUrl: typeof content['dataUrl'] === 'string' ? content['dataUrl'] : undefined,
      alt: typeof content['alt'] === 'string' ? content['alt'] : undefined,
    }
  }

  if (format === 'html' && typeof content['html'] === 'string') {
    return { type: 'html', html: content['html'] as string }
  }

  if (format === 'pdf' && typeof content['markdown'] === 'string') {
    return {
      type: 'pdf',
      markdown: content['markdown'] as string,
      pdfFile: typeof content['pdfFile'] === 'string' ? (content['pdfFile'] as string) : undefined,
      text: typeof content['text'] === 'string' ? (content['text'] as string) : undefined,
      pageCount: typeof content['pageCount'] === 'number' ? (content['pageCount'] as number) : undefined,
    }
  }

  // 3a: html/spreadsheet shape takes precedence over file fallback — so a
  // `format:'file'` document that already carries converted content mounts the
  // matching editor (docx/pptx → html, xlsx → spreadsheet). Checked before
  // the file card branch so file path does not shadow converted content.
  if (typeof content['html'] === 'string' && (content['html'] as string).trim() !== '') {
    // ponytail: ceiling is "any record with html string → html editor"; upgrade
    // to require format==='html' if non-office file cards start carrying html.
    if (format === 'html' || format === 'file' || !format) {
      return { type: 'html', html: content['html'] as string }
    }
  }
  if (Array.isArray(content['columns']) && Array.isArray(content['rows'])) {
    if (format === 'spreadsheet' || format === 'file' || !format) {
      return {
        type: 'spreadsheet',
        columns: content['columns'] as string[],
        rows: content['rows'] as string[][],
      }
    }
  }

  if (format === 'file' && typeof content['path'] === 'string') {
    const previewHtml =
      typeof content['previewHtml'] === 'string' ? (content['previewHtml'] as string) : undefined
    const p = content['path'] as string
    // 3a demoable without 3b: file+office doc with previewHtml → treat as html
    // so docx/pptx can edit before hydrate. XLSX MUST NOT use previewHtml
    // (its preview is table HTML, not a spreadsheet grid). Keep ≤5 lines.
    if (previewHtml && /\.(docx|doc|pptx?)$/i.test(p)) {
      const name = typeof content['name'] === 'string' ? (content['name'] as string) : undefined
      const previewRef =
        typeof content['previewRef'] === 'string' ? (content['previewRef'] as string) : undefined
      return {
        type: 'html',
        html: previewHtml,
        path: p,
        name,
        previewRef,
        sourcePath: p,
        sourceName: name,
        sourcePreviewRef: previewRef,
      } as unknown as Extract<EditorContent, { type: 'html' }>
    }
    return {
      type: 'file',
      path: p,
      name: typeof content['name'] === 'string' ? (content['name'] as string) : undefined,
      mime: typeof content['mime'] === 'string' ? (content['mime'] as string) : undefined,
      size: typeof content['size'] === 'number' ? (content['size'] as number) : undefined,
      previewHtml,
      previewRef: typeof content['previewRef'] === 'string' ? (content['previewRef'] as string) : undefined,
    }
  }

  if (
    format === 'office' &&
    typeof content['path'] === 'string' &&
    (content['sub'] === 'docx' || content['sub'] === 'xlsx' || content['sub'] === 'pptx')
  ) {
    return {
      type: 'office',
      path: content['path'] as string,
      name: typeof content['name'] === 'string' ? (content['name'] as string) : undefined,
      mime: typeof content['mime'] === 'string' ? (content['mime'] as string) : undefined,
      size: typeof content['size'] === 'number' ? (content['size'] as number) : undefined,
      sub: content['sub'],
    }
  }

  if (format === 'doc' && isRecord(content['doc'])) {
    return { type: 'doc', doc: content['doc'] as DocModel }
  }
  if (format === 'sheet' && isRecord(content['sheet'])) {
    return { type: 'sheet', sheet: content['sheet'] as SheetModel }
  }
  if (format === 'deck' && isRecord(content['deck'])) {
    return { type: 'deck', deck: content['deck'] as DeckModel }
  }

  // Fallback: unknown shape → treat entire value as app payload
  return { type: 'app', payload: content }
}

/** Convert editor shape (keyed on `type`) → disk shape (keyed on `format`). */
export function toDiskContent(editor: EditorContent): unknown {
  switch (editor.type) {
    case 'document':
      return { format: 'document', markdown: editor.markdown }
    case 'word':
      return { format: 'word', markdown: editor.markdown }
    case 'spreadsheet':
      return { format: 'spreadsheet', columns: editor.columns, rows: editor.rows }
    case 'app':
      return { format: 'app', payload: editor.payload }
    case 'image':
      return {
        format: 'image',
        ...(editor.path ? { path: editor.path } : {}),
        ...(editor.dataUrl ? { dataUrl: editor.dataUrl } : {}),
        ...(editor.alt ? { alt: editor.alt } : {}),
      }
    case 'html': {
      const h = editor as HtmlContent
      const fp = h.sourcePath ?? h.path
      if (fp) {
        const n = (h as { sourceName?: string }).sourceName ?? h.name
        const pr = (h as { sourcePreviewRef?: string }).sourcePreviewRef ?? h.previewRef
        return {
          format: 'file',
          path: fp,
          ...(n ? { name: n } : {}),
          previewHtml: editor.html,
          ...(pr ? { previewRef: pr } : {}),
        }
      }
      return { format: 'html', html: editor.html }
    }
    case 'pdf':
      return {
        format: 'pdf',
        markdown: editor.markdown,
        ...(editor.pdfFile ? { pdfFile: editor.pdfFile } : {}),
        ...(editor.text ? { text: editor.text } : {}),
        ...(editor.pageCount != null ? { pageCount: editor.pageCount } : {}),
      }
    case 'file':
      return {
        format: 'file',
        path: editor.path,
        ...(editor.name ? { name: editor.name } : {}),
        ...(editor.mime ? { mime: editor.mime } : {}),
        ...(editor.size != null ? { size: editor.size } : {}),
        ...(editor.previewHtml ? { previewHtml: editor.previewHtml } : {}),
        ...(editor.previewRef ? { previewRef: editor.previewRef } : {}),
      }
    case 'office':
      return {
        format: 'office',
        path: editor.path,
        sub: editor.sub,
        ...(editor.name ? { name: editor.name } : {}),
        ...(editor.mime ? { mime: editor.mime } : {}),
        ...(editor.size != null ? { size: editor.size } : {}),
      }
    case 'doc':
      return { format: 'doc', doc: editor.doc }
    case 'sheet':
      return { format: 'sheet', sheet: editor.sheet }
    case 'deck':
      return { format: 'deck', deck: editor.deck }
  }
}
