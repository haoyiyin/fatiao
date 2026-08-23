import { useCallback, useEffect, useRef } from 'react'
import TurndownService from 'turndown'
import type { ArtifactContent, WordContent } from './useArtifactDraft'

interface WordEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: 'zh' | 'en'
  applyEpoch: number
}

function isWordContent(c: ArtifactContent | null): c is WordContent {
  return c != null && c.type === 'word' && typeof (c as WordContent).markdown === 'string'
}

const td = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '*',
})

// ── Minimal markdown → HTML for contenteditable seeding ──
// ponytail: covers the toolbar subset (headings/bold/italic/code/lists/quote);
// complex constructs degrade to paragraphs. Upgrade if users need tables/code fences WYSIWYG.

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function inline(s: string): string {
  return esc(s)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
}

function mdToHtml(md: string): string {
  const lines = md.split('\n')
  const out: string[] = []
  let list: string[] | null = null
  let para: string[] = []
  const flushList = () => {
    if (list) {
      out.push(`<ul>${list.map((l) => `<li>${inline(l)}</li>`).join('')}</ul>`)
      list = null
    }
  }
  const flushPara = () => {
    if (para.length > 0) {
      out.push(`<p>${inline(para.join(' '))}</p>`)
      para = []
    }
  }
  for (const raw of lines) {
    const line = raw.trimEnd()
    if (line.trim() === '') {
      flushList()
      flushPara()
      continue
    }
    const h = line.match(/^(#{1,3})\s+(.*)$/)
    if (h) {
      flushList()
      flushPara()
      const level = h[1].length
      out.push(`<h${level}>${inline(h[2])}</h${level}>`)
      continue
    }
    const q = line.match(/^>\s?(.*)$/)
    if (q) {
      flushList()
      flushPara()
      out.push(`<blockquote>${inline(q[1])}</blockquote>`)
      continue
    }
    const bullet = line.match(/^[-*]\s+(.*)$/)
    if (bullet) {
      flushPara()
      list = list ?? []
      list.push(bullet[1])
      continue
    }
    flushList()
    para.push(line)
  }
  flushList()
  flushPara()
  return out.join('')
}

export default function WordEditor({ draft, setDraft, locale, applyEpoch }: WordEditorProps): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const editingRef = useRef(false)
  const seededRef = useRef<string | null>(null)
  const lastEpochRef = useRef<number | null>(null)

  const markdown = isWordContent(draft) ? draft.markdown : null

  // Undo/agent reseeds. Own persist must not wipe the live canvas.
  useEffect(() => {
    if (markdown === null) return
    const epochChanged = lastEpochRef.current !== null && applyEpoch !== lastEpochRef.current
    lastEpochRef.current = applyEpoch
    if (!epochChanged && seededRef.current === markdown) return
    const el = ref.current
    const scrollTop = epochChanged && el ? el.scrollTop : undefined
    seededRef.current = markdown
    editingRef.current = false
    if (el) {
      el.innerHTML = mdToHtml(markdown)
      if (scrollTop !== undefined) {
        el.scrollTop = scrollTop
      }
    }
  }, [markdown, applyEpoch])

  const handleInput = useCallback(() => {
    if (!ref.current || markdown === null) return
    editingRef.current = true
    const next = td.turndown(ref.current)
    if (next !== seededRef.current) {
      seededRef.current = next
      setDraft({ type: 'word', markdown: next })
    }
  }, [markdown, setDraft])

  const exec = useCallback((cmd: string, value?: string) => {
    ref.current?.focus()
    document.execCommand(cmd, false, value)
    // execCommand is synchronous — reflect immediately into state
    if (ref.current) {
      editingRef.current = true
      const next = td.turndown(ref.current)
      if (next !== seededRef.current) {
        seededRef.current = next
        setDraft({ type: 'word', markdown: next })
      }
    }
  }, [setDraft])

  const btn = (label: string, cmd: string, value?: string, title?: string): JSX.Element => (
    <button
      type="button"
      className="ft-word-toolbar-btn"
      title={title ?? label}
      onMouseDown={(e) => {
        // Prevent blur before execCommand
        e.preventDefault()
        exec(cmd, value)
      }}
    >
      {label}
    </button>
  )

  if (markdown === null) {
    return (
      <div className="ft-editor-md-empty">
        <span className="ft-editor-md-empty-text">
          {locale === 'zh' ? '无法加载 Word 文档内容' : 'Cannot load Word document content'}
        </span>
      </div>
    )
  }

  return (
    <div className="ft-word-editor">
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
        {btn('❝', 'formatBlock', 'BLOCKQUOTE', locale === 'zh' ? '引用' : 'Quote')}
      </div>
      <div
        ref={ref}
        className="ft-word-canvas"
        contentEditable
        suppressContentEditableWarning
        onInput={handleInput}
        onBlur={() => {
          editingRef.current = false
        }}
        data-placeholder={locale === 'zh' ? '在此输入文档内容…' : 'Type document content here…'}
      />
    </div>
  )
}
