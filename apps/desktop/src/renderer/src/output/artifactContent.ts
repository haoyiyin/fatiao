// ── Renderer-local artifact content normalizer ──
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

  if (format === 'file' && typeof content['path'] === 'string') {
    return {
      type: 'file',
      path: content['path'] as string,
      name: typeof content['name'] === 'string' ? (content['name'] as string) : undefined,
      mime: typeof content['mime'] === 'string' ? (content['mime'] as string) : undefined,
      size: typeof content['size'] === 'number' ? (content['size'] as number) : undefined,
      previewHtml: typeof content['previewHtml'] === 'string' ? (content['previewHtml'] as string) : undefined,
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
    case 'html':
      return { format: 'html', html: editor.html }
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
  }
}
