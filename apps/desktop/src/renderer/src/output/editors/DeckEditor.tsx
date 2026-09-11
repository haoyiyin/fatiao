import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { EditorContent, DeckModel, DeckSlide } from '../artifactContent'
import type { DraftKind } from './draftStore'
import { getDesignSize, computeStageScale, buildSlideHtml, buildStageSrcDoc, buildThumbSrcDoc, bytesToDataUrl } from './deckLayout'
import { applyTextEditToBlock, syncTextLines } from './deckTextEdit'

// In-place text editing collapses a block to plain lines. The application lives in the pure
// module deckTextEdit.ts (no React/DOM): each edited line becomes one plain paragraph —
// `paras:` → `[{ runs: [{ text }] }]` per line — and every other block field (geometry, fill,
// line, effects flags) is spread through unchanged, so no rich-run formatting survives an edit.
// Re-exported below so DeckEditor.selfcheck.mjs keeps importing these two helpers from here.
export { syncTextLines, applyTextEditToBlock }

export function shouldFetchMedia(ref: string, artifactId: string | null, cached: boolean, inFlight: boolean, attempted: boolean): boolean {
  if (!ref) return false
  if (cached) return false
  if (!artifactId) return false
  if (inFlight) return false
  if (attempted) return false
  return true
}
type ArtifactContent = EditorContent

interface DeckEditorProps {
  draft: ArtifactContent | null
  // Second arg is the undo-coalescing kind owned by the shell's draft store: 'text' merges into a
  // typing burst, 'structural' is its own undo step. Persistence cadence is the store's 900ms
  // debounce — this editor never schedules a save of its own.
  setDraft: (next: ArtifactContent, kind?: DraftKind) => void
  locale: string
  artifactId?: string
}

function isDeckContent(c: ArtifactContent | null): c is { type: 'deck'; deck: DeckModel } {
  return c != null && c.type === 'deck' && typeof (c as { deck?: unknown }).deck === 'object'
}

export default function DeckEditor({ draft, setDraft, locale, artifactId }: DeckEditorProps): JSX.Element {
  // hooks unconditional (no early return before hooks)
  const isDeck = isDeckContent(draft)
  const deck = isDeck ? draft.deck : null
  const n = deck && Array.isArray(deck.slides) ? deck.slides.length : 0

  const [selectedIndex, setSelectedIndex] = useState(0)
  const [stageScale, setStageScale] = useState(1)
  // Bumped only by Escape (see onKeyDown): remounts the stage iframe so an aborted edit's
  // uncommitted local DOM text is dropped and the slide re-renders from the draft.
  const [abortTick, setAbortTick] = useState(0)
  // While an in-stage contentEditable edit is live the stage iframe must keep rendering the SAME
  // srcdoc string: every keystroke now calls setDraft, and a changed srcdoc would reload the
  // iframe and drop the caret mid-word. frozenSrcDocRef holds the pinned string (null = not
  // editing), renderedSrcDocRef holds whatever string we last handed to the iframe.
  const frozenSrcDocRef = useRef<string | null>(null)
  const renderedSrcDocRef = useRef<string>('')
  // Snapshot of the block at edit-open, used only by Escape to discard the local
  // typing burst. Null = no edit in flight.
  const abortBaselineRef = useRef<{ slideIdx: number; blockIdx: number; lines: string[] } | null>(null)

  const selectedIndexRef = useRef(selectedIndex)
  const setDraftRef = useRef(setDraft)
  const deckRef = useRef(deck)
  const stageRef = useRef<HTMLIFrameElement | null>(null)
  const stageHostRef = useRef<HTMLDivElement | null>(null)
  const editingRef = useRef(false)
  const isComposingRef = useRef(false)
  const mediaCacheRef = useRef<Map<string, string>>(new Map())
  const [mediaTick, setMediaTick] = useState(0)
  const mediaFetchInFlightRef = useRef<Set<string>>(new Set())
  const mediaAttemptedRef = useRef<Set<string>>(new Set())
  const mountedRef = useRef(true)
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  const [resolvedArtifactId, setResolvedArtifactId] = useState<string | null>(artifactId ?? null)
  useEffect(() => { if (artifactId) setResolvedArtifactId(artifactId) }, [artifactId])
  useEffect(() => {
    if (resolvedArtifactId) return
    const host = stageHostRef.current
    if (!host) return
    const root = host.closest('[data-artifact-id]') as HTMLElement | null
    if (root) {
      const aid = root.getAttribute('data-artifact-id')
      if (aid) setResolvedArtifactId(aid)
    }
  }, [n, resolvedArtifactId])
  // ponytail: ceiling is "images without artifactId show placeholder"; upgrade when shell passes artifactId prop.

  // derive design size from model
  const designSize = getDesignSize(deck)
  const DESIGN_W = designSize.width
  const DESIGN_H = designSize.height
  const THUMB_W = 152
  const THUMB_H = (THUMB_W * DESIGN_H) / DESIGN_W
  const THUMB_SCALE = THUMB_W / DESIGN_W

  const getMediaUri = useCallback((ref: string): string | null => {
    if (!ref) return null
    const cached = mediaCacheRef.current.get(ref)
    if (cached) return cached
    if (mediaAttemptedRef.current.has(ref)) return null
    const aid = resolvedArtifactId
    if (!shouldFetchMedia(ref, aid, !!cached, mediaFetchInFlightRef.current.has(ref), mediaAttemptedRef.current.has(ref))) return null
    mediaFetchInFlightRef.current.add(ref)
    const api = (window as unknown as { api?: { artifactGetMedia?: (p: { artifactId: string; ref: string }) => Promise<unknown> } }).api
    if (api?.artifactGetMedia) {
      void api.artifactGetMedia({ artifactId: aid!, ref }).then((res: unknown) => {
        const r = res as { ok?: boolean; value?: Uint8Array; message?: string }
        if (r?.ok && r.value) {
          try {
            const bytes = r.value instanceof Uint8Array ? r.value : new Uint8Array(r.value as unknown as ArrayBuffer)
            const uri = bytesToDataUrl(bytes, ref)
            if (!mountedRef.current) return
            mediaCacheRef.current.set(ref, uri)
            setMediaTick((t) => t + 1)
          } catch {
            if (mountedRef.current) mediaAttemptedRef.current.add(ref)
          }
        } else {
          if (mountedRef.current) mediaAttemptedRef.current.add(ref)
        }
      }).catch(() => {
        if (mountedRef.current) mediaAttemptedRef.current.add(ref)
      }).finally(() => mediaFetchInFlightRef.current.delete(ref))
    } else {
      mediaFetchInFlightRef.current.delete(ref)
      mediaAttemptedRef.current.add(ref)
    }
    return null
  }, [resolvedArtifactId])

  // ponytail: flush pending contentEditable edit before switching slides; composition gate preserved
  const flushPendingEdit = useCallback(() => {
    // Unfreeze first: whatever the outcome (committed, or dropped because an IME composition was
    // still open), the stage must render live draft content again from here on.
    frozenSrcDocRef.current = null
    abortBaselineRef.current = null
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
        return applyTextEditToBlock(b, lines)
      })
      return { ...sl, blocks: nextBlocks }
    })
    const next: DeckModel = { ...cur, slides: nextSlides }
    // 'text': a flush of a typing edit belongs to the same typing burst as the input commits.
    setDraftRef.current({ type: 'deck', deck: next }, 'text')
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
      frozenSrcDocRef.current = null
      abortBaselineRef.current = null
    }
  }, [])

  useEffect(() => {
    // before stage remounts for new safeIdx, ensure lock does not survive
    editingRef.current = false
    isComposingRef.current = false
    frozenSrcDocRef.current = null
    abortBaselineRef.current = null
  }, [selectedIndex])

  useEffect(() => {
    const host = stageHostRef.current
    if (!host) return
    const measure = () => {
      const w = host.clientWidth
      if (w > 0) setStageScale(computeStageScale(w, DESIGN_W))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(host)
    return () => ro.disconnect()
  }, [DESIGN_W, n > 0])

  const handleStageLoad = useCallback(() => {
    const iframe = stageRef.current
    const curDeck = deckRef.current
    if (!iframe || !curDeck) return
    const doc = iframe.contentDocument
    if (!doc) return

    // Read the editable element back as model lines. Shared by the per-keystroke input commit,
    // compositionend, and every flush net below, so all paths agree on the line split.
    const readLines = (el: HTMLElement): string[] => {
      // 按 <p> 拆回 lines：每个 <p> 为一行，空 <p> 记为空字符串
      const ps = el.querySelectorAll('p')
      if (ps.length > 0) return Array.from(ps).map((p) => (p.textContent ?? '').replace(/\u00A0/g, ' '))
      // 回退：无 <p> 时按换行拆分
      return ((el as HTMLElement).innerText ?? el.textContent ?? '').split('\n')
    }
    const commitElement = (el: HTMLElement, slideIdx: number, blockIdx: number, kind: DraftKind): void => {
      const cur = deckRef.current
      if (!cur) return
      const lines = readLines(el)
      const nextSlides = cur.slides.map((s, si) => {
        if (si !== slideIdx) return s
        const nextBlocks = s.blocks.map((b, bi) => (bi !== blockIdx ? b : applyTextEditToBlock(b, lines)))
        return { ...s, blocks: nextBlocks }
      })
      const next: DeckModel = { ...cur, slides: nextSlides }
      setDraftRef.current({ type: 'deck', deck: next }, kind)
    }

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
      // Baseline for Escape: remember this block's lines at edit-open so an abort can
      // discard the whole typing burst. Read from the cur deck via ref to avoid render drift.
      {
        const cur = deckRef.current
        const sl = cur?.slides[slideIdx]
        const bl = sl?.blocks[blockIdx]
        if (bl) abortBaselineRef.current = { slideIdx, blockIdx, lines: [...(bl.lines ?? [])] }
        else abortBaselineRef.current = null
      }

      const onCompositionStart = () => { isComposingRef.current = true }
      // Ends of an IME candidate window. Suppress the follow-on input, then commit once.
      const onCompositionEnd = () => { isComposingRef.current = false; commitElement(el!, slideIdx, blockIdx, 'text') }
      // Commit the current editable text as the draft on each keystroke. The shell owns the
      // 900ms persist cadence, so no local timer is used here — only setDraft(..., 'text').
      const onInput = () => { if (!isComposingRef.current) commitElement(el!, slideIdx, blockIdx, 'text') }

      const detach = () => {
        el!.removeEventListener('blur', onBlur)
        el!.removeEventListener('compositionstart', onCompositionStart)
        el!.removeEventListener('compositionend', onCompositionEnd)
        el!.removeEventListener('input', onInput)
        el!.removeEventListener('keydown', onKeyDown)
      }

      const finalizeEdit = () => {
        // Unfreeze so the stage renders live draft content again after editing ends.
        frozenSrcDocRef.current = null
        abortBaselineRef.current = null
        el!.contentEditable = 'false'
        el!.removeAttribute('contenteditable')
        editingRef.current = false
        isComposingRef.current = false
      }

      const onBlur = () => {
        if (isComposingRef.current) return
        detach()
        // Final content is already in the draft thanks to onInput/input listening; however
        // during key-repeat-through-blur races the last DOM mutation may not yet have fired an
        // input event, so give the still-live draft one last chance to catch this element.
        if (deckRef.current) commitElement(el!, slideIdx, blockIdx, 'text')
        finalizeEdit()
      }

      const onKeyDown = (ke: KeyboardEvent) => {
        if (ke.key !== 'Escape') return
        ke.preventDefault()
        ke.stopPropagation()
        detach()
        // Escape aborts the in-progress edit: it discards the pending local text, it is not an undo. Snapshot the baseline taken at edit-open and restore that block; input commits
        // up to now are overwritten in one 'text' write so the undo stack still coalesces.
        const baseline = abortBaselineRef.current
        finalizeEdit()
        if (baseline) {
          const cur = deckRef.current
          if (cur) {
            const nextSlides = cur.slides.map((s, si) => {
              if (si !== baseline.slideIdx) return s
              const nextBlocks = s.blocks.map((b, bi) => (bi !== baseline.blockIdx ? b : applyTextEditToBlock(b, baseline.lines)))
              return { ...s, blocks: nextBlocks }
            })
            const next: DeckModel = { ...cur, slides: nextSlides }
            setDraftRef.current({ type: 'deck', deck: next }, 'text')
          }
        }
        setAbortTick((t) => t + 1)
      }

      el.addEventListener('blur', onBlur)
      el.addEventListener('compositionstart', onCompositionStart)
      el.addEventListener('compositionend', onCompositionEnd)
      el.addEventListener('input', onInput)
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
  void mediaTick
  void abortTick
  const liveStageHtml = buildSlideHtml(deck.slides[safeIdx]!, safeIdx, DESIGN_W, DESIGN_H, { mediaDataUri: getMediaUri })
  const liveStageSrcDoc = buildStageSrcDoc(liveStageHtml, DESIGN_W, DESIGN_H)
  // While editing the stage's srcdoc must stay frozen: if every input off onInput mutates the
  // draft and that new srcdoc were handed to the iframe at once, the iframe would reload and drop
  // the caret after each keystroke. Instead we freeze at the start of the edit and unfreeze in
  // onBlur/onKeyDown/any flush net, at which point the iframe reloads from the latest draft.
  if (editingRef.current && frozenSrcDocRef.current === null) frozenSrcDocRef.current = renderedSrcDocRef.current || liveStageSrcDoc
  const stageSrcDoc = editingRef.current && frozenSrcDocRef.current !== null ? frozenSrcDocRef.current : liveStageSrcDoc
  // Track whatever we handed to the iframe for freeze seeding on next open.
  renderedSrcDocRef.current = stageSrcDoc

  return (
    <div className="bp-deck-editor" style={{ display: 'flex', height: '100%' }}>
      <div className="bp-deck-filmstrip ft-pres-filmstrip">
        {deck.slides.map((s: DeckSlide, i: number) => (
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
                srcDoc={buildThumbSrcDoc(buildSlideHtml(s, i, DESIGN_W, DESIGN_H, { mediaDataUri: getMediaUri }), DESIGN_W, DESIGN_H)}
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
        <div className="bp-deck-stage-frame ft-pres-stage-frame" ref={stageHostRef} style={{ position: 'relative', display: 'flex', justifyContent: 'center', alignItems: 'center', flex: 1, minHeight: 0 }}>
          <div style={{ position: 'relative', width: DESIGN_W * stageScale, height: DESIGN_H * stageScale, flexShrink: 0 }}>
          <iframe
            key={`${safeIdx}:${abortTick}`}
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
        </div>
        <div className="ft-pres-footer bp-deck-footer">
          {locale === 'zh' ? `第 ${safeIdx + 1} / ${n} 页` : `Slide ${safeIdx + 1} of ${n}`}
        </div>
      </div>
    </div>
  )
}
