/**
 * PresentationEditor — filmstrip + stage for html decks (section.slide).
 * No source pane. Dblclick text on stage → contentEditable → blur saves draft.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ArtifactContent, HtmlContent } from './useArtifactDraft'
import {
  isHtmlDeck,
  countSlides,
  buildSlideThumbSrcDoc,
  serializeIframeDocument,
  stripScripts,
  stripEditorChrome,
} from './deckHtml'

interface PresentationEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: 'zh' | 'en'
}

function isHtmlContent(c: ArtifactContent | null): c is HtmlContent {
  return c != null && c.type === 'html' && typeof (c as HtmlContent).html === 'string'
}

const DESIGN_W = 1280
const DESIGN_H = 720
// Filmstrip 180 − pad 8×2 = 164; thumb pad 4×2 = 8 → frame ≤ 156. Use 152 for air.
const THUMB_W = 152
const THUMB_H = (THUMB_W * DESIGN_H) / DESIGN_W
const THUMB_SCALE = THUMB_W / DESIGN_W

const EDITABLE_TAGS = new Set([
  'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'LI', 'SPAN', 'DIV', 'TD', 'TH', 'A', 'LABEL',
  'BUTTON', 'FIGCAPTION', 'STRONG', 'EM', 'B', 'I', 'U',
])
const SKIP_TAGS = new Set(['IMG', 'SVG', 'VIDEO', 'CANVAS', 'IFRAME', 'SCRIPT', 'STYLE'])

const EDITOR_STYLE = [
  'html, body { margin:0; overflow:hidden; width:1280px; height:720px; background:transparent; }',
  'section.slide { box-sizing:border-box; }',
  /* hide inactive only — never force display:block on active (flex decks break) */
  'section.slide:not(.ft-slide-active) { display:none !important; }',
].join('\n')

function cleanHtmlFromLiveDoc(doc: Document): string {
  const raw = serializeIframeDocument(doc)
  const cleanDoc = new DOMParser().parseFromString(raw, 'text/html')
  stripEditorChrome(cleanDoc)
  stripScripts(cleanDoc)
  return serializeIframeDocument(cleanDoc)
}

function applyActiveSlide(doc: Document, index: number): void {
  const slides = doc.querySelectorAll('section.slide')
  slides.forEach((s, i) => {
    s.classList.toggle('ft-slide-active', i === index)
  })
}

function findEditableElement(target: EventTarget | null): HTMLElement | null {
  let node: Node | null = target as Node | null
  if (node && node.nodeType === Node.TEXT_NODE) {
    node = (node as Text).parentElement
  }
  while (node && node.nodeType === Node.ELEMENT_NODE) {
    const el = node as HTMLElement
    const tag = el.tagName.toUpperCase()
    if (tag === 'HTML' || tag === 'BODY' || el.matches('section.slide')) {
      return null
    }
    if (SKIP_TAGS.has(tag)) return null
    if (EDITABLE_TAGS.has(tag) && el.textContent && el.textContent.trim().length > 0) {
      let deepest: HTMLElement = el
      let child = el.firstElementChild as HTMLElement | null
      while (child) {
        const cTag = child.tagName.toUpperCase()
        if (
          EDITABLE_TAGS.has(cTag) &&
          !SKIP_TAGS.has(cTag) &&
          child.textContent &&
          child.textContent.trim().length > 0
        ) {
          deepest = child
          child = child.firstElementChild as HTMLElement | null
        } else {
          break
        }
      }
      return deepest
    }
    node = el.parentElement
  }
  return null
}

export default function PresentationEditor({
  draft,
  setDraft,
  locale,
}: PresentationEditorProps): JSX.Element {
  const liveHtml = isHtmlContent(draft) ? draft.html : ''
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [debouncedHtml, setDebouncedHtml] = useState<string>(liveHtml)
  const [stageSrcDoc, setStageSrcDoc] = useState<string>('')
  const [stageKey, setStageKey] = useState(0)
  const [stageScale, setStageScale] = useState(1)

  const editingRef = useRef(false)
  const seededHtmlRef = useRef<string | null>(null)
  const selectedIndexRef = useRef(selectedIndex)
  const setDraftRef = useRef(setDraft)
  const stageRef = useRef<HTMLIFrameElement | null>(null)
  const stageHostRef = useRef<HTMLDivElement | null>(null)
  const dblClickRef = useRef<((e: MouseEvent) => void) | null>(null)

  useEffect(() => { selectedIndexRef.current = selectedIndex }, [selectedIndex])
  useEffect(() => { setDraftRef.current = setDraft }, [setDraft])

  // Filmstrip debounce (400ms); first paint immediate
  useEffect(() => {
    if (!liveHtml) {
      setDebouncedHtml('')
      return
    }
    if (debouncedHtml === '' || debouncedHtml === liveHtml) {
      setDebouncedHtml(liveHtml)
      return
    }
    const timer = setTimeout(() => setDebouncedHtml(liveHtml), 400)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only liveHtml drives timer
  }, [liveHtml])

  const n = liveHtml && isHtmlDeck(liveHtml) ? countSlides(liveHtml) : 0
  const thumbHtml = debouncedHtml || liveHtml

  useEffect(() => {
    if (n > 0 && selectedIndex >= n) {
      setSelectedIndex(Math.max(0, n - 1))
    }
  }, [n, selectedIndex])

  // Stage seed: skip while editing; skip if same clean html
  useEffect(() => {
    if (!isHtmlContent(draft)) {
      setStageSrcDoc('')
      seededHtmlRef.current = null
      return
    }
    if (editingRef.current) return
    if (seededHtmlRef.current === draft.html) return
    seededHtmlRef.current = draft.html
    setStageSrcDoc(draft.html)
  }, [draft])

  // Scale stage 1280×720 → host box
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

  // Toggle active slide without reloading srcDoc
  useEffect(() => {
    const iframe = stageRef.current
    if (!iframe || editingRef.current) return
    const doc = iframe.contentDocument
    if (!doc) return
    applyActiveSlide(doc, selectedIndex)
  }, [selectedIndex])

  const forceReseed = useCallback((html: string) => {
    seededHtmlRef.current = null
    setStageSrcDoc(html)
    setStageKey((k) => k + 1)
  }, [])

  const handleStageLoad = useCallback(() => {
    const iframe = stageRef.current
    if (!iframe) return
    const doc = iframe.contentDocument
    if (!doc) return

    stripScripts(doc)

    if (!doc.getElementById('ft-pres-editor-style')) {
      const style = doc.createElement('style')
      style.id = 'ft-pres-editor-style'
      style.textContent = EDITOR_STYLE
      doc.head.appendChild(style)
    }

    applyActiveSlide(doc, selectedIndexRef.current)

    const startEditing = (el: HTMLElement) => {
      editingRef.current = true
      el.contentEditable = 'true'
      el.focus()

      const onBlur = () => {
        el.removeEventListener('blur', onBlur)
        el.removeEventListener('keydown', onKeyDown)
        el.contentEditable = 'false'
        el.removeAttribute('contenteditable')
        editingRef.current = false

        const html = cleanHtmlFromLiveDoc(doc)
        seededHtmlRef.current = html
        setDraftRef.current({ type: 'html', html })
      }

      const onKeyDown = (ke: KeyboardEvent) => {
        if (ke.key !== 'Escape') return
        ke.preventDefault()
        ke.stopPropagation()
        // Remove blur first so contentEditable=false does not commit
        el.removeEventListener('blur', onBlur)
        el.removeEventListener('keydown', onKeyDown)
        editingRef.current = false
        el.contentEditable = 'false'
        el.removeAttribute('contenteditable')
        const last = seededHtmlRef.current
        if (last != null) forceReseed(last)
      }

      el.addEventListener('blur', onBlur)
      el.addEventListener('keydown', onKeyDown)
    }

    const handleDblClick = (e: MouseEvent) => {
      if (editingRef.current) return
      const el = findEditableElement(e.target)
      if (el) startEditing(el)
    }

    if (dblClickRef.current) {
      doc.removeEventListener('dblclick', dblClickRef.current)
    }
    dblClickRef.current = handleDblClick
    doc.addEventListener('dblclick', handleDblClick)
  }, [forceReseed])

  if (!isHtmlContent(draft) || n === 0) {
    return (
      <div className="ft-pres-empty">
        <span className="ft-pres-empty-text">
          {locale === 'zh' ? '无幻灯片内容' : 'No slide content'}
        </span>
      </div>
    )
  }

  const safeIdx = Math.min(selectedIndex, Math.max(0, n - 1))

  return (
    <div className="ft-pres-editor">
      <div className="ft-pres-filmstrip">
        {Array.from({ length: n }, (_, i) => (
          <div
            key={i}
            className={`ft-pres-thumb${i === safeIdx ? ' ft-pres-thumb-sel' : ''}`}
            onClick={() => setSelectedIndex(i)}
          >
            <div className="ft-pres-thumb-num">{i + 1}</div>
            {/*
              Chromium CSS `zoom` on the iframe element shrinks layout+paint together.
              transform:scale + overflow:hidden only shows the top-left of the
              pre-transform 1280×720 box (classic crop). Frame size = post-zoom size.
            */}
            <div
              className="ft-pres-thumb-frame"
              style={{ width: THUMB_W, height: THUMB_H }}
            >
              <iframe
                className="ft-pres-thumb-iframe"
                sandbox=""
                srcDoc={buildSlideThumbSrcDoc(thumbHtml, i)}
                title={`Slide ${i + 1}`}
                width={DESIGN_W}
                height={DESIGN_H}
                style={{
                  width: DESIGN_W,
                  height: DESIGN_H,
                  border: 0,
                  pointerEvents: 'none',
                  display: 'block',
                  // @ts-expect-error Chromium/Electron CSS zoom (not in TS CSSStyleDeclaration)
                  zoom: THUMB_SCALE,
                }}
              />
            </div>
          </div>
        ))}
      </div>

      <div className="ft-pres-stage">
        <div className="ft-pres-stage-frame" ref={stageHostRef}>
          <iframe
            key={stageKey}
            ref={stageRef}
            className="ft-pres-stage-iframe"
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
        <div className="ft-pres-footer">
          {locale === 'zh'
            ? `第 ${safeIdx + 1} / ${n} 页`
            : `Slide ${safeIdx + 1} of ${n}`}
        </div>
      </div>
    </div>
  )
}
