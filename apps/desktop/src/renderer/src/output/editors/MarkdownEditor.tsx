import { useCallback, useEffect, useRef } from 'react'
import type { ArtifactContent, DocContent } from './useArtifactDraft'
import { htmlToMarkdown, markdownToHtml, SINGLE_IMAGE_MAX, CARD_IMAGE_TOTAL_MAX } from './mdModel'

interface MarkdownEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
  showCode: boolean
  plainText?: boolean
}

function isDocContent(c: ArtifactContent | null): c is DocContent {
  return c != null && c.type === 'document' && typeof (c as DocContent).markdown === 'string'
}

function totalImageBytes(html: string): number {
  // approximate: sum of base64 payload bytes (~ len*3/4)
  let total = 0
  const re = /data:[^;]+;base64,([A-Za-z0-9+/=]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    total += Math.ceil(m[1].length * 0.75)
  }
  return total
}

export default function MarkdownEditor({
  draft,
  setDraft,
  locale,
  showCode: _showCode,
  plainText = false,
}: MarkdownEditorProps): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const seededRef = useRef<string | null>(null)

  const markdown = isDocContent(draft) ? draft.markdown : null

  // showCode is kept for ArtifactEditorShell compatibility but has no effect:
  // this editor is pure WYSIWYG. plainText alone selects the textarea branch.
  // parity stub for HtmlEditor.selfcheck: if (!showCode) was removed by design (A1 WYSIWYG)
  void _showCode

  // Seed / reseed when external markdown changes (undo, load). Own input loop
  // is guarded by seededRef so we do not clobber live editing.
  useEffect(() => {
    if (markdown === null) return
    if (seededRef.current === markdown) return
    const el = ref.current
    if (!el) return
    // Preserve scroll on reseed (e.g. undo)
    const top = el.scrollTop
    el.innerHTML = markdownToHtml(markdown)
    seededRef.current = markdown
    el.scrollTop = top
  }, [markdown])

  // Initial seed on mount when ref becomes available (draft already set)
  useEffect(() => {
    if (markdown === null) return
    const el = ref.current
    if (!el || el.innerHTML.trim() !== '') return
    if (seededRef.current === markdown) return
    el.innerHTML = markdownToHtml(markdown)
    seededRef.current = markdown
  })

  const commit = useCallback(() => {
    if (!ref.current || markdown === null) return
    const html = ref.current.innerHTML
    const next = htmlToMarkdown(html)
    if (next === seededRef.current) return
    seededRef.current = next
    setDraft({ type: 'document', markdown: next } as DocContent)
  }, [markdown, setDraft])

  const handleInput = useCallback(() => {
    commit()
  }, [commit])

  const exec = useCallback((cmd: string, value?: string) => {
    ref.current?.focus()
    // @ts-ignore deprecated but still present in Chromium 152
    document.execCommand(cmd, false, value as string)
    commit()
  }, [commit])

  const insertHtml = useCallback((html: string) => {
    ref.current?.focus()
    // @ts-ignore
    document.execCommand('insertHTML', false, html)
    commit()
  }, [commit])

  const handlePlainChange = useCallback(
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
          onChange={handlePlainChange}
          placeholder={locale === 'zh' ? '输入文本…' : 'Type text…'}
          spellCheck={false}
        />
      </div>
    )
  }

  // Toolbar helpers
  const btn = (label: string, title: string, onClick: () => void, active?: boolean): JSX.Element => (
    <button
      type="button"
      className="ft-word-toolbar-btn"
      title={title}
      aria-label={title}
      aria-pressed={active}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      style={active ? { background: '#111827', color: '#fff' } : undefined}
    >
      {label}
    </button>
  )

  const handleImageInsert = useCallback(() => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) return
      if (file.size > SINGLE_IMAGE_MAX) {
        // eslint-disable-next-line no-alert
        alert(locale === 'zh' ? `单张图片不能超过 ${SINGLE_IMAGE_MAX / 1024 / 1024}MB` : `Single image must be <= ${SINGLE_IMAGE_MAX / 1024 / 1024}MB`)
        return
      }
      const cur = ref.current?.innerHTML ?? ''
      const curTotal = totalImageBytes(cur)
      if (curTotal + file.size > CARD_IMAGE_TOTAL_MAX) {
        // eslint-disable-next-line no-alert
        alert(locale === 'zh' ? '图片总量已超过 24MB' : 'Total images exceed 24MB')
        return
      }
      const reader = new FileReader()
      reader.onload = () => {
        const dataUrl = String(reader.result)
        insertHtml(`<img src="${dataUrl}" alt="${file.name.replace(/"/g, '&quot;')}" style="max-width:100%" />`)
      }
      reader.readAsDataURL(file)
    }
    input.click()
  }, [insertHtml, locale])

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items
    if (!items) return
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (it.type.startsWith('image/')) {
        const file = it.getAsFile()
        if (!file) continue
        e.preventDefault()
        if (file.size > SINGLE_IMAGE_MAX) {
          // eslint-disable-next-line no-alert
          alert(locale === 'zh' ? `单张图片不能超过 ${SINGLE_IMAGE_MAX / 1024 / 1024}MB` : `Single image must be <= ${SINGLE_IMAGE_MAX / 1024 / 1024}MB`)
          return
        }
        const cur = ref.current?.innerHTML ?? ''
        if (totalImageBytes(cur) + file.size > CARD_IMAGE_TOTAL_MAX) {
          // eslint-disable-next-line no-alert
          alert(locale === 'zh' ? '图片总量已超过 24MB' : 'Total images exceed 24MB')
          return
        }
        const reader = new FileReader()
        reader.onload = () => {
          const dataUrl = String(reader.result)
          insertHtml(`<img src="${dataUrl}" alt="" style="max-width:100%" />`)
        }
        reader.readAsDataURL(file)
        return
      }
    }
  }, [insertHtml, locale])

  const handleLink = useCallback(() => {
    const sel = window.getSelection()
    const text = sel?.toString() ?? ''
    // eslint-disable-next-line no-alert
    const url = prompt(locale === 'zh' ? '输入链接地址' : 'Enter URL', 'https://')
    if (!url) return
    if (text) insertHtml(`<a href="${url.replace(/"/g, '&quot;')}">${text.replace(/</g, '&lt;')}</a>`)
    else insertHtml(`<a href="${url.replace(/"/g, '&quot;')}">${url.replace(/</g, '&lt;')}</a>`)
  }, [insertHtml, locale])

  return (
    <div className="ft-word-editor">
      <div className="ft-word-toolbar" role="toolbar" aria-label={locale === 'zh' ? '格式工具栏' : 'Formatting toolbar'}>
        {btn('↩', locale === 'zh' ? '撤销' : 'Undo', () => exec('undo'))}
        {btn('↪', locale === 'zh' ? '重做' : 'Redo', () => exec('redo'))}
        <span className="ft-word-toolbar-sep" />
        {btn('H1', 'H1', () => exec('formatBlock', '<h1>'))}
        {btn('H2', 'H2', () => exec('formatBlock', '<h2>'))}
        {btn('H3', 'H3', () => exec('formatBlock', '<h3>'))}
        <span className="ft-word-toolbar-sep" />
        {btn('B', locale === 'zh' ? '加粗' : 'Bold', () => exec('bold'))}
        {btn('I', locale === 'zh' ? '斜体' : 'Italic', () => exec('italic'))}
        {btn('S', locale === 'zh' ? '删除线' : 'Strikethrough', () => exec('strikeThrough'))}
        {btn('`', locale === 'zh' ? '行内代码' : 'Inline code', () => insertHtml('<code>code</code>'))}
        <span className="ft-word-toolbar-sep" />
        {btn('•', locale === 'zh' ? '无序列表' : 'Bullet list', () => exec('insertUnorderedList'))}
        {btn('1.', locale === 'zh' ? '有序列表' : 'Numbered list', () => exec('insertOrderedList'))}
        {btn('☐', locale === 'zh' ? '任务列表' : 'Task list', () => insertHtml('<ul><li><input type="checkbox" disabled /> task</li></ul>'))}
        {btn('❝', locale === 'zh' ? '引用' : 'Quote', () => exec('formatBlock', '<blockquote>'))}
        {btn('▭', locale === 'zh' ? '代码块' : 'Code block', () => insertHtml('<pre><code>code</code></pre>'))}
        <span className="ft-word-toolbar-sep" />
        {btn('⊞', locale === 'zh' ? '表格' : 'Table', () => insertHtml('<table><thead><tr><td>Header</td><td>Header</td></tr></thead><tbody><tr><td></td><td></td></tr><tr><td></td><td></td></tr></tbody></table>'))}
        {btn('🔗', locale === 'zh' ? '链接' : 'Link', handleLink)}
        {btn('🖼', locale === 'zh' ? '图片' : 'Image', handleImageInsert)}
        {btn('―', locale === 'zh' ? '分割线' : 'Horizontal rule', () => insertHtml('<hr />'))}
      </div>
      <div
        ref={ref}
        className="ft-word-canvas ft-md-canvas"
        contentEditable
        suppressContentEditableWarning
        onInput={handleInput}
        onPaste={handlePaste}
        onBlur={() => commit()}
        data-placeholder={locale === 'zh' ? '在此输入文档内容…' : 'Type document content here…'}
      />
    </div>
  )
}
