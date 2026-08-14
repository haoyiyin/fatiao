import { Typography } from 'antd'
import { OfficePreview, type OfficeSub } from './OfficePreview'
import { SheetGrid } from './SheetGrid'
import { DocxPanel } from './DocxPanel'
import { PptxPanel } from './PptxPanel'

const { Text } = Typography

interface OfficeEditorShellProps {
  artifactId: string
  sub?: OfficeSub
}

function formatTitle(sub: OfficeSub | undefined): string {
  switch (sub) {
    case 'xlsx':
      return 'XLSX 表格'
    case 'docx':
      return 'Word 文档'
    case 'pptx':
      return 'PowerPoint 演示文稿'
    default:
      return 'Office 文档'
  }
}

/**
 * Office 产物编辑壳。xlsx 走可编辑网格，docx 走段落面板，pptx 暂回退只读预览（后续步骤替换）。
 */
export function OfficeEditorShell({ artifactId, sub }: OfficeEditorShellProps): JSX.Element {
  return (
    <div className="ft-office-editor">
      <div className="ft-office-editor-toolbar">
        <Text strong style={{ fontSize: 12 }}>{formatTitle(sub)}</Text>
      </div>
      <div className="ft-office-editor-body">
        {sub === 'xlsx' ? (
          <SheetGrid id={artifactId} />
        ) : sub === 'docx' ? (
          <DocxPanel id={artifactId} />
        ) : sub === 'pptx' ? (
          <PptxPanel id={artifactId} />
        ) : (
          <OfficePreview id={artifactId} sub={sub ?? 'docx'} />
        )}
      </div>
    </div>
  )
}

export default OfficeEditorShell
