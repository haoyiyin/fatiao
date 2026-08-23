import { useCallback } from 'react'
import { Markdown } from '../../chat/Markdown'
import type { ArtifactContent, DocContent } from './useArtifactDraft'
import { useSplitPane } from './useSplitPane'

interface MarkdownEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: 'zh' | 'en'
  showCode: boolean
  plainText?: boolean
}

function isDocContent(c: ArtifactContent | null): c is DocContent {
  return c != null && c.type === 'document' && typeof (c as DocContent).markdown === 'string'
}

export default function MarkdownEditor({
  draft,
  setDraft,
  locale,
  showCode,
  plainText = false,
}: MarkdownEditorProps): JSX.Element {
  const [ratio, onDrag] = useSplitPane()

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      if (!isDocContent(draft)) return
      setDraft({ ...draft, markdown: e.target.value })
    },
    [draft, setDraft],
  )

  if (!isDocContent(draft)) {
    return (
      <div className="ft-editor-md-empty">
        <span className="ft-editor-md-empty-text">
          {locale === 'zh' ? '无法加载文档内容' : 'Cannot load document content'}
        </span>
      </div>
    )
  }

  if (plainText) {
    return (
      <div className="ft-editor-md-preview" style={{ padding: 0 }}>
        <textarea
          className="ft-editor-md-textarea"
          value={draft.markdown}
          onChange={handleChange}
          placeholder={locale === 'zh' ? '输入文本…' : 'Type text…'}
          spellCheck={false}
        />
      </div>
    )
  }

  if (!showCode) {
    return (
      <div className="ft-editor-md-preview">
        <Markdown>{draft.markdown}</Markdown>
      </div>
    )
  }

  const placeholder =
    locale === 'zh' ? '输入 Markdown…' : 'Type Markdown…'

  return (
    <div className="ft-split-pane">
      <div className="ft-split-left" style={{ width: `${ratio * 100}%` }}>
        <textarea
          className="ft-editor-md-textarea"
          value={draft.markdown}
          onChange={handleChange}
          placeholder={placeholder}
          spellCheck={false}
          style={{ height: '100%', resize: 'none' }}
        />
      </div>
      <div className="ft-split-handle" onMouseDown={onDrag} title={locale === 'zh' ? '拖动调整' : 'Drag to resize'} />
      <div className="ft-split-right" style={{ width: `${(1 - ratio) * 100}%` }}>
        <div className="ft-editor-md-preview">
          <Markdown>{draft.markdown}</Markdown>
        </div>
      </div>
    </div>
  )
}
