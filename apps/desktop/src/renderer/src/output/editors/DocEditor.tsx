import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { EditorContent, DocModel, DocRun } from '../artifactContent'
import { renderDoc } from '@fatiao/shared'
import { toggleRunFormat, runsToPlainText, plainTextToSingleRun, setRunAttribute, runRangeAtOffset } from './docSelection'

type ArtifactContent = EditorContent

interface DocEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
}

function isDocContent(c: ArtifactContent | null): c is { type: 'doc'; doc: DocModel } {
  return c != null && c.type === 'doc' && typeof (c as { doc?: unknown }).doc === 'object'
}

function buildSrcDoc(inner: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:16px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.6;color:#111}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:6px 8px}[data-bp-block]{cursor:text;outline:none}[data-bp-block][contenteditable="true"]{outline:2px solid #5b8def;outline-offset:2px}</style></head><body>${inner}</body></html>`
}

function getSelectionOffsets(
  blockEl: HTMLElement,
  sel: Selection,
): { start: number; end: number } | null {
  if (sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  // ensure selection is inside blockEl
  if (!blockEl.contains(range.commonAncestorContainer) && range.commonAncestorContainer !== blockEl) {
    // also handle when range is outside but anchor inside — use anchor/focus containment
    const an = sel.anchorNode
    const fn = sel.focusNode
    if (!an || !fn) return null
    const anchorInside = blockEl === an || blockEl.contains(an) || (an.nodeType === Node.TEXT_NODE && blockEl.contains((an as Text).parentElement as Node))
    const focusInside = blockEl === fn || blockEl.contains(fn) || (fn.nodeType === Node.TEXT_NODE && blockEl.contains((fn as Text).parentElement as Node))
    if (!anchorInside || !focusInside) return null
  }
  // build text-node offset map
  const textNodes: Text[] = []
  const walker = blockEl.ownerDocument.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT)
  let n: Node | null
  while ((n = walker.nextNode())) textNodes.push(n as Text)

  function nodeOffset(node: Node, offset: number): number {
    let pos = 0
    for (const tn of textNodes) {
      if (tn === node) return pos + offset
      // node could be element containing text nodes; check if range container is element
      if (node === tn.parentElement && tn === textNodes[0]) {
        // fallback — will be handled via range clone
      }
      pos += tn.nodeValue?.length ?? 0
    }
    // if container is element, count preceding text nodes
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element
      let p = 0
      for (const tn of textNodes) {
        if (el.contains(tn)) {
          // need index within element children — approximate via range clone
          break
        }
        p += tn.nodeValue?.length ?? 0
      }
      // fallback: use range clone to compute offset
      const tmp = blockEl.ownerDocument.createRange()
      tmp.selectNodeContents(blockEl)
      tmp.setEnd(node, offset)
      return tmp.toString().length
    }
    return pos + offset
  }

  // Use range clone for robust offset (handles element containers)
  const preStart = blockEl.ownerDocument.createRange()
  preStart.selectNodeContents(blockEl)
  preStart.setEnd(range.startContainer, range.startOffset)
  const start = preStart.toString().length
  const preEnd = blockEl.ownerDocument.createRange()
  preEnd.selectNodeContents(blockEl)
  preEnd.setEnd(range.endContainer, range.endOffset)
  const end = preEnd.toString().length
  void nodeOffset
  return { start: Math.min(start, end), end: Math.max(start, end) }
}

// Inverse of getSelectionOffsets: plain-text offset inside a block -> DOM position (clamped).
function textOffsetToDomPosition(blockEl: HTMLElement, offset: number): { node: Node; offset: number } {
  const walker = blockEl.ownerDocument.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT)
  let remaining = Math.max(0, offset)
  let last: Text | null = null
  let n: Node | null
  while ((n = walker.nextNode())) {
    const t = n as Text
    const len = t.nodeValue?.length ?? 0
    if (remaining <= len) return { node: t, offset: remaining }
    remaining -= len
    last = t
  }
  if (last) return { node: last, offset: last.nodeValue?.length ?? 0 }
  return { node: blockEl, offset: 0 }
}

function setDomSelection(docEl: Document, blockEl: HTMLElement, start: number, end: number): void {
  const a = textOffsetToDomPosition(blockEl, start)
  const b = textOffsetToDomPosition(blockEl, end)
  const range = docEl.createRange()
  range.setStart(a.node, a.offset)
  range.setEnd(b.node, b.offset)
  const sel = docEl.getSelection()
  if (!sel) return
  sel.removeAllRanges()
  sel.addRange(range)
}

type SelState = {
  blockIdx: number | null
  start: number
  end: number
  caretAt: number | null
  boldActive: boolean
  italicActive: boolean
  underlineActive: boolean
  color: string | null
  size: number | null
  fontFamily: string | null
}

const EMPTY_SEL: SelState = { blockIdx: null, start: 0, end: 0, caretAt: null, boldActive: false, italicActive: false, underlineActive: false, color: null, size: null, fontFamily: null }

export default function DocEditor({ draft, setDraft, locale }: DocEditorProps): JSX.Element {
  const isDoc = isDocContent(draft)
  const doc = isDoc ? draft.doc : null

  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const docRef = useRef<DocModel | null>(doc)
  const setDraftRef = useRef(setDraft)
  const editingRef = useRef(false)
  const isComposingRef = useRef(false)
  const editingBlockElRef = useRef<HTMLElement | null>(null)
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const attachedDocRef = useRef<Document | null>(null)
  const pendingRestoreRef = useRef<{ blockIndex: number; start: number; end: number; caretAt: number | null } | null>(null)

  const [selState, setSelState] = useState<SelState>(EMPTY_SEL)

  useEffect(() => { docRef.current = doc }, [doc])
  useEffect(() => { setDraftRef.current = setDraft }, [setDraft])

  const computeSel = useCallback(() => {
    const iframe = iframeRef.current
    const docEl = iframe?.contentDocument
    const sel = docEl?.getSelection?.() ?? null
    if (!iframe || !docEl || !sel || sel.rangeCount === 0) { setSelState(EMPTY_SEL); return }
    const an = sel.anchorNode
    if (!an) { setSelState(EMPTY_SEL); return }
    let node: Node | null = an
    if (node.nodeType === Node.TEXT_NODE) node = (node as Text).parentElement
    let blockEl: HTMLElement | null = null
    while (node && node.nodeType === Node.ELEMENT_NODE) {
      const h = node as HTMLElement
      if (h.hasAttribute('data-bp-block')) { blockEl = h; break }
      if (h.tagName === 'HTML' || h.tagName === 'BODY' || h.classList.contains('bp-doc')) break
      node = h.parentElement
    }
    if (!blockEl) { setSelState(EMPTY_SEL); return }
    const attr = blockEl.getAttribute('data-bp-block')
    const blockIdx = attr !== null ? Number(attr) : NaN
    if (!Number.isFinite(blockIdx)) { setSelState(EMPTY_SEL); return }
    // ensure focus also inside same block
    const fn = sel.focusNode
    if (fn) {
      let f: Node | null = fn
      if (f.nodeType === Node.TEXT_NODE) f = (f as Text).parentElement
      let focusBlock: HTMLElement | null = null
      while (f && f.nodeType === Node.ELEMENT_NODE) {
        const h = f as HTMLElement
        if (h.hasAttribute('data-bp-block')) { focusBlock = h; break }
        if (h.tagName === 'HTML' || h.tagName === 'BODY') break
        f = h.parentElement
      }
      if (focusBlock !== blockEl) { setSelState(EMPTY_SEL); return }
    }
    const cur = docRef.current
    if (!cur) { setSelState(EMPTY_SEL); return }
    const block = cur.blocks[blockIdx]
    // ponytail: table blocks have no per-cell addressing, so the formatting toolbar stays
    // disabled while a table block is focused (it resets rather than acting on a cell).
    // Upgrade with per-cell data-bp-block + run model when table cell formatting is needed.
    if (!block || block.kind === 'table') { setSelState(EMPTY_SEL); return }
    const offs = getSelectionOffsets(blockEl, sel)
    if (!offs) { setSelState(EMPTY_SEL); return }
    const runs = (block as { runs: DocRun[] }).runs
    const total = runsToPlainText(runs).length
    const rawStart = Math.max(0, Math.min(offs.start, total))
    const rawEnd = Math.max(0, Math.min(offs.end, total))
    let s = rawStart
    let e = rawEnd
    let caretAt: number | null = null
    if (rawStart === rawEnd) {
      // ponytail: a collapsed caret (the normal case after clicking a paragraph) targets the
      // whole run it sits in, NOT Office's pending-format-on-next-typed-character. Upgrade by
      // storing a pending char format and applying it on the next insertion.
      const range = runRangeAtOffset(runs, rawStart)
      s = range.start
      e = range.end
      caretAt = rawStart
    }
    if (s === e) { setSelState(EMPTY_SEL); return }
    // check uniform formatting for toolbar state
    let pos = 0
    let allBold = true
    let allItalic = true
    let allUnderline = true
    let curColor: string | null | undefined = undefined
    let curSize: number | null | undefined = undefined
    let curFamily: string | null | undefined = undefined
    let first = true
    for (const r of runs) {
      const rs = pos
      const re = pos + r.text.length
      const os = Math.max(rs, s)
      const oe = Math.min(re, e)
      if (os < oe) {
        if (!r.bold) allBold = false
        if (!r.italic) allItalic = false
        if (!r.underline) allUnderline = false
        const c = (r.color ?? null) as string | null
        const sz = (r.size ?? null) as number | null
        const ff = (r.fontFamily ?? null) as string | null
        if (first) { curColor = c; curSize = sz; curFamily = ff; first = false }
        else { if (curColor !== c) curColor = null; if (curSize !== sz) curSize = null; if (curFamily !== ff) curFamily = null }
      }
      pos = re
    }
    setSelState({ blockIdx, start: s, end: e, caretAt, boldActive: allBold, italicActive: allItalic, underlineActive: allUnderline, color: curColor ?? null, size: curSize ?? null, fontFamily: curFamily ?? null })
  }, [])

  const applyToggle = useCallback((key: 'bold' | 'italic' | 'underline') => {
    const { blockIdx, start, end } = selState
    if (blockIdx === null || start === end) return
    const cur = docRef.current
    if (!cur) return
    const block = cur.blocks[blockIdx]
    if (!block || block.kind === 'table') return
    const runs = (block as { runs: DocRun[] }).runs
    const nextRuns = toggleRunFormat(runs, start, end, key)
    const nextBlocks = cur.blocks.map((b, i) => (i !== blockIdx ? b : { ...b, runs: nextRuns }))
    const next: DocModel = { ...cur, blocks: nextBlocks }
    // the srcDoc reloads from the model, dropping the live caret — remember where to come back to
    pendingRestoreRef.current = { blockIndex: blockIdx, start, end, caretAt: selState.caretAt }
    setDraftRef.current({ type: 'doc', doc: next })
    // re-evaluate selection after model update
    requestAnimationFrame(() => computeSel())
  }, [selState, computeSel])

  const applyAttr = useCallback((key: 'color' | 'size' | 'fontFamily', value: string | number | undefined) => {
    const { blockIdx, start, end } = selState
    if (blockIdx === null || start === end) return
    const cur = docRef.current
    if (!cur) return
    const block = cur.blocks[blockIdx]
    if (!block || block.kind === 'table') return
    const runs = (block as { runs: DocRun[] }).runs
    const nextRuns = setRunAttribute(runs, start, end, key, value)
    const nextBlocks = cur.blocks.map((b, i) => (i !== blockIdx ? b : { ...b, runs: nextRuns }))
    const next: DocModel = { ...cur, blocks: nextBlocks }
    pendingRestoreRef.current = { blockIndex: blockIdx, start, end, caretAt: selState.caretAt }
    setDraftRef.current({ type: 'doc', doc: next })
    requestAnimationFrame(() => computeSel())
  }, [selState, computeSel])

  const enterEditing = useCallback((el: HTMLElement, blockIdx: number) => {
    editingRef.current = true
    editingBlockElRef.current = el
    isComposingRef.current = false
    el.contentEditable = 'true'
    el.focus()

    const onCompositionStart = () => { isComposingRef.current = true }
    const onCompositionEnd = () => { isComposingRef.current = false }

    const cleanup = () => {
      el.removeEventListener('blur', onBlur)
      el.removeEventListener('compositionstart', onCompositionStart)
      el.removeEventListener('compositionend', onCompositionEnd)
      el.removeEventListener('keydown', onKeyDown)
      el.contentEditable = 'false'
      el.removeAttribute('contenteditable')
      if (editingBlockElRef.current === el) { editingBlockElRef.current = null; editingRef.current = false }
    }

    const onBlur = () => {
      if (isComposingRef.current) return
      // Deferred so activeElement has settled: focusing a toolbar <select> moves focus out of
      // the iframe and must not end the editing session.
      setTimeout(() => {
        const stillMine = editingBlockElRef.current === el
        const owner = iframeRef.current?.ownerDocument ?? null
        const ae = owner?.activeElement ?? null
        if (stillMine && ae && ae !== iframeRef.current && toolbarRef.current?.contains(ae)) return
        cleanup()
        const cur2 = docRef.current
        if (!cur2) return
        const target = cur2.blocks[blockIdx]
        if (!target || target.kind === 'table') return

        const origRuns = (target as { runs: DocRun[] }).runs
        const newText = (el.innerText ?? el.textContent ?? '').replace(/\u00A0/g, ' ')
        const origText = runsToPlainText(Array.isArray(origRuns) ? origRuns : [])
        if (newText === origText) return

        // ponytail: text edit inside a paragraph keeps only that paragraph's first-run formatting (single-run collapse); upgrade to run-aware diff when per-character formatting preservation is needed.
        const nextRuns = plainTextToSingleRun(Array.isArray(origRuns) ? origRuns : [], newText)

        const nextBlocks = cur2.blocks.map((b, i) => {
          if (i !== blockIdx) return b
          return { ...b, runs: nextRuns }
        })
        const next: DocModel = { ...cur2, blocks: nextBlocks }
        setDraftRef.current({ type: 'doc', doc: next })
      }, 0)
    }

    const onKeyDown = (ke: KeyboardEvent) => {
      if (ke.key !== 'Escape') return
      ke.preventDefault()
      ke.stopPropagation()
      isComposingRef.current = false
      cleanup()
    }

    el.addEventListener('blur', onBlur)
    el.addEventListener('compositionstart', onCompositionStart)
    el.addEventListener('compositionend', onCompositionEnd)
    el.addEventListener('keydown', onKeyDown)
  }, [])

  const attachTo = useCallback((docEl: Document) => {
    const prevDoc = attachedDocRef.current
    if (prevDoc && prevDoc !== docEl) {
      const pSel = (prevDoc as unknown as { __bpSel?: () => void }).__bpSel
      if (pSel) prevDoc.removeEventListener('selectionchange', pSel)
      const pClick = (prevDoc as unknown as { __bpClick?: (e: MouseEvent) => void }).__bpClick
      if (pClick) prevDoc.removeEventListener('click', pClick)
    }
    attachedDocRef.current = docEl

    // selectionchange inside iframe
    const prevSel = (docEl as unknown as { __bpSel?: () => void }).__bpSel
    if (prevSel) docEl.removeEventListener('selectionchange', prevSel)
    const onSelChange = () => computeSel()
    ;(docEl as unknown as { __bpSel: () => void }).__bpSel = onSelChange
    docEl.addEventListener('selectionchange', onSelChange)

    const handleClick = (e: MouseEvent) => {
      let node: Node | null = e.target as Node | null
      if (node && node.nodeType === Node.TEXT_NODE) node = (node as Text).parentElement
      let el: HTMLElement | null = null
      while (node && node.nodeType === Node.ELEMENT_NODE) {
        const h = node as HTMLElement
        if (h.hasAttribute('data-bp-block')) { el = h; break }
        if (h.tagName === 'HTML' || h.tagName === 'BODY' || h.classList.contains('bp-doc')) break
        node = h.parentElement
      }
      if (!el) return
      const blockAttr = el.getAttribute('data-bp-block')
      if (blockAttr === null) return
      const blockIdx = Number(blockAttr)
      if (!Number.isFinite(blockIdx)) return

      // ponytail: table blocks are non-editable (no per-cell data-bp-block, no run model for tables); upgrade when table cell editing is needed.
      const curDoc = docRef.current
      if (!curDoc) return
      const block = curDoc.blocks[blockIdx]
      if (!block || block.kind === 'table') return
      if (editingRef.current && editingBlockElRef.current === el) return
      enterEditing(el, blockIdx)
    }

    const prev = (docEl as unknown as { __bpClick?: (e: MouseEvent) => void }).__bpClick
    if (prev) docEl.removeEventListener('click', prev)
    ;(docEl as unknown as { __bpClick: (e: MouseEvent) => void }).__bpClick = handleClick
    docEl.addEventListener('click', handleClick)

    // Restore the previously edited block + selection now that the reloaded srcDoc is live.
    const pending = pendingRestoreRef.current
    if (pending) {
      pendingRestoreRef.current = null
      const block = docRef.current?.blocks[pending.blockIndex]
      if (block && block.kind !== 'table') {
        const el = docEl.querySelector<HTMLElement>(`[data-bp-block="${pending.blockIndex}"]`)
        if (el) {
          const total = runsToPlainText((block as { runs: DocRun[] }).runs).length
          enterEditing(el, pending.blockIndex)
          if (pending.caretAt != null) {
            const c = Math.min(pending.caretAt, total)
            setDomSelection(docEl, el, c, c)
          } else {
            setDomSelection(docEl, el, Math.min(pending.start, total), Math.min(pending.end, total))
          }
        }
      }
    }
  }, [computeSel, enterEditing])

  // Re-attach if the iframe document was swapped without an onLoad we observed.
  useLayoutEffect(() => {
    const docEl = iframeRef.current?.contentDocument ?? null
    if (!docEl || attachedDocRef.current === docEl) return
    attachTo(docEl)
  })

  const handleLoad = useCallback(() => {
    const docEl = iframeRef.current?.contentDocument
    if (docEl) attachTo(docEl)
  }, [attachTo])

  useEffect(() => {
    return () => {
      const docEl = attachedDocRef.current
      if (!docEl) return
      const sel = (docEl as unknown as { __bpSel?: () => void }).__bpSel
      if (sel) docEl.removeEventListener('selectionchange', sel)
      const click = (docEl as unknown as { __bpClick?: (e: MouseEvent) => void }).__bpClick
      if (click) docEl.removeEventListener('click', click)
    }
  }, [])

  if (!isDoc || !doc) {
    return (
      <div className="ft-pres-empty">
        <span className="ft-pres-empty-text">{locale === 'zh' ? '无文档内容' : 'No document content'}</span>
      </div>
    )
  }

  const inner = renderDoc(doc)
  const srcDoc = buildSrcDoc(inner)

  const hasSel = selState.blockIdx !== null && selState.start !== selState.end

  return (
    <div className="bp-doc-editor" style={{ height: '100%', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
      <div ref={toolbarRef} className="bp-doc-toolbar" style={{ display: 'flex', gap: 6, padding: '6px 8px', borderBottom: '1px solid #e5e7eb', background: '#f9fafb', flexWrap: 'wrap', alignItems: 'center' }}>
        <button
          type="button"
          aria-label="Bold"
          aria-pressed={hasSel ? selState.boldActive : undefined}
          disabled={!hasSel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyToggle('bold')}
          style={{ fontWeight: 700, minWidth: 28, height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: hasSel && selState.boldActive ? '#111827' : '#fff', color: hasSel && selState.boldActive ? '#fff' : '#111827', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default' }}
        >
          B
        </button>
        <button
          type="button"
          aria-label="Italic"
          aria-pressed={hasSel ? selState.italicActive : undefined}
          disabled={!hasSel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyToggle('italic')}
          style={{ fontStyle: 'italic', minWidth: 28, height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: hasSel && selState.italicActive ? '#111827' : '#fff', color: hasSel && selState.italicActive ? '#fff' : '#111827', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default' }}
        >
          I
        </button>
        <button
          type="button"
          aria-label="Underline"
          aria-pressed={hasSel ? selState.underlineActive : undefined}
          disabled={!hasSel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyToggle('underline')}
          style={{ textDecoration: 'underline', minWidth: 28, height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: hasSel && selState.underlineActive ? '#111827' : '#fff', color: hasSel && selState.underlineActive ? '#fff' : '#111827', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default' }}
        >
          U
        </button>
        <span style={{ width: 1, height: 20, background: '#e5e7eb', margin: '0 2px' }} />
        {/* ponytail: fixed 8-swatch palette + clear; no freeform picker, no theme color resolution */}
        {['#000000', '#FF0000', '#2563EB', '#16A34A', '#D97706', '#7C3AED', '#DB2777', '#6B7280'].map((c) => (
          <button
            key={c}
            type="button"
            aria-label={`Color ${c}`}
            aria-pressed={hasSel && selState.color === c ? true : undefined}
            disabled={!hasSel}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => applyAttr('color', c)}
            style={{ width: 20, height: 20, borderRadius: 4, border: hasSel && selState.color === c ? '2px solid #111827' : '1px solid #d1d5db', background: c, opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', padding: 0 }}
          />
        ))}
        <button
          type="button"
          aria-label="Clear colour"
          disabled={!hasSel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyAttr('color', undefined)}
          style={{ minWidth: 28, height: 20, border: '1px solid #d1d5db', borderRadius: 4, background: hasSel && selState.color === null ? '#111827' : '#fff', color: hasSel && selState.color === null ? '#fff' : '#6b7280', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', fontSize: 10 }}
        >
          ✕
        </button>
        <span style={{ width: 1, height: 20, background: '#e5e7eb', margin: '0 2px' }} />
        <select
          aria-label="Font size"
          disabled={!hasSel}
          value={hasSel && selState.size != null ? String(selState.size) : ''}
          onChange={(e) => applyAttr('size', e.target.value ? Number(e.target.value) : undefined)}
          style={{ height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', fontSize: 12 }}
        >
          <option value="">默认</option>
          {[9, 10, 11, 12, 14, 16, 18, 24, 32].map((n) => (<option key={n} value={String(n)}>{n} pt</option>))}
        </select>
        <select
          aria-label="Font family"
          disabled={!hasSel}
          value={hasSel && selState.fontFamily != null ? selState.fontFamily : ''}
          onChange={(e) => applyAttr('fontFamily', e.target.value || undefined)}
          style={{ height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', fontSize: 12, maxWidth: 140 }}
        >
          <option value="">默认</option>
          <option value="SimSun">宋体</option>
          <option value="Microsoft YaHei">微软雅黑</option>
          <option value="Arial">Arial</option>
          <option value="Times New Roman">Times New Roman</option>
          <option value="Calibri">Calibri</option>
        </select>
      </div>
      <iframe
        ref={iframeRef}
        className="bp-doc-iframe"
        sandbox="allow-same-origin"
        srcDoc={srcDoc}
        title="Document preview"
        onLoad={handleLoad}
        style={{ width: '100%', flex: 1, border: 0, background: '#fff' }}
      />
    </div>
  )
}
