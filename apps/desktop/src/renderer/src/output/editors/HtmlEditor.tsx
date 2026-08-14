import { useCallback } from 'react'
import type { ArtifactContent, HtmlContent } from './useArtifactDraft'
import { useSplitPane } from './useSplitPane'
import { isHtmlDeck } from './deckHtml'
import PresentationEditor from './PresentationEditor'

interface HtmlEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: 'zh' | 'en'
  showCode: boolean
}

function isHtmlContent(c: ArtifactContent | null): c is HtmlContent {
  return c != null && c.type === 'html' && typeof (c as HtmlContent).html === 'string'
}

export default function HtmlEditor({ draft, setDraft, locale, showCode }: HtmlEditorProps): JSX.Element {
  const [ratio, onDrag] = useSplitPane()

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      if (!isHtmlContent(draft)) return
      setDraft({ ...draft, html: e.target.value })
    },
    [draft, setDraft],
  )

  // Deck (section.slide) → filmstrip + stage, no source pane
  if (isHtmlContent(draft) && isHtmlDeck(draft.html)) {
    return <PresentationEditor draft={draft} setDraft={setDraft} locale={locale} />
  }

  if (!isHtmlContent(draft)) {
    return (
      <div className="ft-editor-md-empty">
        <span className="ft-editor-md-empty-text">
          {locale === 'zh' ? '无法加载 HTML 内容' : 'Cannot load HTML content'}
        </span>
      </div>
    )
  }

  if (!showCode) {
    return (
      <div className="ft-artifact-html">
        <iframe className="ft-html-preview" sandbox="" srcDoc={draft.html} title="HTML preview" />
      </div>
    )
  }

  const placeholder = locale === 'zh' ? '输入 HTML…' : 'Type HTML…'

  return (
    <div className="ft-split-pane">
      <div className="ft-split-left" style={{ width: `${ratio * 100}%` }}>
        <textarea
          className="ft-editor-md-textarea"
          value={draft.html}
          onChange={handleChange}
          placeholder={placeholder}
          spellCheck={false}
          style={{ height: '100%', resize: 'none' }}
        />
      </div>
      <div className="ft-split-handle" onMouseDown={onDrag} title={locale === 'zh' ? '拖动调整' : 'Drag to resize'} />
      <div className="ft-split-right" style={{ width: `${(1 - ratio) * 100}%` }}>
        {/* sandbox="" blocks scripts/forms/popups — safe HTML preview without dangerouslySetInnerHTML */}
        <iframe
          className="ft-html-preview"
          sandbox=""
          srcDoc={draft.html}
          title="HTML preview"
        />
      </div>
    </div>
  )
}
