import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { EditorContent, DeckModel, DeckSlide, DeckBlock } from '../artifactContent'
type ArtifactContent = EditorContent

interface DeckEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
}

function isDeckContent(c: ArtifactContent | null): c is { type: 'deck'; deck: DeckModel } {
  return c != null && c.type === 'deck' && typeof (c as { deck?: unknown }).deck === 'object'
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
function normHex(v: string, fallback: string): string {
  if (!v || typeof v !== 'string') return fallback
  return v.startsWith('#') ? v : `#${v}`
}

function renderSlide(slide: DeckSlide, index: number): string {
  const bg = normHex(slide.bg, '#FFFFFF')
  const fg = normHex(slide.fg, '#111')
  const blocks = Array.isArray(slide.blocks) ? slide.blocks : []
  let html = `<section class="slide" data-bp-slide="${index}" style="position:relative;width:1280px;height:720px;box-sizing:border-box;overflow:hidden;background:${esc(bg)};color:${esc(fg)}">`
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i] as DeckBlock
    if (!b || typeof b.x !== 'number' || typeof b.y !== 'number' || typeof b.w !== 'number' || typeof b.h !== 'number') continue
    const lines = Array.isArray(b.lines) ? b.lines : []
    let blockStyle = `position:absolute;left:${b.x}%;top:${b.y}%;width:${b.w}%;height:${b.h}%;box-sizing:border-box;overflow:hidden`
    if (b.color) blockStyle += `;color:${esc(b.color)}`
    if (typeof b.size === 'number' && Number.isFinite(b.size)) blockStyle += `;font-size:${b.size}px`
    html += `<div data-bp-slide="${index}" data-bp-block="${i}" style="${blockStyle}">`
    for (const line of lines) html += `<p>${esc(String(line))}</p>`
    html += `</div>`
  }
  html += `</section>`
  return html
}

function buildStageSrcDoc(slideHtml: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden;width:1280px;height:720px;background:transparent}section.slide{box-sizing:border-box}</style></head><body>${slideHtml}</body></html>`
}

function buildThumbSrcDoc(slideHtml: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden;width:1280px;height:720px;background:transparent}section.slide{box-sizing:border-box;width:1280px!important;height:720px!important;margin:0!important;overflow:hidden!important}</style></head><body>${slideHtml}</body></html>`
}

const DESIGN_W = 1280
const DESIGN_H = 720
const THUMB_W = 152
const THUMB_H = (THUMB_W * DESIGN_H) / DESIGN_W
const THUMB_SCALE = THUMB_W / DESIGN_W

export default function DeckEditor({ draft, setDraft, locale }: DeckEditorProps): JSX.Element {
  const isDeck = isDeckContent(draft)
  const deck = isDeck ? draft.deck : null
  const n = deck && Array.isArray(deck.slides) ? deck.slides.length : 0

  const [selectedIndex, setSelectedIndex] = useState(0)
  const [stageScale, setStageScale] = useState(1)

  const selectedIndexRef = useRef(selectedIndex)
  const setDraftRef = useRef(setDraft)
  const deckRef = useRef(deck)
  const stageRef = useRef<HTMLIFrameElement | null>(null)
  const stageHostRef = useRef<HTMLDivElement | null>(null)
  const editingRef = useRef(false)
  const isComposingRef = useRef(false)

  // ponytail: flush pending contentEditable edit before switching slides; composition gate preserved
  const flushPendingEdit = useCallback(() => {
    if (!editingRef.current) return
    if (isComposingRef.current) {
      const doc = stageRef.current?.contentDocument
      const ed = doc?.querySelector('[contenteditable="true"]') as HTMLElement | null
      if (ed) {
        ed.contentEditable = 'false'
        ed.removeAttribute('contenteditable')
      }
      editingRef.current = false
      isComposingRef.current = false
      return
    }
    const doc = stageRef.current?.contentDocument
    const ed = doc?.querySelector('[contenteditable="true"]') as HTMLElement | null
    if (!ed) {
      editingRef.current = false
      isComposingRef.current = false
      return
    }
    const slideIdx = Number(ed.getAttribute('data-bp-slide'))
    const blockIdx = Number(ed.getAttribute('data-bp-block'))
    if (!Number.isFinite(slideIdx) || !Number.isFinite(blockIdx)) {
      ed.contentEditable = 'false'
      ed.removeAttribute('contenteditable')
      editingRef.current = false
      isComposingRef.current = false
      return
    }
    const ps = ed.querySelectorAll('p')
    let lines: string[]
    if (ps.length > 0) {
      lines = Array.from(ps).map((pp) => (pp.textContent ?? '').replace(/\u00A0/g, ' '))
    } else {
      const text = ((ed as HTMLElement).innerText ?? ed.textContent ?? '')
      lines = text.split('\n')
    }
    ed.contentEditable = 'false'
    ed.removeAttribute('contenteditable')
    editingRef.current = false
    isComposingRef.current = false
    const cur = deckRef.current
    if (!cur) return
    const nextSlides = cur.slides.map((sl, si) => {
      if (si !== slideIdx) return sl
      const nextBlocks = sl.blocks.map((b, bi) => {
        if (bi !== blockIdx) return b
        return { ...b, lines }
      })
      return { ...sl, blocks: nextBlocks }
    })
    const next: DeckModel = { ...cur, slides: nextSlides }
    setDraftRef.current({ type: 'deck', deck: next })
  }, [])

  const flushPendingEditRef = useRef(flushPendingEdit)
  useEffect(() => { flushPendingEditRef.current = flushPendingEdit }, [flushPendingEdit])

  useEffect(() => { selectedIndexRef.current = selectedIndex }, [selectedIndex])
  useEffect(() => { setDraftRef.current = setDraft }, [setDraft])
  useEffect(() => { deckRef.current = deck }, [deck])

  useEffect(() => {
    if (n > 0 && selectedIndex >= n) setSelectedIndex(Math.max(0, n - 1))
  }, [n, selectedIndex])

  // ponytail: stage iframe key={safeIdx} unmount destroys focused contentEditable without blur
  // flush on unmount + window blur/visibilitychange — use ref to avoid stale closure (flushPendingEdit is []-deps)
  // Layout destroy runs before deletion's safelyDetachRef/removeChild, so stageRef.current.contentDocument is still live (passive useEffect would be too late).
  useLayoutEffect(() => {
    const onWindowBlur = () => flushPendingEditRef.current()
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushPendingEditRef.current()
    }
    window.addEventListener('blur', onWindowBlur)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      flushPendingEditRef.current()
      window.removeEventListener('blur', onWindowBlur)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      editingRef.current = false
      isComposingRef.current = false
    }
  }, [])

  useEffect(() => {
    // before stage remounts for new safeIdx, ensure lock does not survive
    editingRef.current = false
    isComposingRef.current = false
  }, [selectedIndex])

  useEffect(() => {
    const host = stageHostRef.current
    if (!host) return
    const measure = () => {
      const w = host.clientWidth
      if (w > 0) setStageScale(w / DESIGN_W)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(host)
    return () => ro.disconnect()
  }, [n > 0])

  const handleStageLoad = useCallback(() => {
    const iframe = stageRef.current
    const curDeck = deckRef.current
    if (!iframe || !curDeck) return
    const doc = iframe.contentDocument
    if (!doc) return

    const handleClick = (e: MouseEvent) => {
      if (editingRef.current) return
      let node: Node | null = e.target as Node | null
      if (node && node.nodeType === Node.TEXT_NODE) node = (node as Text).parentElement
      let el: HTMLElement | null = null
      while (node && node.nodeType === Node.ELEMENT_NODE) {
        const h = node as HTMLElement
        if (h.hasAttribute('data-bp-block')) { el = h; break }
        if (h.matches('section.slide') || h.tagName === 'HTML' || h.tagName === 'BODY') break
        node = h.parentElement
      }
      if (!el) return

      const slideIdx = Number(el.getAttribute('data-bp-slide'))
      const blockIdx = Number(el.getAttribute('data-bp-block'))
      if (!Number.isFinite(slideIdx) || !Number.isFinite(blockIdx)) return

      editingRef.current = true
      isComposingRef.current = false
      el.contentEditable = 'true'
      el.focus()

      const onCompositionStart = () => { isComposingRef.current = true }
      const onCompositionEnd = () => { isComposingRef.current = false }

      const onBlur = () => {
        if (isComposingRef.current) return
        el!.removeEventListener('blur', onBlur)
        el!.removeEventListener('compositionstart', onCompositionStart)
        el!.removeEventListener('compositionend', onCompositionEnd)
        el!.removeEventListener('keydown', onKeyDown)
        el!.contentEditable = 'false'
        el!.removeAttribute('contenteditable')
        editingRef.current = false

        // 按 <p> 拆回 lines：每个 <p> 为一行，空 <p> 记为空字符串
        const ps = el!.querySelectorAll('p')
        let lines: string[]
        if (ps.length > 0) {
          lines = Array.from(ps).map((p) => (p.textContent ?? '').replace(/\u00A0/g, ' '))
        } else {
          // 回退：无 <p> 时按换行拆分
          const text = (el!.innerText ?? el!.textContent ?? '')
          lines = text.split('\n')
        }

        const cur = deckRef.current
        if (!cur) return
        const nextSlides = cur.slides.map((s, si) => {
          if (si !== slideIdx) return s
          const nextBlocks = s.blocks.map((b, bi) => {
            if (bi !== blockIdx) return b
            return { ...b, lines }
          })
          return { ...s, blocks: nextBlocks }
        })
        const next: DeckModel = { ...cur, slides: nextSlides }
        setDraftRef.current({ type: 'deck', deck: next })
      }

      const onKeyDown = (ke: KeyboardEvent) => {
        if (ke.key !== 'Escape') return
        ke.preventDefault()
        ke.stopPropagation()
        el!.removeEventListener('blur', onBlur)
        el!.removeEventListener('compositionstart', onCompositionStart)
        el!.removeEventListener('compositionend', onCompositionEnd)
        el!.removeEventListener('keydown', onKeyDown)
        editingRef.current = false
        isComposingRef.current = false
        el!.contentEditable = 'false'
        el!.removeAttribute('contenteditable')
        // revert: re-trigger srcDoc reload by bumping key via parent state not needed; just leave as-is
      }

      el.addEventListener('blur', onBlur)
      el.addEventListener('compositionstart', onCompositionStart)
      el.addEventListener('compositionend', onCompositionEnd)
      el.addEventListener('keydown', onKeyDown)
    }

    // store handler for cleanup on reload
    const prev = (doc as unknown as { __bpClick?: (e: MouseEvent) => void }).__bpClick
    if (prev) doc.removeEventListener('click', prev)
    ;(doc as unknown as { __bpClick: (e: MouseEvent) => void }).__bpClick = handleClick
    doc.addEventListener('click', handleClick)
  }, [])

  if (!isDeck || !deck || n === 0) {
    return (
      <div className="ft-pres-empty">
        <span className="ft-pres-empty-text">{locale === 'zh' ? '无幻灯片内容' : 'No slide content'}</span>
      </div>
    )
  }

  const safeIdx = Math.min(selectedIndex, Math.max(0, n - 1))
  const stageHtml = renderSlide(deck.slides[safeIdx]!, safeIdx)
  const stageSrcDoc = buildStageSrcDoc(stageHtml)

  return (
    <div className="bp-deck-editor" style={{ display: 'flex', height: '100%', overflow: 'hidden' }}>
      <div className="bp-deck-filmstrip ft-pres-filmstrip">
        {deck.slides.map((s, i) => (
          <div
            key={i}
            className={`ft-pres-thumb${i === safeIdx ? ' ft-pres-thumb-sel' : ''} bp-deck-thumb`}
            onClick={() => { flushPendingEdit(); setSelectedIndex(i) }}
          >
            <div className="ft-pres-thumb-num">{i + 1}</div>
            <div className="ft-pres-thumb-frame bp-deck-thumb-frame" style={{ width: THUMB_W, height: THUMB_H }}>
              <iframe
                className="ft-pres-thumb-iframe"
                sandbox=""
                srcDoc={buildThumbSrcDoc(renderSlide(s, i))}
                title={`Slide ${i + 1}`}
                width={DESIGN_W}
                height={DESIGN_H}
                style={{ width: DESIGN_W, height: DESIGN_H, border: 0, pointerEvents: 'none', display: 'block', zoom: THUMB_SCALE }}
              />
            </div>
          </div>
        ))}
      </div>

      <div className="bp-deck-stage ft-pres-stage" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div className="bp-deck-stage-frame ft-pres-stage-frame" ref={stageHostRef} style={{ position: 'relative', overflow: 'hidden' }}>
          <iframe
            key={safeIdx}
            ref={stageRef}
            className="bp-deck-stage-iframe ft-pres-stage-iframe"
            sandbox="allow-same-origin"
            srcDoc={stageSrcDoc}
            title="Slide stage"
            onLoad={handleStageLoad}
            style={{
              width: DESIGN_W,
              height: DESIGN_H,
              transform: `scale(${stageScale})`,
              transformOrigin: 'top left',
              border: 0,
              position: 'absolute',
              top: 0,
              left: 0,
              background: '#fff',
            }}
          />
        </div>
        <div className="ft-pres-footer bp-deck-footer">
          {locale === 'zh' ? `第 ${safeIdx + 1} / ${n} 页` : `Slide ${safeIdx + 1} of ${n}`}
        </div>
      </div>
    </div>
  )
}
