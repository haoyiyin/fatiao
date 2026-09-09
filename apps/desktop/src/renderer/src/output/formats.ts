import type { ArtifactFormat } from '../types/session'

/** Closed icon vocabulary for artifact format rendering (renderer-local). */
export const OUTPUT_ICONS = ['fileText', 'table', 'presentation', 'appWindow', 'image', 'pdf'] as const
export type OutputIcon = (typeof OUTPUT_ICONS)[number]

export type WireframeKind = 'page' | 'grid' | 'slide' | 'window'

export interface FormatMeta {
  icon: OutputIcon
  wireframe: WireframeKind
  nounZh: string
  nounEn: string
}

/** Per-format metadata table — matches the reference project's closed vocabulary. */
export const FORMAT_META: Record<ArtifactFormat, FormatMeta> = {
  document: { icon: 'fileText', wireframe: 'page', nounZh: '文档', nounEn: 'Doc' },
  word: { icon: 'fileText', wireframe: 'page', nounZh: 'Word 文档', nounEn: 'Word Doc' },
  spreadsheet: { icon: 'table', wireframe: 'grid', nounZh: '表格', nounEn: 'Sheet' },
  app: { icon: 'appWindow', wireframe: 'window', nounZh: '应用', nounEn: 'App' },
  image: { icon: 'image', wireframe: 'window', nounZh: '图片', nounEn: 'Image' },
  html: { icon: 'fileText', wireframe: 'page', nounZh: '网页', nounEn: 'HTML' },
  pdf: { icon: 'pdf', wireframe: 'page', nounZh: 'PDF 文档', nounEn: 'PDF' },
  file: { icon: 'fileText', wireframe: 'page', nounZh: '文件', nounEn: 'File' },
  office: { icon: 'fileText', wireframe: 'page', nounZh: 'Office 文档', nounEn: 'Office' },
  doc: { icon: 'fileText', wireframe: 'page', nounZh: '文档', nounEn: 'Doc' },
  sheet: { icon: 'table', wireframe: 'grid', nounZh: '表格', nounEn: 'Sheet' },
  deck: { icon: 'presentation', wireframe: 'slide', nounZh: '演示', nounEn: 'Deck' },
}

/** Resolve to FORMAT_META entry, falling back to `app` when missing or unknown. */
export function formatOf(format?: ArtifactFormat): FormatMeta {
  if (format && FORMAT_META[format]) return FORMAT_META[format]
  return FORMAT_META.app
}

/**
 * Display title for an artifact: if the stored title already ends with a file
 * extension, use it as-is. Otherwise fall back to the basename of `sourcePath`
 * (which keeps its extension) when one is available. Falls back to `title`.
 * Pure — performs no I/O.
 */
export function displayArtifactTitle(title: string, sourcePath?: string): string {
  if (hasExtension(title)) return title
  if (sourcePath) {
    const base = sourcePath.split(/[\\/]/).pop()
    if (base && hasExtension(base)) return base
  }
  return title
}

function hasExtension(s: string): boolean {
  return /\.([^./\\])+$/.test(s)
}

/** Map an OutputIcon to its canonical wireframe shape. */
export function wireframeOf(icon: OutputIcon): WireframeKind {
  switch (icon) {
    case 'fileText':
      return 'page'
    case 'table':
      return 'grid'
    case 'presentation':
      return 'slide'
    case 'appWindow':
      return 'window'
    case 'image':
      return 'window'
    case 'pdf':
      return 'page'
  }
}
