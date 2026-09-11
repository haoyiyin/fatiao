// HtmlEditor — RULE: the rendered page is READ-ONLY; editing happens in the source.
// There is deliberately no toolbar and no WYSIWYG path here (no contentEditable,
// no designMode, no document.execCommand): clicking into the preview must never
// mutate the artifact. The single commit path for this editor is the source
// <textarea> (onChange -> setDraft); the preview always re-derives from draft.html.
// Default (showCode === false) = read-only preview; the shell's edit icon flips to
// the source view (textarea left / live preview right, draggable divider).
import { useCallback } from 'react'
import type { ArtifactContent, HtmlContent } from './useArtifactDraft'
import { useSplitPane } from './useSplitPane'
import { prepareOfficeHtmlSrcDoc } from './deckHtml'

interface HtmlEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
  showCode: boolean
  // Kept for shell parity: the read-only preview derives purely from draft.html,
  // so it needs no epoch-reseed bookkeeping anymore.
  applyEpoch: number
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

  if (!isHtmlContent(draft)) {
    return (
      <div className="ft-editor-md-empty">
        <span className="ft-editor-md-empty-text">
          {locale === 'zh' ? '无法加载 HTML 内容' : 'Cannot load HTML content'}
        </span>
      </div>
    )
  }

  // Read-only preview: fully sandboxed (no allow-same-origin), never editable.
  const preview = (
    <iframe
      className="ft-html-preview"
      sandbox=""
      srcDoc={prepareOfficeHtmlSrcDoc(draft.html)}
      title="HTML preview"
    />
  )

  if (!showCode) {
    return <div className="ft-html-editor">{preview}</div>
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
        {preview}
      </div>
    </div>
  )
}
