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
}

/** Resolve to FORMAT_META entry, falling back to `app` when missing or unknown. */
export function formatOf(format?: ArtifactFormat): FormatMeta {
  if (format && FORMAT_META[format]) return FORMAT_META[format]
  return FORMAT_META.app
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
