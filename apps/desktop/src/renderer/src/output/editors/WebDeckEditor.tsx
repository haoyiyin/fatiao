/**
 * WebDeckEditor — unified web/PPT editor
 * Left: filmstrip thumbnails (per section[data-page|.page|.slide]) scaled via CSS zoom
 * Right: large editable canvas for current page (contenteditable in sandboxed iframe)
 * Pagination = explicit marker only; no marker → 1 page.
 * Thumbnail and stage use same sanitize (stripUnsafeOfficeHtml / sandbox="").
 * No remount on edit: iframe srcDoc frozen while editing; dirtyRef tracks unsaved.
 * Key = stable page id (not index).
 */
import { useCallback, useEffect, useRef, useState, useLayoutEffect } from 'react'
import type { ArtifactContent, HtmlContent } from './useArtifactDraft'
import type { DraftKind } from './draftStore'
import {
  splitHtmlPages,
  rebuildHtml,
  insertHtmlPage,
  deleteHtmlPage,
  moveHtmlPage,
  extractPageTitle,
  type HtmlPage,
} from './htmlPages'
import {
  prepareOfficeHtmlSrcDoc,
  serializeIframeDocument,
  stripEditorChrome,
  stripScripts,
  stripUnsafeOfficeHtml,
  extractHeadInnerHtml,
  buildSlideThumbSrcDoc,
} from './deckHtml'

const DESIGN_W = 1280
const DESIGN_H = 720
const THUMB_W = 112
const THUMB_H = Math.round((THUMB_W * DESIGN_H) / DESIGN_W)
const THUMB_SCALE = THUMB_W / DESIGN_W

interface WebDeckEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent, kind?: DraftKind) => void
  locale: string
}

function isHtmlContent(c: ArtifactContent | null): c is HtmlContent {
  return c != null && c.type === 'html' && typeof (c as HtmlContent).html === 'string'
}

function thumbSrcDocFromPage(pageHtml: string, headHtml: string): string {
  // Scale inside the iframe via transform — CSS zoom does not shrink layout in Electron iframes,
  // so a 1280 iframe inside a 112px box overflows the filmstrip.
  const thumbChrome = `<style id="ft-webdeck-thumb-style">
html,body{margin:0!important;padding:0!important;overflow:hidden!important;width:${THUMB_W}px!important;height:${THUMB_H}px!important;background:transparent!important}
body>*{transform:scale(${THUMB_SCALE});transform-origin:top left;}
section{box-sizing:border-box!important;width:${DESIGN_W}px!important;height:${DESIGN_H}px!important;min-height:${DESIGN_H}px!important;margin:0!important;overflow:hidden!important}
</style>`
  // sanitize page html alone
  const tmp = new DOMParser().parseFromString(pageHtml, 'text/html')
  // pageHtml may be fragment; wrap via body.innerHTML
  // Safer: parse pageHtml as doc then use its body inner
  const d = new DOMParser().parseFromString(`<html><head></head><body>${pageHtml}</body></html>`, 'text/html')
  // strip scripts/unsafe from body content
  stripUnsafeOfficeHtml(d.body)
  stripScripts(d)
  // d.body.innerHTML now cleaned
  return `<!DOCTYPE html>\n<html><head>${headHtml}${thumbChrome}</head><body>${d.body.innerHTML}</body></html>`
}

function buildStageSrcDocForPage(pageOuterHtml: string, headHtml: string): string {
  const d = new DOMParser().parseFromString(`<!DOCTYPE html><html><head>${headHtml}</head><body>${pageOuterHtml}</body></html>`, 'text/html')
  stripUnsafeOfficeHtml(d)
  stripScripts(d)
  // inject stage editor style (hide non-active not needed since single page)
  if (!d.getElementById('ft-webdeck-stage-style')) {
    const st = d.createElement('style')
    st.id = 'ft-webdeck-stage-style'
    st.textContent = 'body{margin:0;background:#fff} section{box-sizing:border-box}'
    d.head.appendChild(st)
  }
  return serializeIframeDocument(d)
}

function persistEditedPageFromDoc(doc: Document): string {
  // persisted outerHTML of the edited section (first element in body)
  // clone + strip chrome
  const clone = new DOMParser().parseFromString(serializeIframeDocument(doc), 'text/html')
  stripEditorChrome(clone)
  stripUnsafeOfficeHtml(clone)
  stripScripts(clone)
  const body = clone.body
  const sec = body.firstElementChild as HTMLElement | null
  if (sec && sec.tagName.toLowerCase() === 'section') {
    return sec.outerHTML
  }
  // fallback: body inner
  return body.innerHTML
}

export default function WebDeckEditor({ draft, setDraft, locale }: WebDeckEditorProps): JSX.Element {
  const liveHtml = isHtmlContent(draft) ? draft.html : ''
  const pages: HtmlPage[] = splitHtmlPages(liveHtml)
  const n = pages.length
  const safeSelectedRef = useRef(0)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const safeIdx = Math.min(selectedIndex, Math.max(0, n - 1))

  const [stageScale, setStageScale] = useState(1)
  const [stageKey, setStageKey] = useState(0)

  const stageRef = useRef<HTMLIFrameElement | null>(null)
  const stageHostRef = useRef<HTMLDivElement | null>(null)
  const editingRef = useRef(false)
  const dirtyRef = useRef(false)
  const frozenSrcDocRef = useRef<string | null>(null)
  const renderedSrcDocRef = useRef<string>('')
  const selectedIndexRef = useRef(selectedIndex)
  const setDraftRef = useRef(setDraft)
  const liveHtmlRef = useRef(liveHtml)
  const pagesRef = useRef(pages)
  const commitRef = useRef<(kind: DraftKind) => void>(() => {})
  const dragFromRef = useRef<number | null>(null)

  useEffect(() => { selectedIndexRef.current = selectedIndex }, [selectedIndex])
  useEffect(() => { setDraftRef.current = setDraft }, [setDraft])
  useEffect(() => { liveHtmlRef.current = liveHtml; pagesRef.current = pages }, [liveHtml, pages])

  useEffect(() => {
    if (n > 0 && selectedIndex >= n) setSelectedIndex(Math.max(0, n - 1))
  }, [n, selectedIndex])

  // scale: fit both dimensions (letterbox ok)
  useEffect(() => {
    const host = stageHostRef.current
    if (!host) return
    const measure = () => {
      const w = host.clientWidth
      const h = host.clientHeight
      if (w > 0 && h > 0) setStageScale(Math.min(w / DESIGN_W, h / DESIGN_H, 1))
      else if (w > 0) setStageScale(Math.min(w / DESIGN_W, 1))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(host)
    return () => ro.disconnect()
  }, [])

  // flush pending edit on blur/hidden/unmount (no remount on edit pattern)
  const flushPendingEdit = useCallback(() => {
    if (!editingRef.current || !dirtyRef.current) return
    commitRef.current('text')
  }, [])

  useLayoutEffect(() => {
    const onWindowBlur = () => flushPendingEdit()
    const onVisibility = () => { if (document.visibilityState === 'hidden') flushPendingEdit() }
    window.addEventListener('blur', onWindowBlur)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      flushPendingEdit()
      window.removeEventListener('blur', onWindowBlur)
      document.removeEventListener('visibilitychange', onVisibility)
      editingRef.current = false
      dirtyRef.current = false
      frozenSrcDocRef.current = null
    }
  }, [flushPendingEdit])

  // stage srcDoc: from current page
  const headHtml = isHtmlContent(draft) ? extractHeadInnerHtml(draft.html) : ''
  const curPageHtml = pages[safeIdx]?.outerHtml ?? ''
  const liveStageSrcDoc = buildStageSrcDocForPage(curPageHtml, headHtml)
  if (editingRef.current && frozenSrcDocRef.current === null) {
    frozenSrcDocRef.current = renderedSrcDocRef.current || liveStageSrcDoc
  }
  const stageSrcDoc = frozenSrcDocRef.current !== null ? frozenSrcDocRef.current : liveStageSrcDoc
  if (frozenSrcDocRef.current !== null) renderedSrcDocRef.current = frozenSrcDocRef.current
  else renderedSrcDocRef.current = stageSrcDoc

  const handleStageLoad = useCallback(() => {
    const iframe = stageRef.current
    if (!iframe) return
    const doc = iframe.contentDocument
    if (!doc) return
    stripScripts(doc)
    stripUnsafeOfficeHtml(doc)
    // make body contenteditable
    const body = doc.body
    if (!body) return
    const sec = body.firstElementChild as HTMLElement | null
    const editable = sec ?? body
    // install editing hooks: focus editable on click, commit on input
    const startEditing = (el: HTMLElement) => {
      editingRef.current = true
      dirtyRef.current = false
      el.contentEditable = 'true'
      el.focus()
      const commit = (kind: DraftKind) => {
        if (!doc) return
        const outer = persistEditedPageFromDoc(doc)
        const curPages = pagesRef.current
        const idx = selectedIndexRef.current
        // replace only current page, keep others byte-identical via rebuildHtml
        const nextPages = curPages.map((p, i) => (i === idx ? { ...p, outerHtml: outer, title: extractPageTitle(outer) } : p))
        const newHtml = rebuildHtml(liveHtmlRef.current, nextPages)
        dirtyRef.current = false
        // keep freeze until commit acknowledged via draft change
        setDraftRef.current({ type: 'html', html: newHtml }, kind)
      }
      commitRef.current = commit
      const onInput = () => { dirtyRef.current = true; commit('text') }
      const onBlur = () => {
        el.removeEventListener('blur', onBlur)
        el.removeEventListener('input', onInput)
        el.removeEventListener('keydown', onKeyDown)
        el.contentEditable = 'false'
        el.removeAttribute('contenteditable')
        editingRef.current = false
        commitRef.current = () => {}
        commit('text')
      }
      const onKeyDown = (ke: KeyboardEvent) => {
        if (ke.key === 'Escape') {
          el.removeEventListener('blur', onBlur)
          el.removeEventListener('input', onInput)
          el.removeEventListener('keydown', onKeyDown)
          el.contentEditable = 'false'
          el.removeAttribute('contenteditable')
          editingRef.current = false
          dirtyRef.current = false
          commitRef.current = () => {}
          // discard: re-seed
          frozenSrcDocRef.current = null
          setStageKey((k) => k + 1)
        }
      }
      el.addEventListener('blur', onBlur)
      el.addEventListener('input', onInput)
      el.addEventListener('keydown', onKeyDown)
    }
    const handleClick = (e: MouseEvent) => {
      if (editingRef.current) return
      let node: Node | null = e.target as Node | null
      if (node && node.nodeType === Node.TEXT_NODE) node = (node as Text).parentElement
      let el: HTMLElement | null = null
      while (node && node.nodeType === Node.ELEMENT_NODE) {
        const h = node as HTMLElement
        if (h === body || h === sec) { el = h; break }
        if (h.hasAttribute('data-page') || h.classList.contains('page') || h.classList.contains('slide')) { el = h; break }
        if (h.matches('p,h1,h2,h3,h4,h5,h6,li,div,span,td,th,a')) { el = h; break }
        if (h.tagName === 'HTML') break
        node = h.parentElement
      }
      if (!el) el = sec ?? body
      startEditing(el)
    }
    const prev = (doc as unknown as { __wdClick?: (e: MouseEvent) => void }).__wdClick
    if (prev) doc.removeEventListener('click', prev)
    ;(doc as unknown as { __wdClick: (e: MouseEvent) => void }).__wdClick = handleClick
    doc.addEventListener('click', handleClick)
  }, [])

  if (!isHtmlContent(draft) || n === 0) {
    return (
      <div className="ft-webdeck-empty">
        <span className="ft-webdeck-empty-text">{locale === 'zh' ? '无内容' : 'No content'}</span>
      </div>
    )
  }

  const selectPage = (i: number) => {
    flushPendingEdit()
    frozenSrcDocRef.current = null
    setSelectedIndex(i)
  }

  const handleInsert = () => {
    flushPendingEdit()
    frozenSrcDocRef.current = null
    const newHtml = insertHtmlPage(liveHtml, safeIdx + 1)
    setDraftRef.current({ type: 'html', html: newHtml }, 'structural')
    setSelectedIndex(safeIdx + 1)
  }

  const handleDelete = () => {
    if (n <= 1) return
    flushPendingEdit()
    frozenSrcDocRef.current = null
    const newHtml = deleteHtmlPage(liveHtml, safeIdx)
    setDraftRef.current({ type: 'html', html: newHtml }, 'structural')
    setSelectedIndex(Math.min(safeIdx, n - 2))
  }

  const handleMove = (from: number, to: number) => {
    const newHtml = moveHtmlPage(liveHtml, from, to)
    if (newHtml === liveHtml) return
    flushPendingEdit()
    frozenSrcDocRef.current = null
    setDraftRef.current({ type: 'html', html: newHtml }, 'structural')
    setSelectedIndex(to)
  }

  const onKeyDownFilm = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); if (safeIdx < n - 1) selectPage(safeIdx + 1) }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); if (safeIdx > 0) selectPage(safeIdx - 1) }
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (n > 1 && (e.metaKey || e.ctrlKey)) { e.preventDefault(); handleDelete() }
    }
  }

  return (
    <div className="ft-webdeck-editor" style={{ display: 'flex', height: '100%' }}>
      <div className="ft-webdeck-filmstrip" role="listbox" aria-label="Pages" tabIndex={0} onKeyDown={onKeyDownFilm} style={{ width: 140, overflowY: 'auto', borderRight: '1px solid #eee', padding: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
        {pages.map((p, i) => (
          <div
            key={p.id}
            role="option"
            aria-selected={i === safeIdx}
            draggable
            onDragStart={() => { dragFromRef.current = i }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => { const from = dragFromRef.current; dragFromRef.current = null; if (from != null && from !== i) handleMove(from, i) }}
            onDragEnd={() => { dragFromRef.current = null }}
            onClick={() => selectPage(i)}
            style={{ border: i === safeIdx ? '2px solid #1677ff' : '1px solid #ddd', borderRadius: 6, padding: 4, cursor: 'pointer', background: i === safeIdx ? '#e6f4ff' : '#fff' }}
            title={p.title || `Page ${i + 1}`}
          >
            <div style={{ fontSize: 11, color: '#666', marginBottom: 4, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {i + 1}. {p.title || (locale === 'zh' ? `第 ${i + 1} 页` : `Page ${i + 1}`)}
            </div>
            <div style={{ width: THUMB_W, height: THUMB_H, overflow: 'hidden', borderRadius: 4, background: '#fff' }}>
              <iframe
                sandbox=""
                srcDoc={thumbSrcDocFromPage(p.outerHtml, headHtml)}
                title={`Page ${i + 1}`}
                width={THUMB_W}
                height={THUMB_H}
                style={{ width: THUMB_W, height: THUMB_H, border: 0, pointerEvents: 'none', display: 'block' }}
              />
            </div>
          </div>
        ))}
      </div>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        {(() => {
          const execOnStage = (cmd: string, value?: string) => {
            const doc = stageRef.current?.contentDocument
            if (!doc) return
            doc.defaultView?.focus()
            // focus body/section so selection exists
            const body = doc.body as HTMLElement | null
            body?.focus?.()
            try { (doc as unknown as { execCommand: (c: string, _u: boolean, v?: string) => boolean }).execCommand(cmd, false, value) } catch {}
          }
          const insertHtmlOnStage = (html: string) => {
            const doc = stageRef.current?.contentDocument
            if (!doc) return
            doc.defaultView?.focus()
            const body = doc.body as HTMLElement | null
            body?.focus?.()
            try { (doc as unknown as { execCommand: (c: string, _u: boolean, v?: string) => boolean }).execCommand('insertHTML', false, html) } catch {}
          }
          const isZh = locale === 'zh'
          const tBtn = (label: string, title: string, onClick: () => void): JSX.Element => (
            <button type="button" className="ft-word-toolbar-btn" title={title} aria-label={title} onMouseDown={(e) => e.preventDefault()} onClick={onClick}>{label}</button>
          )
          const handleLinkStage = () => {
            const doc = stageRef.current?.contentDocument
            const sel = doc?.getSelection?.()?.toString() ?? ''
            const url = window.prompt(isZh ? '输入链接地址' : 'Enter URL', 'https://')
            if (!url) return
            const esc = url.replace(/"/g, '&quot;')
            if (sel) insertHtmlOnStage(`<a href="${esc}">${sel.replace(/</g, '&lt;')}</a>`)
            else insertHtmlOnStage(`<a href="${esc}">${esc.replace(/</g, '&lt;')}</a>`)
          }
          const handleImageStage = () => {
            const input = document.createElement('input')
            input.type = 'file'
            input.accept = 'image/*'
            input.onchange = () => {
              const file = input.files?.[0]
              if (!file) return
              const reader = new FileReader()
              reader.onload = () => {
                const dataUrl = String(reader.result)
                insertHtmlOnStage(`<img src="${dataUrl}" alt="${file.name.replace(/"/g, '&quot;')}" style="max-width:100%" />`)
              }
              reader.readAsDataURL(file)
            }
            input.click()
          }
          return (
            <div className="ft-word-toolbar" role="toolbar" aria-label={isZh ? '格式工具栏' : 'Formatting toolbar'}>
              {tBtn('H1', 'H1', () => execOnStage('formatBlock', '<h1>'))}
              {tBtn('H2', 'H2', () => execOnStage('formatBlock', '<h2>'))}
              <span className="ft-word-toolbar-sep" />
              {tBtn('B', isZh ? '加粗' : 'Bold', () => execOnStage('bold'))}
              {tBtn('I', isZh ? '斜体' : 'Italic', () => execOnStage('italic'))}
              <span className="ft-word-toolbar-sep" />
              {tBtn('•', isZh ? '无序列表' : 'Bullet list', () => execOnStage('insertUnorderedList'))}
              {tBtn('1.', isZh ? '有序列表' : 'Numbered list', () => execOnStage('insertOrderedList'))}
              {tBtn('❝', isZh ? '引用' : 'Quote', () => execOnStage('formatBlock', '<blockquote>'))}
              <span className="ft-word-toolbar-sep" />
              {tBtn('🔗', isZh ? '链接' : 'Link', handleLinkStage)}
              {tBtn('🖼', isZh ? '图片' : 'Image', handleImageStage)}
              {tBtn('⊞', isZh ? '表格' : 'Table', () => insertHtmlOnStage('<table><thead><tr><td>Header</td><td>Header</td></tr></thead><tbody><tr><td></td><td></td></tr><tr><td></td><td></td></tr></tbody></table>'))}
              <span className="ft-word-toolbar-sep" />
              <span style={{ fontSize: 12, color: '#666', marginRight: 4 }}>{isZh ? `第 ${safeIdx + 1} / ${n} 页` : `Page ${safeIdx + 1} of ${n}`}</span>
              <button type="button" className="ft-word-toolbar-btn" title={isZh ? '插入页' : 'Insert page'} aria-label={isZh ? '插入页' : 'Insert page'} onMouseDown={(e) => e.preventDefault()} onClick={handleInsert}>＋</button>
              <button type="button" className="ft-word-toolbar-btn" title={isZh ? '删除页' : 'Delete page'} aria-label={isZh ? '删除页' : 'Delete page'} onMouseDown={(e) => e.preventDefault()} onClick={handleDelete} disabled={n <= 1} style={n <= 1 ? { opacity: 0.5 } : undefined}>🗑</button>
            </div>
          )
        })()}
        <div ref={stageHostRef} style={{ flex: 1, minHeight: 0, display: 'flex', justifyContent: 'center', alignItems: 'center', overflow: 'auto', background: '#f5f5f5', padding: 16 }}>
          <div style={{ position: 'relative', width: DESIGN_W * stageScale, height: DESIGN_H * stageScale, flexShrink: 0, background: '#fff', boxShadow: '0 2px 8px rgba(0,0,0,0.12)' }}>
            <iframe
              key={`${safeIdx}-${stageKey}`}
              ref={stageRef}
              sandbox="allow-same-origin"
              srcDoc={stageSrcDoc}
              title="Page stage"
              onLoad={handleStageLoad}
              style={{ width: DESIGN_W, height: DESIGN_H, transform: `scale(${stageScale})`, transformOrigin: 'top left', border: 0, position: 'absolute', top: 0, left: 0, background: '#fff' }}
            />
          </div>
        </div>
      </div>
    </div>
  )
}
