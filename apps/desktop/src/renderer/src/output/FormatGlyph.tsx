import { FileTextOutlined, TableOutlined, FundProjectionScreenOutlined, AppstoreOutlined, PictureOutlined, FilePdfOutlined } from '@ant-design/icons'
import type { ArtifactFormat } from '../types/session'
import { formatOf, type WireframeKind } from './formats'

/** Plain outline icon per format — consistent with the rest of the chrome icons (e.g. collapse MenuFoldOutlined). */
export function getFormatIcon(format?: ArtifactFormat): JSX.Element {
  switch (formatOf(format).icon) {
    case 'table':
      return <TableOutlined />
    case 'presentation':
      return <FundProjectionScreenOutlined />
    case 'appWindow':
      return <AppstoreOutlined />
    case 'image':
      return <PictureOutlined />
    case 'pdf':
      return <FilePdfOutlined />
    case 'fileText':
    default:
      return <FileTextOutlined />
  }
}

const SIZE_PX: Record<string, number> = { sm: 18, md: 40, lg: 88 }

const WIREFRAME_CLS: Record<WireframeKind, string> = {
  page: 'ft-glyph-wf-page',
  grid: 'ft-glyph-wf-grid',
  slide: 'ft-glyph-wf-slide',
  window: 'ft-glyph-wf-window',
}

const ICON_EL: Record<string, JSX.Element> = {
  fileText: <FileTextOutlined />,
  table: <TableOutlined />,
  presentation: <FundProjectionScreenOutlined />,
  appWindow: <AppstoreOutlined />,
  image: <PictureOutlined />,
  pdf: <FilePdfOutlined />,
}

interface FormatGlyphProps {
  format?: ArtifactFormat
  size?: 'sm' | 'md' | 'lg'
  className?: string
}

export default function FormatGlyph({
  format,
  size = 'md',
  className,
}: FormatGlyphProps): JSX.Element {
  const meta = formatOf(format)
  const px = SIZE_PX[size] ?? SIZE_PX.md

  return (
    <span
      className={`ft-format-glyph ${WIREFRAME_CLS[meta.wireframe]}${className ? ' ' + className : ''}`}
      style={{ width: px, height: px, fontSize: px * 0.38 }}
    >
      <span className="ft-glyph-icon">{ICON_EL[meta.icon] ?? ICON_EL.appWindow}</span>
    </span>
  )
}
