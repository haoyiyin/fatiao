/**
 * WebDeckEditor — unified web/PPT editor
 * LIVE (html-ppt: div.deck + section.slide / runtime.js): one blob iframe, scripts kept.
 * STATIC (imported pptx: data-page + no .deck): per-page srcDoc + contenteditable.
 * Thumbs always static (no scripts). Canvas default 1920×1080; imported slides may still be 1280×720.
 */
import { createPortal } from 'react-dom'
import { ColorPicker } from 'antd'
import { useCallback, useEffect, useRef, useState, useLayoutEffect, useMemo } from 'react'
import type { ArtifactContent, HtmlContent } from './useArtifactDraft'
import type { DraftKind } from './draftStore'
import {
  splitHtmlPages,
  replacePageInPlace,
  removePageInPlace,
  movePageInPlace,
  extractPageTitle,
  type HtmlPage,
} from './htmlPages'
import {
  serializeIframeDocument,
  stripEditorChrome,
  stripScripts,
  stripUnsafeOfficeHtml,
  extractHeadInnerHtml,
} from './deckHtml'

const DESIGN_W = 1920
const DESIGN_H = 1080
const THUMB_W = 160
const THUMB_W_NARROW = 96
const LIVE_SANDBOX = 'allow-scripts allow-modals allow-downloads'

function isLiveDeckHtml(html: string): boolean {
  // LIVE means the html-ppt runtime is really present: it owns .slide.is-active and reacts to
  // the hash the injected bridge sets. A deck carrying some other ad-hoc <script> (measured:
  // an agent hand-rolled its own pager, no runtime) must stay STATIC — otherwise the whole
  // document renders at once in the stage and filmstrip clicks move nothing.
  if (!/<script/i.test(html)) return false
  return /initCanvasFit|__hpxReinit|html-ppt :: runtime/.test(html)
}

function detectCanvas(html: string): { w: number; h: number } {
  // DOM, not a regex over the text: html-ppt's runtime.js is inlined into the deck and its
  // documentation comment contains a literal `<div class="deck" data-w="1080" data-h="1440">`
  // example. A text scan therefore reported a 3:4 canvas for a 16:9 deck, which rendered every
  // page as a tall rectangle (measured live: thumbs 160x213, stage box 1080x1440).
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const deck = doc.querySelector('.deck')
    if (deck) {
      const w = Number(deck.getAttribute('data-w'))
      const h = Number(deck.getAttribute('data-h'))
      if (w > 0 && h > 0) return { w, h }
      const style = deck.getAttribute('style') ?? ''
      const mw = /(?:^|;)\s*width\s*:\s*(\d+)px/.exec(style)
      const mh = /(?:^|;)\s*height\s*:\s*(\d+)px/.exec(style)
      if (mw && mh) return { w: Number(mw[1]), h: Number(mh[1]) }
    }
    // .deck stylesheet rule with literal px only (the default var(--deck-w,1920px) must not match,
    // it falls through to the 16:9 default below).
    const css = Array.from(doc.querySelectorAll('style')).map((s) => s.textContent ?? '').join('\n')
    const rule = /(?:^|\})\s*\.deck\s*\{([^}]*)\}/.exec(css)
    if (rule) {
      const w = /width\s*:\s*(\d+)px/.exec(rule[1])
      const h = /height\s*:\s*(\d+)px/.exec(rule[1])
      if (w && h) return { w: Number(w[1]), h: Number(h[1]) }
    }
    // Imported Office slides are authored inline at 1280x720 with no .deck wrapper.
    if (/width:\s*1280px/i.test(html) && /height:\s*720px/i.test(html) && !/width:\s*1920px/i.test(html)) {
      return { w: 1280, h: 720 }
    }
  } catch { /* fall through to the 16:9 default */ }
  return { w: DESIGN_W, h: DESIGN_H }
}


/**
 * Bridge prepended into the live deck blob.
 *
 * The deck runs in an OPAQUE origin (no allow-same-origin) so its scripts cannot
 * reach window.parent.api - that bridge exposes agentRun with permissionMode
 * 'full', which a downloaded deck must never be able to call. Cost of the opaque
 * origin: the editor can no longer read contentWindow.location, so slide sync
 * and the presenter key travel over postMessage instead.
 *
 * Also swallows S/S in the capture phase: runtime.js would otherwise window.open
 * its own presenter window, which Electron's setWindowOpenHandler denies (the user
 * would get a blocked-popup alert). The editor overlay opens instead.
 */
const DECK_BRIDGE_SCRIPT = `<script id="ft-deck-bridge">(function(){
var editing = false;
/* Real slides only: decks come either as body-level sections or wrapped in .deck, and html-ppt's
   runtime clones every slide into its hidden overview grid. '.deck > .slide' missed the unwrapped
   shape (0 slides: clicking a thumbnail did nothing) and an unfiltered list hit the clones. */
function slides(){
  var all = document.querySelectorAll('.slide'), out = [];
  for (var i = 0; i < all.length; i++) if (!all[i].closest('.overview')) out.push(all[i]);
  return out }
function activeEl(){
  var all = document.querySelectorAll('.slide.is-active');
  for (var i = 0; i < all.length; i++) if (!all[i].closest('.overview')) return all[i];
  return null }
function idx(){ var a = activeEl(); if (a) { var ss = slides(); for (var i = 0; i < ss.length; i++) if (ss[i] === a) return i }
  var m = /^#\\/(\\d+)/.exec(location.hash || ''); return m ? parseInt(m[1], 10) - 1 : -1 }
function post(){ try { parent.postMessage({ __fatiaoDeck: idx(), __fatiaoCount: slides().length }, '*') } catch (e) {} }
/* Snapshot for saving: strip runtime chrome + editor state so the stored HTML stays the authored deck. */
function snapshot(){
  var c = document.documentElement.cloneNode(true);
  var kill = c.querySelectorAll('#ft-deck-bridge, .progress-bar, .overview, .notes-overlay, .deck-logo');
  for (var i = 0; i < kill.length; i++) if (kill[i].parentNode) kill[i].parentNode.removeChild(kill[i]);
  var ss = c.querySelectorAll('.slide');
  for (var j = 0; j < ss.length; j++) { ss[j].classList.remove('is-active'); ss[j].classList.remove('is-prev') }
  var ce = c.querySelectorAll('[contenteditable]');
  for (var k = 0; k < ce.length; k++) ce[k].removeAttribute('contenteditable');
  return '<!DOCTYPE html>' + String.fromCharCode(10) + c.outerHTML } 
function sendContent(editEnd){ try { parent.postMessage({ __fatiaoContent: snapshot(), __fatiaoEditEnd: !!editEnd }, '*') } catch (_) {} }
/* Font size / colour: wrap the selection in a styled span. execCommand has no px font size and
   its fontSize command emits legacy <font>, which is why this is hand-rolled. */
function applyStyle(style){
  if (!style) return;
  var sel = getSelection(); if (!sel || !sel.rangeCount) return;
  var r = sel.getRangeAt(0); if (r.collapsed) return;
  var span = document.createElement('span');
  for (var k in style) if (Object.prototype.hasOwnProperty.call(style, k)) span.style[k] = style[k];
  try { r.surroundContents(span) } catch (e) { var frag = r.extractContents(); span.appendChild(frag); r.insertNode(span) }
}
addEventListener('hashchange', post); addEventListener('load', post); setTimeout(post, 0); setTimeout(post, 400);
addEventListener('message', function(e){
  var d = e.data; if (!d) return;
  if (d.__fatiaoCmd) {
    if (d.__fatiaoCmd === 'styleRuns') applyStyle(d.value)
    else { try { document.execCommand(d.__fatiaoCmd, false, d.value) } catch (_) {} }
  }
  if (d.__fatiaoSnapshot) sendContent(false)
  if (typeof d.__fatiaoEdit === 'boolean') {
    var was = editing;
    editing = !!d.__fatiaoEdit;
    try { document.body.contentEditable = editing ? 'true' : 'false' } catch (_) {}
    if (was && !editing) sendContent(true)
  }
  if (typeof d.__fatiaoGoto === 'number') {
    var n = d.__fatiaoGoto + 1;
    try { if (location.hash !== '#/' + n) location.hash = '#/' + n } catch (_) {}
    var ss = slides();
    if (ss.length) { for (var i = 0; i < ss.length; i++) { ss[i].classList.toggle('is-active', i === n - 1); ss[i].classList.toggle('is-prev', i === n - 2) } post() }
  }
});
/* Click-to-edit: no toolbar toggle. The first click inside the deck turns the body editable;
   Escape leaves edit mode and snapshots, and the editor also leaves it when switching pages. */
/* Click-to-edit: a single click in the slide turns the deck editable - no toolbar button. Runs in the
   capture phase on purpose: enabling contentEditable and focusing the host BEFORE the click's default
   action means the click itself drops the caret where the user clicked. Focus matters: setting
   contentEditable alone leaves the host unfocused and the browser never runs the editing command, so
   every later keystroke is silently dropped (beforeinput/input never fire). */
addEventListener('click', function(){
  if (editing) return;
  editing = true;
  try { document.body.contentEditable = 'true'; document.body.focus() } catch (_) {}
}, true);
/* While editing, keep the deck's own document-level shortcuts from firing - but stop the event at
   BODY (bubble), not at window/capture: stopping it before it reaches the editable element kills
   Chromium's text insertion, which looked exactly like "clicking a slide cannot edit". */
function guardEditingKeys(){
  document.body.addEventListener('keydown', function(e){
    if (!editing) return;
    /* Stop the event at BODY (bubble), not at window/capture - and no Escape shortcut: the deck's own
       shortcuts must not fire while typing, but leaving edit mode is a click (see the blur handler). */
    e.stopPropagation()
  });
}
if (document.body) guardEditingKeys(); else addEventListener('DOMContentLoaded', guardEditingKeys);
/* Not editing: the deck editor does not respond to ANY of the deck's own keyboard shortcuts. runtime.js
   would page, jump to first/last, fullscreen, open its own presenter window, toggle notes/overview,
   cycle theme/animation and close overlays on these keys; inside the app the deck gets none of them -
   the editor's own controls are the only way to drive it. Modifier combos pass through so native
   copy/paste/select-all keep working. */
var FATIAO_DEAD_KEYS = {'ArrowRight':1,'ArrowLeft':1,'ArrowUp':1,'ArrowDown':1,' ':1,'Spacebar':1,'PageDown':1,'PageUp':1,'Home':1,'End':1,'Enter':1,'Backspace':1,'Escape':1,'f':1,'s':1,'n':1,'o':1,'t':1,'a':1,'r':1};
addEventListener('keydown', function(e){
  if (editing) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  var k = e.key;
  var lk = (typeof k === 'string' && k.length === 1) ? k.toLowerCase() : k;
  if (FATIAO_DEAD_KEYS[k] || FATIAO_DEAD_KEYS[lk]) { e.preventDefault(); e.stopImmediatePropagation() }
}, true);
/* Leaving edit mode without a key: Escape used to do this. When the editable area loses focus (the
   user clicked the app chrome or another panel) the deck leaves edit mode and snapshots, exactly as
   the Escape path did. Without it a live deck could only be left by switching pages. */
document.body.addEventListener('blur', function(){
  if (!editing) return;
  editing = false;
  try { document.body.contentEditable = 'false' } catch (_) {}
  sendContent(true);
  try { parent.postMessage({ __fatiaoEdit: false }, '*') } catch (_) {}
}, true);
})()</script>`

/** Insert the bridge before the deck's own scripts (they sit at the end of body). Any previous
 *  bridge is removed first: a snapshot saved from edit mode carries the old one. */
function injectDeckBridge(html: string): string {
  const clean = html.replace(/<script id="ft-deck-bridge">[\s\S]*?<\/script>/i, '')
  if (/<\/head>/i.test(clean)) return clean.replace(/<\/head>/i, DECK_BRIDGE_SCRIPT + '</head>')
  if (/<head[^>]*>/i.test(clean)) return clean.replace(/<head[^>]*>/i, (m) => m + DECK_BRIDGE_SCRIPT)
  if (/<script/i.test(clean)) return clean.replace(/<script/i, DECK_BRIDGE_SCRIPT + '<script')
  return DECK_BRIDGE_SCRIPT + clean
}

interface WebDeckEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent, kind?: DraftKind) => void
  locale: string
  /** Header row slot owned by ArtifactEditorShell (the row that carries the export icon). */
  toolbarHost?: HTMLElement | null
}

function isHtmlContent(c: ArtifactContent | null): c is HtmlContent {
  return c != null && c.type === 'html' && typeof (c as HtmlContent).html === 'string'
}

function thumbSrcDocFromPage(pageHtml: string, headHtml: string, canvasW: number, canvasH: number, thumbW: number): string {
  const scale = thumbW / canvasW
  const thumbChrome = `<style id="ft-webdeck-thumb-style">
html,body{margin:0!important;padding:0!important;overflow:hidden!important;width:${canvasW}px!important;height:${canvasH}px!important}
body{transform:scale(${scale});transform-origin:top left;width:${canvasW}px!important;height:${canvasH}px!important}
section,.slide,.deck{box-sizing:border-box!important;width:${canvasW}px!important;height:${canvasH}px!important;min-height:${canvasH}px!important;margin:0!important;overflow:hidden!important;opacity:1!important;transform:none!important;position:relative!important;inset:auto!important}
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

function buildStageSrcDocForPage(pageOuterHtml: string, headHtml: string, canvasW: number, canvasH: number): string {
  const d = new DOMParser().parseFromString(`<!DOCTYPE html><html><head>${headHtml}</head><body>${pageOuterHtml}</body></html>`, 'text/html')
  stripUnsafeOfficeHtml(d)
  stripScripts(d)
  // inject stage editor style (hide non-active not needed since single page)
  if (!d.getElementById('ft-webdeck-stage-style')) {
    const st = d.createElement('style')
    st.id = 'ft-webdeck-stage-style'
    // A deck stylesheet hides .slide (opacity:0, only .is-active visible) and positions it
    // absolutely. For a one-page canvas that leaves the stage blank, so force the single
    // page visible, sized to the canvas and in flow.
    // NO background here: an injected `html,body{background:var(--bg,#fff)!important}` overrode the
    // deck's own `body{background:...}` whenever the deck names its tokens something else (measured:
    // a deck with --ink/--ink2 kept its dark page in the PDF and lost it in the stage). The host
    // canvas behind this iframe is white, which is the fallback for fragments that paint nothing.
    st.textContent = 'html,body{margin:0!important;padding:0!important;overflow:hidden!important}'
      + `section,.slide{box-sizing:border-box!important;width:${canvasW}px!important;height:${canvasH}px!important;min-height:${canvasH}px!important;margin:0!important;overflow:hidden!important;opacity:1!important;transform:none!important;position:relative!important;inset:auto!important;top:auto!important;left:auto!important;pointer-events:auto!important}`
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

export default function WebDeckEditor({ draft, setDraft, locale, toolbarHost }: WebDeckEditorProps): JSX.Element {
  const liveHtml = isHtmlContent(draft) ? draft.html : ''
  const isLive = isLiveDeckHtml(liveHtml)
  const canvas = useMemo(() => detectCanvas(liveHtml), [liveHtml])
  const [narrow, setNarrow] = useState(false)
  const thumbW = narrow ? THUMB_W_NARROW : THUMB_W
  const thumbH = Math.round((thumbW * canvas.h) / canvas.w)
  const pages: HtmlPage[] = splitHtmlPages(liveHtml)
  const n = pages.length
  const [selectedIndex, setSelectedIndex] = useState(0)
  const safeIdx = Math.min(selectedIndex, Math.max(0, n - 1))
  const [stageScale, setStageScale] = useState(1)
  const [stageKey, setStageKey] = useState(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [liveBlobUrl, setLiveBlobUrl] = useState<string | null>(null)

  const stageRef = useRef<HTMLIFrameElement | null>(null)
  const stageHostRef = useRef<HTMLDivElement | null>(null)
  const commitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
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
  const isLiveRef = useRef(isLive)

  useEffect(() => { selectedIndexRef.current = selectedIndex }, [selectedIndex])
  useEffect(() => { setDraftRef.current = setDraft }, [setDraft])
  useEffect(() => { liveHtmlRef.current = liveHtml; pagesRef.current = pages }, [liveHtml, pages])
  useEffect(() => { isLiveRef.current = isLive }, [isLive])

  useEffect(() => {
    if (n > 0 && selectedIndex >= n) setSelectedIndex(Math.max(0, n - 1))
  }, [n, selectedIndex])

  useEffect(() => {
    if (!isLive) {
      setLiveBlobUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return null })
      return
    }
    const blob = new Blob([injectDeckBridge(liveHtml)], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    setLiveBlobUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return url })
    return () => URL.revokeObjectURL(url)
  }, [isLive, liveHtml])

  // Slide + edit messages from the live deck. The deck runs in an opaque origin,
  // so e.source must be checked; the origin itself cannot be inspected.
  useEffect(() => {
    if (!isLive) return
    const onMessage = (e: MessageEvent) => {
      const frame = stageRef.current
      if (!frame || e.source !== frame.contentWindow) return
      const d = e.data as { __fatiaoDeck?: unknown; __fatiaoContent?: unknown; __fatiaoEditEnd?: unknown; __fatiaoEdit?: unknown } | null
      if (!d) return
      if (typeof d.__fatiaoDeck === 'number') {
        const next = d.__fatiaoDeck
        if (next >= 0 && next < pagesRef.current.length) setSelectedIndex((prev) => (prev === next ? prev : next))
      }
      // The deck asked to leave edit mode (Escape inside the slide). The bridge only snapshots when
      // IT sees editing go true → false, so the request has to be answered - otherwise Escape did
      // nothing and the edits were never persisted.
      if (d.__fatiaoEdit === false) {
        try { frame.contentWindow?.postMessage({ __fatiaoEdit: false }, '*') } catch { /* frame gone */ }
      }
      // Snapshot from the bridge (left edit mode, or a style-only snapshot): persist it.
      if (typeof d.__fatiaoContent === 'string' && d.__fatiaoContent.length > 0) {
        setDraftRef.current({ type: 'html', html: d.__fatiaoContent }, 'text')
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [isLive])

  // A 184px filmstrip inside a ~197px panel leaves the stage 32px (measured live in a 900px window),
  // so below this width the strip collapses and the toolbar arrows take over paging.
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const m = () => setNarrow(el.clientWidth > 0 && el.clientWidth < 460)
    m()
    const ro = new ResizeObserver(m)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const host = stageHostRef.current
    if (!host) return
    const measure = () => {
      // clientWidth/clientHeight INCLUDE the host padding (16px each side). Using them raw made
      // the scaled stage 32px wider/taller than the content box - measured in a headless render:
      // scrollWidth 624 vs clientWidth 592, so the slide's right edge was clipped and the panel
      // showed scrollbars on both axes.
      const cs = getComputedStyle(host)
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
      const w = Math.max(1, host.clientWidth - padX)
      const h = Math.max(1, host.clientHeight - padY)
      // Never leave a stale scale: a collapsed panel reports a 0px content box, and guarding with
      // `if (w > 0)` kept the previous scale (1) so the deck rendered at full canvas size inside a
      // 32px column — measured live: clientW 32, scrollW 572, overflow on both axes.
      setStageScale(Math.min(w / canvas.w, h / canvas.h, 1))
      if (w > 0) void 0
      else if (w > 0) setStageScale(Math.min(w / canvas.w, 1))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(host)
    return () => ro.disconnect()
  }, [canvas.w, canvas.h])

  // flush pending edit on blur/hidden/unmount (no remount on edit pattern)
  const clearCommitTimer = useCallback(() => {
    if (commitTimerRef.current) { clearTimeout(commitTimerRef.current); commitTimerRef.current = null }
  }, [])
  const flushPendingEdit = useCallback(() => {
    clearCommitTimer()
    if (!editingRef.current || !dirtyRef.current) return
    commitRef.current('text')
  }, [clearCommitTimer])

  /**
   * Drop every trace of an in-flight static edit before a structural change.
   * `frozenSrcDocRef` alone is not enough: the render pass re-freezes from
   * `renderedSrcDocRef` whenever `editingRef` is still true, so a page delete left the stage
   * showing the removed page and thumbnail clicks stopped switching (reported live).
   */
  const resetStageEdit = useCallback(() => {
    editingRef.current = false
    dirtyRef.current = false
    frozenSrcDocRef.current = null
    renderedSrcDocRef.current = ''
    commitRef.current = () => {}
    clearCommitTimer()
  }, [clearCommitTimer])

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
  const liveStageSrcDoc = buildStageSrcDocForPage(curPageHtml, headHtml, canvas.w, canvas.h)
  if (editingRef.current && frozenSrcDocRef.current === null) {
    frozenSrcDocRef.current = renderedSrcDocRef.current || liveStageSrcDoc
  }
  const stageSrcDoc = frozenSrcDocRef.current !== null ? frozenSrcDocRef.current : liveStageSrcDoc
  if (frozenSrcDocRef.current !== null) renderedSrcDocRef.current = frozenSrcDocRef.current
  else renderedSrcDocRef.current = stageSrcDoc

  const handleStageLoad = useCallback(() => {
    const iframe = stageRef.current
    if (!iframe) return
    // LIVE decks run cross-origin (opaque sandbox) on purpose: there is nothing to strip and no
    // contentDocument to reach; sync travels over the bridge injected into the blob. After a
    // snapshot save the blob reloads at page 1, so re-post the page the viewer is on.
    if (isLiveRef.current) {
      try { iframe.contentWindow?.postMessage({ __fatiaoGoto: selectedIndexRef.current }, '*') } catch { /* frame gone */ }
      return
    }
    const doc = iframe.contentDocument
    if (!doc) return
    stripScripts(doc)
    stripUnsafeOfficeHtml(doc)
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
        // In-place: rebuilding the whole body would drop a live deck's `.deck` wrapper and its
        // inlined runtime <script>, and the deck would silently degrade to the static fallback.
        const newHtml = replacePageInPlace(liveHtmlRef.current, selectedIndexRef.current, outer)
        dirtyRef.current = false
        // keep freeze until commit acknowledged via draft change
        setDraftRef.current({ type: 'html', html: newHtml }, kind)
      }
      commitRef.current = commit
      const onInput = () => {
        dirtyRef.current = true
        // Committing per keystroke re-rendered the filmstrip (and the artifact shell) once per
        // character, which read as a flicker while typing. Persist when typing pauses; blur
        // and structural changes flush first.
        clearCommitTimer()
        commitTimerRef.current = setTimeout(() => { commitTimerRef.current = null; commit('text') }, 500)
      }
      const onBlur = () => {
        el.removeEventListener('blur', onBlur)
        el.removeEventListener('input', onInput)
        el.contentEditable = 'false'
        el.removeAttribute('contenteditable')
        editingRef.current = false
        commitRef.current = () => {}
        clearCommitTimer()
        commit('text')
      }
      el.addEventListener('blur', onBlur)
      el.addEventListener('input', onInput)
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
    resetStageEdit()
    setSelectedIndex(i)
    if (isLiveRef.current) {
      const win = stageRef.current?.contentWindow
      try { win?.postMessage({ __fatiaoEdit: false }, '*') } catch { /* frame gone */ }
      try { win?.postMessage({ __fatiaoGoto: i }, '*') } catch { /* frame gone */ }
    }
  }

  const deletePageAt = (idx: number) => {
    if (n <= 1) return
    flushPendingEdit()
    resetStageEdit()
    // In-place removal: rebuilding the document would drop a live deck's runtime and .deck wrapper.
    const newHtml = removePageInPlace(liveHtml, idx)
    setDraftRef.current({ type: 'html', html: newHtml }, 'structural')
    setSelectedIndex(Math.max(0, Math.min(idx, n - 2)))
  }

  const handleMove = (from: number, to: number) => {
    const newHtml = movePageInPlace(liveHtml, from, to)
    if (newHtml === liveHtml) return
    flushPendingEdit()
    resetStageEdit()
    setDraftRef.current({ type: 'html', html: newHtml }, 'structural')
    setSelectedIndex(to)
  }

  return (
    <div className="ft-webdeck-editor" ref={rootRef} style={{ display: 'flex', height: '100%' }}>
      <div className="ft-webdeck-filmstrip" role="list" aria-label="Pages" tabIndex={0} style={{ width: thumbW + 48, display: 'flex', alignItems: 'center', overflowY: 'auto', overflowX: 'hidden', borderRight: '1px solid #eee', padding: 8, flexDirection: 'column', gap: 8 }}>
        {pages.map((p, i) => (
          <div
            key={p.id}
            role="listitem"
            aria-current={i === safeIdx}
            draggable
            onDragStart={() => { dragFromRef.current = i }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => { const from = dragFromRef.current; dragFromRef.current = null; if (from != null && from !== i) handleMove(from, i) }}
            onDragEnd={() => { dragFromRef.current = null }}
            onClick={() => selectPage(i)}
            style={{ boxSizing: 'border-box', width: thumbW + 10, border: i === safeIdx ? '2px solid #1677ff' : '1px solid #ddd', borderRadius: 6, padding: 3, cursor: 'pointer', background: i === safeIdx ? '#e6f4ff' : '#fff' }}
            title={p.title || `Page ${i + 1}`}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 4 }}>
              <span style={{ fontSize: 11, color: '#666', flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {i + 1}. {p.title || (locale === 'zh' ? `第 ${i + 1} 页` : `Page ${i + 1}`)}
              </span>
              {n > 1 && (
                <button
                  type="button"
                  title={locale === 'zh' ? '删除此页' : 'Delete this page'}
                  aria-label={locale === 'zh' ? '删除此页' : 'Delete this page'}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => { e.stopPropagation(); deletePageAt(i) }}
                  style={{ border: 0, background: 'transparent', cursor: 'pointer', color: '#999', fontSize: 12, lineHeight: 1, padding: '2px 4px' }}
                >×</button>
              )}
            </div>
            <div style={{ width: thumbW, height: thumbH, overflow: 'hidden', borderRadius: 4, background: '#fff' }}>
              <iframe
                sandbox=""
                srcDoc={thumbSrcDocFromPage(p.outerHtml, headHtml, canvas.w, canvas.h, thumbW)}
                title={`Page ${i + 1}`}
                width={thumbW}
                height={thumbH}
                style={{ width: thumbW, height: thumbH, border: 0, pointerEvents: 'none', display: 'block' }}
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
          const isZh = locale === 'zh'
          // Live decks are cross-origin: commands travel over the bridge instead of execCommand
          // on a contentDocument we cannot touch.
          const stageCmd = (cmd: string, value?: unknown) => {
            try { stageRef.current?.contentWindow?.postMessage({ __fatiaoCmd: cmd, value }, '*') } catch { /* frame gone */ }
          }
          const runCmd = (cmd: string, value?: string) => {
            if (isLiveRef.current) { stageRef.current?.focus(); stageCmd(cmd, value) } else execOnStage(cmd, value)
          }
          const tBtn = (label: string, title: string, onClick: () => void, active?: boolean): JSX.Element => (
            <button type="button" className="ft-word-toolbar-btn" title={title} aria-label={title} aria-pressed={active} onMouseDown={(e) => e.preventDefault()} onClick={onClick} style={active ? { background: '#111827', color: '#fff' } : undefined}>{label}</button>
          )
          const FONT_SIZES = [14, 18, 24, 32, 40, 48, 56, 72]
          const FONT_FAMILIES: Array<{ label: string; value: string }> = [
            { label: isZh ? '默认字体' : 'Default', value: '' },
            { label: '微软雅黑', value: "'Microsoft YaHei', sans-serif" },
            { label: '宋体', value: 'SimSun, serif' },
            { label: '黑体', value: 'SimHei, sans-serif' },
            { label: '楷体', value: 'KaiTi, serif' },
            { label: 'Arial', value: 'Arial, sans-serif' },
            { label: 'Times New Roman', value: "'Times New Roman', serif" },
            { label: 'Georgia', value: 'Georgia, serif' },
            { label: 'Courier New', value: "'Courier New', monospace" },
          ]
          /** Word-ish palette: the standard Office grid, so the picker is a colour list rather
           *  than a wheel. */
          const COLOR_PRESETS = [{
            label: isZh ? '标准颜色' : 'Standard colours',
            colors: [
              '#000000', '#434343', '#666666', '#999999', '#b7b7b7', '#d9d9d9', '#efefef', '#ffffff',
              '#980000', '#ff0000', '#ff9900', '#ffff00', '#00ff00', '#00ffff', '#4a86e8', '#0000ff',
              '#9900ff', '#ff00ff', '#e6b8af', '#f4cccc', '#fce5cd', '#fff2cc', '#d9ead3', '#c9daf8',
              '#1c4587', '#0b5394', '#38761d', '#bf9000', '#b45f06', '#a61c00', '#85200c', '#38761d',
            ],
          }]
          /** Font size / colour. Live decks go through the bridge (cross-origin); the static path
           *  edits the same-origin document and then persists through the page-commit path. */
          const runStyle = (style: Record<string, string>) => {
            if (isLiveRef.current) {
              stageRef.current?.focus()
              stageCmd('styleRuns', style)
              try { stageRef.current?.contentWindow?.postMessage({ __fatiaoSnapshot: true }, '*') } catch { /* frame gone */ }
              return
            }
            const doc = stageRef.current?.contentDocument
            if (!doc) return
            const sel = doc.getSelection()
            if (!sel || sel.rangeCount === 0) return
            const range = sel.getRangeAt(0)
            if (range.collapsed) return
            const span = doc.createElement('span')
            for (const [k, v] of Object.entries(style)) (span.style as unknown as Record<string, string>)[k] = v
            try { range.surroundContents(span) } catch { const frag = range.extractContents(); span.appendChild(frag); range.insertNode(span) }
            const outer = persistEditedPageFromDoc(doc)
            setDraftRef.current({ type: 'html', html: replacePageInPlace(liveHtmlRef.current, selectedIndexRef.current, outer) }, 'text')
          }
          const toolbarEl = (
            <div className="ft-word-toolbar" role="toolbar" aria-label={isZh ? '格式工具栏' : 'Formatting toolbar'}>
              {tBtn('H1', 'H1', () => runCmd('formatBlock', '<h1>'))}
              {tBtn('H2', 'H2', () => runCmd('formatBlock', '<h2>'))}
              <span className="ft-word-toolbar-sep" />
              {tBtn('B', isZh ? '加粗' : 'Bold', () => runCmd('bold'))}
              {tBtn('I', isZh ? '斜体' : 'Italic', () => runCmd('italic'))}
              <span className="ft-word-toolbar-sep" />
              {tBtn('•', isZh ? '无序列表' : 'Bullet list', () => runCmd('insertUnorderedList'))}
              {tBtn('1.', isZh ? '有序列表' : 'Numbered list', () => runCmd('insertOrderedList'))}
              <span className="ft-word-toolbar-sep" />
              <select
                className="ft-word-toolbar-select"
                title={isZh ? '字体' : 'Font'}
                aria-label={isZh ? '字体' : 'Font'}
                value=""
                style={{ maxWidth: 110 }}
                onChange={(e) => { if (e.target.value) runStyle({ fontFamily: e.target.value }) }}
              >
                {FONT_FAMILIES.map((ff) => <option key={ff.label} value={ff.value}>{ff.label}</option>)}
              </select>
              <select
                className="ft-word-toolbar-select"
                title={isZh ? '字号' : 'Font size'}
                aria-label={isZh ? '字号' : 'Font size'}
                value=""
                onChange={(e) => { if (e.target.value) runStyle({ fontSize: `${e.target.value}px` }) }}
              >
                <option value="">{isZh ? '字号' : 'Size'}</option>
                {FONT_SIZES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
              <ColorPicker
                size="small"
                presets={COLOR_PRESETS}
                disabledAlpha
                onChangeComplete={(c) => runStyle({ color: c.toHexString() })}
              >
                <button
                  type="button"
                  className="ft-word-toolbar-btn"
                  title={isZh ? '文字颜色' : 'Text colour'}
                  aria-label={isZh ? '文字颜色' : 'Text colour'}
                  onMouseDown={(e) => e.preventDefault()}
                  style={{ fontWeight: 700, borderBottom: '3px solid #c00', lineHeight: '14px' }}
                >A</button>
              </ColorPicker>
            </div>
          )
          // The toolbar belongs on the header row next to the export icon when the shell
          // provides a slot; otherwise it falls back to its own row above the canvas.
          return toolbarHost ? createPortal(toolbarEl, toolbarHost) : toolbarEl
        })()}
        <div ref={stageHostRef} style={{ flex: 1, minHeight: 0, display: 'flex', justifyContent: 'center', alignItems: 'center', overflow: 'auto', background: '#f5f5f5', padding: 16, position: 'relative' }}>
          <div style={{ position: 'relative', width: canvas.w * stageScale, height: canvas.h * stageScale, flexShrink: 0, background: '#fff', boxShadow: '0 2px 8px rgba(0,0,0,0.12)' }}>
            {isLive ? (
              <iframe
                key="live-deck"
                ref={stageRef}
                sandbox={LIVE_SANDBOX}
                src={liveBlobUrl ?? undefined}
                title="Live deck"
                onLoad={handleStageLoad}
                style={{ width: canvas.w, height: canvas.h, transform: `scale(${stageScale})`, transformOrigin: 'top left', border: 0, position: 'absolute', top: 0, left: 0, background: '#fff' }}
              />
            ) : (
              <iframe
                key={`${safeIdx}-${stageKey}`}
                ref={stageRef}
                sandbox="allow-same-origin"
                srcDoc={stageSrcDoc}
                title="Page stage"
                onLoad={handleStageLoad}
                style={{ width: canvas.w, height: canvas.h, transform: `scale(${stageScale})`, transformOrigin: 'top left', border: 0, position: 'absolute', top: 0, left: 0, background: '#fff' }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
