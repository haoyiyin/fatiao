import { useCallback, useEffect, useRef, useState } from 'react'
import type { ArtifactContent, HtmlContent } from './useArtifactDraft'
import { useSplitPane } from './useSplitPane'
import {
  isHtmlDeck,
  persistHtmlFromLiveDoc,
  prepareOfficeHtmlSrcDoc,
  stripUnsafeOfficeHtml,
} from './deckHtml'
import PresentationEditor from './PresentationEditor'

interface HtmlEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: 'zh' | 'en'
  showCode: boolean
  applyEpoch: number
}

function isHtmlContent(c: ArtifactContent | null): c is HtmlContent {
  return c != null && c.type === 'html' && typeof (c as HtmlContent).html === 'string'
}

export default function HtmlEditor({ draft, setDraft, locale, showCode, applyEpoch }: HtmlEditorProps): JSX.Element {
  const [ratio, onDrag] = useSplitPane()

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      if (!isHtmlContent(draft)) return
      setDraft({ ...draft, html: e.target.value })
    },
    [draft, setDraft],
  )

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
      <InPlaceHtmlCanvas
        html={draft.html}
        setDraft={setDraft}
        locale={locale}
        applyEpoch={applyEpoch}
      />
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
        <iframe
          className="ft-html-preview"
          sandbox=""
          srcDoc={prepareOfficeHtmlSrcDoc(draft.html)}
          title="HTML preview"
        />
      </div>
    </div>
  )
}

function InPlaceHtmlCanvas({
  html,
  setDraft,
  locale,
  applyEpoch,
}: {
  html: string
  setDraft: (next: ArtifactContent) => void
  locale: 'zh' | 'en'
  applyEpoch: number
}): JSX.Element {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const editingRef = useRef(false)
  const seededRef = useRef<string | null>(null)
  const lastHtmlRef = useRef<string | null>(null)
  const lastEpochRef = useRef<number | null>(null)
  const pendingScrollRef = useRef<{ x: number; y: number } | null>(null)
  const setDraftRef = useRef(setDraft)
  const [srcDoc, setSrcDoc] = useState(() => prepareOfficeHtmlSrcDoc(html))
  useEffect(() => {
    setDraftRef.current = setDraft
  }, [setDraft])
  // Undo/agent html reseeds. Own persist must not remount (cursor jump).
  useEffect(() => {
    const epochChanged = lastEpochRef.current !== null && applyEpoch !== lastEpochRef.current
    const epochApplied = lastEpochRef.current !== null
    if (!epochChanged && html === lastHtmlRef.current) return
    lastEpochRef.current = applyEpoch
    // On an epoch-forced reseed (undo/redo), remember scroll so we can restore it.
    if (epochChanged) {
      const win = iframeRef.current?.contentWindow
      if (win) {
        pendingScrollRef.current = { x: win.scrollX, y: win.scrollY }
      }
    } else if (!epochApplied) {
      // First mount / agent load: do not restore scroll.
      pendingScrollRef.current = null
    }
    lastHtmlRef.current = html
    const next = prepareOfficeHtmlSrcDoc(html)
    seededRef.current = next
    editingRef.current = false
    setSrcDoc(next)
  }, [html, applyEpoch])

  const commit = useCallback(() => {
    const doc = iframeRef.current?.contentDocument
    if (!doc) return
    const next = persistHtmlFromLiveDoc(doc)
    if (next === seededRef.current) return
    seededRef.current = next
    lastHtmlRef.current = next
    setDraftRef.current({ type: 'html', html: next })
  }, [])

  const handleLoad = useCallback(() => {
    const doc = iframeRef.current?.contentDocument
    if (!doc || !doc.body) return
    // Restore pending scroll captured before an epoch-forced reseed.
    if (pendingScrollRef.current) {
      const { x, y } = pendingScrollRef.current
      pendingScrollRef.current = null
      try {
        iframeRef.current?.contentWindow?.scrollTo(x, y)
      } catch {
        // ignore cross-origin / scroll restore failures
      }
    }
    stripUnsafeOfficeHtml(doc)
    doc.body.contentEditable = 'true'
    const onInput = (): void => {
      editingRef.current = true
      commit()
    }
    const onBlur = (): void => {
      editingRef.current = false
      commit()
    }
    doc.body.addEventListener('input', onInput)
    doc.body.addEventListener('blur', onBlur)
  }, [commit])

  const exec = useCallback((cmd: string, value?: string) => {
    const doc = iframeRef.current?.contentDocument
    if (!doc) return
    doc.body?.focus()
    doc.execCommand(cmd, false, value)
    commit()
  }, [commit])

  const btn = (label: string, cmd: string, value?: string, title?: string): JSX.Element => (
    <button
      type="button"
      className="ft-word-toolbar-btn"
      title={title ?? label}
      onMouseDown={(e) => {
        e.preventDefault()
        exec(cmd, value)
      }}
    >
      {label}
    </button>
  )

  return (
    <div className="ft-html-editor">
      <div className="ft-word-toolbar">
        {btn('B', 'bold', undefined, locale === 'zh' ? '加粗' : 'Bold')}
        {btn('I', 'italic', undefined, locale === 'zh' ? '斜体' : 'Italic')}
        {btn('U', 'underline', undefined, locale === 'zh' ? '下划线' : 'Underline')}
        <span className="ft-word-toolbar-sep" />
        {btn('H1', 'formatBlock', 'H1', 'Heading 1')}
        {btn('H2', 'formatBlock', 'H2', 'Heading 2')}
        {btn('H3', 'formatBlock', 'H3', 'Heading 3')}
        <span className="ft-word-toolbar-sep" />
        {btn('•', 'insertUnorderedList', undefined, locale === 'zh' ? '项目符号' : 'Bullet list')}
        {btn('1.', 'insertOrderedList', undefined, locale === 'zh' ? '编号列表' : 'Numbered list')}
      </div>
      <iframe
        ref={iframeRef}
        className="ft-html-preview ft-html-editor-frame"
        sandbox="allow-same-origin"
        srcDoc={srcDoc}
        title="HTML editor"
        onLoad={handleLoad}
      />
    </div>
  )
}
