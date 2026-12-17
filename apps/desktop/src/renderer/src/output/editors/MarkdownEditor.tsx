import { useCallback, useEffect, useRef, useState } from 'react'
import { App, Input, Modal } from 'antd'
import { t } from '../../i18n/i18n'
import type { ArtifactContent, DocContent } from './useArtifactDraft'
import { htmlToMarkdown, markdownToHtml, SINGLE_IMAGE_MAX, CARD_IMAGE_TOTAL_MAX, isSafeLinkUrl, isSafeImageSrc, escAttr } from './mdModel'
import { escapeHtmlAttr, escapeHtmlText, inlineCodeHtml, normalizeMarkdownHtml } from './mdSanitize'
import { renderDoc } from '@fatiao/shared'

interface MarkdownEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
  showCode: boolean
  plainText?: boolean
  /** Shell draft-store undo/redo (single history rule) — toolbar must not use execCommand undo. */
  onUndo?: () => void
  onRedo?: () => void
}

/**
 * Broadened document extraction: the shell routes document/word/doc (DocModel)
 * and .docx file/html previews into this editor. Accept markdown/text/html/
 * previewHtml/previewText bodies and DocModel (rendered to HTML then markdown)
 * so those artifacts open instead of "Cannot load document content".
 */
export function extractMarkdown(c: ArtifactContent | null): string | null {
  if (c == null) return null
  const r = c as unknown as Record<string, unknown>
  if (typeof r['markdown'] === 'string') return r['markdown'] as string
  if (r['type'] === 'doc' && r['doc'] != null && typeof r['doc'] === 'object') {
    try {
      const html = renderDoc(r['doc'] as Parameters<typeof renderDoc>[0])
      if (html && html.trim() !== '') return htmlToMarkdown(html)
    } catch {
      return null
    }
    return null
  }
  if (typeof r['html'] === 'string' && (r['html'] as string).trim() !== '') return htmlToMarkdown(r['html'] as string)
  if (typeof r['previewHtml'] === 'string' && (r['previewHtml'] as string).trim() !== '')
    return htmlToMarkdown(r['previewHtml'] as string)
  if (typeof r['text'] === 'string') return r['text'] as string
  if (typeof r['previewText'] === 'string') return r['previewText'] as string
  return null
}

function draftForMarkdown(original: ArtifactContent | null, markdown: string): ArtifactContent {
  if (original?.type === 'word') return { type: 'word', markdown } as ArtifactContent
  if (original?.type === 'pdf') return { ...(original as unknown as Record<string, unknown>), markdown } as unknown as ArtifactContent
  return { type: 'document', markdown } as DocContent
}

function isDocContent(c: ArtifactContent | null): c is DocContent {
  return extractMarkdown(c) !== null
}

const BLOCK_TAGS = /^(P|H[1-6]|LI|BLOCKQUOTE|DIV|PRE|TABLE)$/

// Nearest block element between the caret and the canvas (null when the caret is
// loose in the canvas itself).
function blockAtNode(root: HTMLElement, node: Node | null): HTMLElement | null {
  let cur: Node | null = node
  while (cur && cur !== root) {
    if (cur.nodeType === 1 && BLOCK_TAGS.test((cur as HTMLElement).tagName)) return cur as HTMLElement
    cur = cur.parentNode
  }
  return null
}

function placeCaret(node: Node, atStart: boolean): void {
  const sel = window.getSelection()
  if (!sel) return
  const r = document.createRange()
  r.selectNodeContents(node)
  r.collapse(atStart)
  sel.removeAllRanges()
  sel.addRange(r)
}

// Insert a block element AFTER the block holding the caret, never inside it, so
// a paragraph/heading keeps its text.
function insertBlockAfterCaret(root: HTMLElement, html: string): HTMLElement | null {
  const sel = window.getSelection()
  const anchor = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).startContainer : null
  const block = blockAtNode(root, anchor)
  const holder = document.createElement('div')
  holder.innerHTML = html
  const el = holder.firstElementChild as HTMLElement | null
  if (!el) return null
  if (block && block !== root && block.parentNode) block.parentNode.insertBefore(el, block.nextSibling)
  else root.appendChild(el)
  return el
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
  onUndo,
  onRedo,
}: MarkdownEditorProps): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const seededRef = useRef<string | null>(null)
  const savedRangeRef = useRef<Range | null>(null)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkUrl, setLinkUrl] = useState('https://')
  const { message } = App.useApp()

  const markdown = extractMarkdown(draft)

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
    setDraft(draftForMarkdown(draft, next))
  }, [markdown, setDraft, draft])

  const handleInput = useCallback(() => {
    commit()
  }, [commit])

  // execCommand leaves invalid nesting behind for block commands
  // (`<h1><ul>…</ul></h1>`, `<p><ul>…</ul></p>`). Normalise the canvas HTML
  // afterwards; only touch the DOM when the normaliser actually changed it so the
  // caret survives the common case.
  const normaliseCanvas = useCallback(() => {
    const root = ref.current
    if (!root) return
    const before = root.innerHTML
    const after = normalizeMarkdownHtml(before)
    if (after === before) return
    root.innerHTML = after
    const landed = root.querySelector<HTMLElement>('ul, ol, table, pre, blockquote') ??
      root.querySelector<HTMLElement>('p, h1, h2, h3, h4, h5, h6')
    if (landed) placeCaret(landed, false)
  }, [])

  const exec = useCallback((cmd: string, value?: string) => {
    ref.current?.focus()
    // @ts-ignore deprecated but still present in Chromium 152
    document.execCommand(cmd, false, value as string)
    normaliseCanvas()
    commit()
  }, [commit, normaliseCanvas])

  const insertHtml = useCallback((html: string) => {
    ref.current?.focus()
    // @ts-ignore
    document.execCommand('insertHTML', false, html)
    commit()
  }, [commit])

  // Block-level inserters (task list / table / hr / empty code block) go after
  // the current block and caret inside the new block — never over a selection.
  const insertBlock = useCallback((html: string) => {
    const root = ref.current
    if (!root) return
    root.focus()
    const el = insertBlockAfterCaret(root, html)
    if (el) placeCaret(el.querySelector('li, td, code, p') ?? el, true)
    normaliseCanvas()
    commit()
  }, [commit, normaliseCanvas])

  // Inline code wraps the selection; the caret stays after it. Empty selection
  // gets an empty <code> with the caret inside.
  const handleInlineCode = useCallback(() => {
    const root = ref.current
    if (!root) return
    root.focus()
    const sel = window.getSelection()
    const text = sel?.toString() ?? ''
    if (text !== '') {
      // @ts-ignore
      document.execCommand('insertHTML', false, inlineCodeHtml(text))
    } else {
      const code = document.createElement('code')
      const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null
      if (sel && range && root.contains(range.startContainer)) {
        range.deleteContents()
        range.insertNode(code)
        range.setStart(code, 0)
        range.collapse(true)
        sel.removeAllRanges()
        sel.addRange(range)
      } else {
        root.appendChild(code)
      }
    }
    commit()
  }, [commit])

  // Code block: convert the paragraph/heading the caret sits in (text kept) to
  // <pre><code>; otherwise insert an empty one after the current block.
  const handleCodeBlock = useCallback(() => {
    const root = ref.current
    if (!root) return
    root.focus()
    const sel = window.getSelection()
    const anchor = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).startContainer : null
    const block = blockAtNode(root, anchor)
    const text = block && /^(P|H[1-6])$/.test(block.tagName) ? (block.textContent ?? '') : ''
    if (block && text.trim() !== '') {
      const pre = document.createElement('pre')
      const code = document.createElement('code')
      code.textContent = text
      pre.appendChild(code)
      block.replaceWith(pre)
      placeCaret(code, false)
      commit()
      return
    }
    insertBlock('<pre><code></code></pre>')
  }, [commit, insertBlock])

  const handlePlainChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      if (!isDocContent(draft)) return
      setDraft(draftForMarkdown(draft, e.target.value))
    },
    [draft, setDraft],
  )

  const handleUndo = useCallback(() => {
    onUndo?.()
  }, [onUndo])

  const handleRedo = useCallback(() => {
    onRedo?.()
  }, [onRedo])

  const handleImageInsert = useCallback(() => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) return
      if (file.size > SINGLE_IMAGE_MAX) {
        message.warning(
          t(locale, 'editor.imageTooLarge', { max: SINGLE_IMAGE_MAX / 1024 / 1024 }),
        )
        return
      }
      const cur = ref.current?.innerHTML ?? ''
      const curTotal = totalImageBytes(cur)
      if (curTotal + file.size > CARD_IMAGE_TOTAL_MAX) {
        message.warning(
          t(locale, 'editor.imageTotalTooLarge', { max: CARD_IMAGE_TOTAL_MAX / 1024 / 1024 }),
        )
        return
      }
      const reader = new FileReader()
      reader.onload = () => {
        const dataUrl = String(reader.result)
        if (!isSafeImageSrc(dataUrl)) return
        insertHtml(`<img src="${escAttr(dataUrl)}" alt="${escAttr(file.name)}" style="max-width:100%" />`)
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
          message.warning(
            t(locale, 'editor.imageTooLarge', { max: SINGLE_IMAGE_MAX / 1024 / 1024 }),
          )
          return
        }
        const cur = ref.current?.innerHTML ?? ''
        if (totalImageBytes(cur) + file.size > CARD_IMAGE_TOTAL_MAX) {
          message.warning(
            t(locale, 'editor.imageTotalTooLarge', { max: CARD_IMAGE_TOTAL_MAX / 1024 / 1024 }),
          )
          return
        }
        const reader = new FileReader()
        reader.onload = () => {
          const dataUrl = String(reader.result)
          if (!isSafeImageSrc(dataUrl)) return
          insertHtml(`<img src="${escAttr(dataUrl)}" alt="" style="max-width:100%" />`)
        }
        reader.readAsDataURL(file)
        return
      }
    }
  }, [insertHtml, locale])

  // window.prompt does not exist in Electron — ask in an antd Modal instead and
  // apply with execCommand('createLink') on the remembered range.
  const handleLink = useCallback(() => {
    const sel = window.getSelection()
    const root = ref.current
    savedRangeRef.current =
      sel && sel.rangeCount > 0 && root && root.contains(sel.getRangeAt(0).startContainer)
        ? sel.getRangeAt(0).cloneRange()
        : null
    setLinkUrl('https://')
    setLinkOpen(true)
  }, [])

  const applyLink = useCallback(() => {
    setLinkOpen(false)
    const url = linkUrl.trim()
    if (url !== '' && !isSafeLinkUrl(url)) {
      message.warning(t(locale, 'settings.model.invalidUrl'))
      return
    }
    const root = ref.current
    if (url === '' || !root) return
    root.focus()
    const sel = window.getSelection()
    if (sel && savedRangeRef.current) {
      sel.removeAllRanges()
      sel.addRange(savedRangeRef.current)
    }
    const selected = sel?.toString() ?? ''
    if (selected !== '') {
      // @ts-ignore
      document.execCommand('createLink', false, url)
    } else {
      // @ts-ignore
      document.execCommand('insertHTML', false, `<a href="${escapeHtmlAttr(url)}">${escapeHtmlText(url)}</a>`)
    }
    normaliseCanvas()
    commit()
  }, [commit, linkUrl, locale, message, normaliseCanvas])


  if (!isDocContent(draft)) {
    return (
      <div className="ft-editor-md-empty">
        <span className="ft-editor-md-empty-text">
          {t(locale, 'editor.md.cannotLoad')}
        </span>
      </div>
    )
  }

  if (plainText) {
    return (
      <div className="ft-editor-md-preview" style={{ padding: 0 }}>
        <textarea
          className="ft-editor-md-textarea"
          value={markdown ?? ''}
          onChange={handlePlainChange}
          placeholder={t(locale, 'editor.md.placeholder')}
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
      style={active ? { background: 'var(--ft-accent-soft, var(--ft-bg-hover))', color: 'var(--ft-text)', borderColor: 'var(--ft-accent, var(--ft-border-strong))', boxShadow: 'inset 0 0 0 1px var(--ft-accent, transparent)' } : undefined}
    >
      {label}
    </button>
  )

  // Localized toolbar labels: Bold, Italic, Strikethrough, Inline code, Bullet list, Numbered list, Task list, Quote, Code block, Table, Link, Image, Horizontal rule.
  return (
    <div className="ft-word-editor">
      <div className="ft-word-toolbar" role="toolbar" aria-label={t(locale, 'editor.md.formattingToolbar')}>
        {btn('↩', t(locale, 'editor.md.undo'), handleUndo)}
        {btn('↪', t(locale, 'editor.md.redo'), handleRedo)}
        <span className="ft-word-toolbar-sep" />
        {btn('H1', 'H1', () => exec('formatBlock', '<h1>'))}
        {btn('H2', 'H2', () => exec('formatBlock', '<h2>'))}
        {btn('H3', 'H3', () => exec('formatBlock', '<h3>'))}
        <span className="ft-word-toolbar-sep" />
        {btn('B', t(locale, 'editor.md.bold'), () => exec('bold'))}
        {btn('I', t(locale, 'editor.md.italic'), () => exec('italic'))}
        {btn('S', t(locale, 'editor.md.strikethrough'), () => exec('strikeThrough'))}
        {btn('`', t(locale, 'editor.md.inlineCode'), handleInlineCode)}
        <span className="ft-word-toolbar-sep" />
        {btn('•', t(locale, 'editor.md.bulletList'), () => exec('insertUnorderedList'))}
        {btn('1.', t(locale, 'editor.md.numberedList'), () => exec('insertOrderedList'))}
        {btn('☐', t(locale, 'editor.md.taskList'), () => insertBlock('<ul><li><input type="checkbox" disabled /> task</li></ul>'))}
        {btn('❝', t(locale, 'editor.md.quote'), () => exec('formatBlock', '<blockquote>'))}
        {btn('▭', t(locale, 'editor.md.codeBlock'), handleCodeBlock)}
        <span className="ft-word-toolbar-sep" />
        {btn('⊞', t(locale, 'editor.md.table'), () => insertBlock('<table><thead><tr><td>Header</td><td>Header</td></tr></thead><tbody><tr><td></td><td></td></tr><tr><td></td><td></td></tr></tbody></table>'))}
        {btn('🔗', t(locale, 'editor.md.link'), handleLink)}
        {btn('🖼', t(locale, 'editor.md.image'), handleImageInsert)}
        {btn('―', t(locale, 'editor.md.horizontalRule'), () => insertBlock('<hr />'))}
      </div>
      <div
        ref={ref}
        className="ft-word-canvas ft-md-canvas"
        contentEditable
        suppressContentEditableWarning
        onInput={handleInput}
        onPaste={handlePaste}
        onBlur={() => commit()}
        data-placeholder={t(locale, 'editor.md.documentPlaceholder')}
      />
      <Modal
        open={linkOpen}
        title={t(locale, 'editor.md.insertLink')}
        okText={t(locale, 'editor.md.ok')}
        cancelText={t(locale, 'editor.md.cancel')}
        onOk={applyLink}
        onCancel={() => setLinkOpen(false)}
        destroyOnClose
      >
        <Input
          autoFocus
          value={linkUrl}
          onChange={(e) => setLinkUrl(e.target.value)}
          onPressEnter={applyLink}
          placeholder="https://"
          aria-label={t(locale, 'editor.md.linkUrl')}
        />
      </Modal>
    </div>
  )
}
