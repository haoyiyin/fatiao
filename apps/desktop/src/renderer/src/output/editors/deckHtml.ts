/**
 * Pure HTML helpers for the fatiao presentation (slide-deck) editor.
 * These operate on full HTML strings (with optional DOCTYPE) in the renderer.
 * No UI — just data functions.
 */

// ── Parse helpers ──

function tryParse(html: string): Document | null {
  try {
    return new DOMParser().parseFromString(html, 'text/html')
  } catch {
    return null
  }
}

function tryParseXml(html: string): Document | null {
  try {
    return new DOMParser().parseFromString(html, 'application/xhtml+xml')
  } catch {
    return null
  }
}

function safeParse(html: string): Document | null {
  // Prefer text/html; fall back to xml mode if the result is a parsererror
  const doc = tryParse(html)
  if (doc && doc.querySelector('parsererror') == null) return doc
  const xmlDoc = tryParseXml(html)
  if (xmlDoc && xmlDoc.querySelector('parsererror') == null) return xmlDoc
  return null
}

// ── Parse cache ──
//
// Opening a deck used to parse the WHOLE document several times per render and then TWICE per
// filmstrip thumbnail (thumbSrcDocFromPage re-parsed the page, and a second parse was thrown away).
// A 40-slide deck = ~85 full parses before the first paint; the stage stayed blank long enough that
// it read as "the deck was never generated". Every read-only helper now shares one memoized parse.

const DOC_CACHE_MAX = 3
const docCache = new Map<string, Document | null>()

/** Memoized `safeParse`. Read-only callers share the document; NEVER mutate the result. */
export function getDeckDoc(html: string): Document | null {
  if (docCache.has(html)) {
    const hit = docCache.get(html) ?? null
    docCache.delete(html)
    docCache.set(html, hit) // refresh LRU position
    return hit
  }
  const doc = safeParse(html)
  docCache.set(html, doc)
  if (docCache.size > DOC_CACHE_MAX) {
    const oldest = docCache.keys().next().value
    if (oldest !== undefined) docCache.delete(oldest)
  }
  return doc
}

function headInnerHtmlOf(doc: Document): string {
  const head = doc.head
  if (!head) return ''
  // Clone so we don't mutate the shared parse
  const clone = head.cloneNode(true) as HTMLHeadElement
  stripScripts(clone)
  // Drop client-side redirects — meta refresh can navigate the preview iframe.
  clone.querySelectorAll('meta').forEach((m) => {
    if ((m.getAttribute('http-equiv') ?? '').toLowerCase() === 'refresh') m.remove()
  })
  return clone.innerHTML
}

// ── Prepared deck (parsed sections + head html + canvas), memoized on the html string ──

export interface DeckCanvas {
  w: number
  h: number
}

export interface PreparedDeck {
  doc: Document | null
  headHtml: string
  slides: Element[]
  canvas: DeckCanvas
}

const PREPARED_CACHE_MAX = 3
const preparedCache = new Map<string, PreparedDeck>()

/**
 * Parse `html` at most once and derive everything the editor needs (head, slides, canvas).
 * Per-slide srcdocs are then O(1) — no re-parse per thumbnail.
 */
export function prepareDeck(html: string): PreparedDeck {
  const hit = preparedCache.get(html)
  if (hit) {
    preparedCache.delete(html)
    preparedCache.set(html, hit) // refresh LRU position
    return hit
  }
  const doc = getDeckDoc(html)
  const prepared: PreparedDeck = {
    doc,
    headHtml: doc ? headInnerHtmlOf(doc) : '',
    slides: doc ? Array.from(doc.querySelectorAll('section.slide')) : [],
    canvas: detectCanvasIn(doc, html),
  }
  preparedCache.set(html, prepared)
  if (preparedCache.size > PREPARED_CACHE_MAX) {
    const oldest = preparedCache.keys().next().value
    if (oldest !== undefined) preparedCache.delete(oldest)
  }
  return prepared
}

/**
 * Design surface assumed by html-ppt / agent decks. Read from the DOM, not a text scan: the inlined
 * runtime.js documents `<div class="deck" data-w="1080" data-h="1440">` in a comment, and a text
 * scan once reported a 3:4 canvas for a 16:9 deck. Imported Office slides may still be 1280×720.
 */
function detectCanvasIn(doc: Document | null, html: string): DeckCanvas {
  try {
    if (doc) {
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
      // .deck stylesheet rule with literal px only (the default var(--deck-w,1920px) must not match).
      const css = Array.from(doc.querySelectorAll('style')).map((s) => s.textContent ?? '').join('\n')
      const rule = /(?:^|\})\s*\.deck\s*\{([^}]*)\}/.exec(css)
      if (rule) {
        const w = /width\s*:\s*(\d+)px/.exec(rule[1])
        const h = /height\s*:\s*(\d+)px/.exec(rule[1])
        if (w && h) return { w: Number(w[1]), h: Number(h[1]) }
      }
    }
    // Imported Office slides are authored inline at 1280x720 with no .deck wrapper.
    if (/width:\s*1280px/i.test(html) && /height:\s*720px/i.test(html) && !/width:\s*1920px/i.test(html)) {
      return { w: 1280, h: 720 }
    }
  } catch { /* fall through to the 16:9 default */ }
  return { w: DECK_DESIGN_W, h: DECK_DESIGN_H }
}

// ── Exports ──

/** True if HTML has ≥1 `section.slide`. */
export function isHtmlDeck(html: string): boolean {
  return prepareDeck(html).slides.length > 0
}

/** Number of `section.slide` elements. */
export function countSlides(html: string): number {
  return prepareDeck(html).slides.length
}

/** InnerHTML of &lt;head&gt; with &lt;script&gt; tags and &lt;meta http-equiv=refresh&gt; removed (styles/link kept). */
export function extractHeadInnerHtml(html: string): string {
  return prepareDeck(html).headHtml
}

/** Design surface assumed by html-ppt / agent decks. Imported Office slides may still be 1280×720 via inline styles. */
export const DECK_DESIGN_W = 1920
export const DECK_DESIGN_H = 1080

/**
 * Full `srcDoc` for a filmstrip thumbnail at `index` (0-based).
 *
 * Full DECK_DESIGN_W×DECK_DESIGN_H document (one section.slide).
 * Caller scales the **iframe element** with CSS `zoom` (affects layout size in
 * Chromium). Do NOT use transform:scale + overflow:hidden on a small frame —
 * that clips the pre-transform 1280×720 border box to the top-left only.
 *
 * Returns '' if index OOB or parse fails.
 */
export function buildSlideThumbSrcDoc(html: string, index: number): string {
  const prepared = prepareDeck(html)
  const section = prepared.slides[index]
  if (!section) return ''
  // Defense-in-depth: strip scripts, on* attrs, javascript: hrefs, iframe/object, meta refresh.
  // Callers sandbox the iframe; this is an extra layer in the srcDoc itself.
  const clone = section.cloneNode(true) as HTMLElement
  stripUnsafeOfficeHtml(clone)

  const designW = DECK_DESIGN_W
  const designH = DECK_DESIGN_H

  // Append last so it wins over deck styles. Scaling is on the iframe (parent CSS zoom).
  const thumbChrome = `<style id="ft-pres-thumb-style">
html,body{margin:0!important;padding:0!important;overflow:hidden!important;background:transparent!important}
html,body{width:${designW}px!important;height:${designH}px!important}
section.slide{
  box-sizing:border-box!important;
  width:${designW}px!important;height:${designH}px!important;
  max-width:${designW}px!important;max-height:${designH}px!important;
  margin:0!important;overflow:hidden!important;
}
</style>`

  return `<!DOCTYPE html>
<html>
<head>${prepared.headHtml}${thumbChrome}</head>
<body>${clone.outerHTML}</body>
</html>`
}

// ── Deck thumbnail srcDoc builders (moved here so they can be probed without React) ──

function deckThumbChrome(canvasW: number, canvasH: number, thumbW: number): string {
  const scale = thumbW / canvasW
  return `<style id="ft-webdeck-thumb-style">
html,body{margin:0!important;padding:0!important;overflow:hidden!important;width:${canvasW}px!important;height:${canvasH}px!important}
body{transform:scale(${scale});transform-origin:top left;width:${canvasW}px!important;height:${canvasH}px!important}
section,.slide,.deck{box-sizing:border-box!important;width:${canvasW}px!important;height:${canvasH}px!important;min-height:${canvasH}px!important;margin:0!important;overflow:hidden!important;opacity:1!important;transform:none!important;position:relative!important;inset:auto!important}
</style>`
}

function deckThumbShell(bodyHtml: string, headHtml: string, canvasW: number, canvasH: number, thumbW: number): string {
  return `<!DOCTYPE html>\n<html><head>${headHtml}${deckThumbChrome(canvasW, canvasH, thumbW)}</head><body>${bodyHtml}</body></html>`
}

/**
 * Thumbnail srcDoc from an already-parsed page section. O(1) — the section is cloned and sanitized,
 * never re-parsed. `headHtml` is the precomputed prepared-deck head.
 */
export function thumbSrcDocFromSection(
  section: Element,
  headHtml: string,
  canvasW: number,
  canvasH: number,
  thumbW: number,
): string {
  const clone = section.cloneNode(true) as HTMLElement
  stripUnsafeOfficeHtml(clone)
  return deckThumbShell(clone.outerHTML, headHtml, canvasW, canvasH, thumbW)
}

/** Fallback for the single "whole body is the page" shape, where there is no section element. */
export function thumbSrcDocFromPage(
  pageHtml: string,
  headHtml: string,
  canvasW: number,
  canvasH: number,
  thumbW: number,
): string {
  const d = new DOMParser().parseFromString(`<html><head></head><body>${pageHtml}</body></html>`, 'text/html')
  // strip scripts/unsafe from body content
  stripUnsafeOfficeHtml(d.body)
  stripScripts(d)
  return deckThumbShell(d.body.innerHTML, headHtml, canvasW, canvasH, thumbW)
}

/** Full stage srcDoc for one static page (sanitized, forced visible + canvas-sized). */
export function buildStageSrcDocForPage(pageOuterHtml: string, headHtml: string, canvasW: number, canvasH: number): string {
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

/** Persist HTML from a live iframe without mutating it (keeps contenteditable). */
export function persistHtmlFromLiveDoc(doc: Document): string {
  const clone = new DOMParser().parseFromString(serializeIframeDocument(doc), 'text/html')
  stripEditorChrome(clone)
  stripUnsafeOfficeHtml(clone)
  return serializeIframeDocument(clone)
}

/** Drop presentation-editor chrome before persist/export. Mutates doc. */
export function stripEditorChrome(doc: Document): void {
  doc.getElementById('ft-pres-editor-style')?.remove()
  doc.querySelectorAll('section.slide.ft-slide-active').forEach((s) => {
    s.classList.remove('ft-slide-active')
  })
  doc.querySelectorAll('[contenteditable]').forEach((node) => {
    node.removeAttribute('contenteditable')
  })
}

/**
 * Serialize an iframe `Document` back to a full HTML string (with DOCTYPE).
 * Intended for use with `iframe.contentDocument`.
 */
export function serializeIframeDocument(doc: Document): string {
  const dt = doc.doctype
  let doctype: string
  if (dt) {
    const pub = dt.publicId ? ` PUBLIC "${dt.publicId}"` : ''
    const sys = dt.systemId ? ` "${dt.systemId}"` : ''
    doctype = `<!DOCTYPE ${dt.name}${pub}${sys}>`
  } else {
    doctype = '<!DOCTYPE html>'
  }
  return `${doctype}\n${doc.documentElement.outerHTML}`
}

/**
 * Remove all `<script>` elements from `doc` (mutates in place).
 */
export function stripScripts(doc: Document | HTMLElement): void {
  const scripts = doc.querySelectorAll('script')
  for (const s of scripts) {
    s.remove()
  }
}

const DROP_TAGS = new Set(['script', 'noscript', 'iframe', 'object', 'embed', 'applet'])

function scrubUnsafeAttrs(el: Element): void {
  for (const a of Array.from(el.attributes)) {
    const name = a.name.toLowerCase()
    const val = (a.value ?? '').trim().toLowerCase()
    if (name.startsWith('on')) {
      el.removeAttribute(a.name)
      continue
    }
    if (
      (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action' || name === 'formaction') &&
      (val.startsWith('javascript:') || val.startsWith('data:text/html'))
    ) {
      el.removeAttribute(a.name)
    }
  }
}

/** Defense in depth before srcDoc. Mutates. Keeps style/table. */
export function stripUnsafeOfficeHtml(doc: Document | HTMLElement): void {
  const root: ParentNode = doc
  const walk = (node: ParentNode): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType !== 1) continue
      const el = child as Element
      const tag = el.tagName.toLowerCase()
      if (DROP_TAGS.has(tag)) {
        el.remove()
        continue
      }
      if (tag === 'meta' && (el.getAttribute('http-equiv') ?? '').toLowerCase() === 'refresh') {
        el.remove()
        continue
      }
      if (tag === 'link') {
        const rel = (el.getAttribute('rel') ?? '').toLowerCase()
        if (rel.includes('stylesheet') || rel.includes('preload') || rel.includes('modulepreload')) {
          el.remove()
          continue
        }
      }
      scrubUnsafeAttrs(el)
      walk(el)
    }
  }
  walk(root)
}

export function prepareOfficeHtmlSrcDoc(html: string): string {
  const d = new DOMParser().parseFromString(html, 'text/html')
  stripUnsafeOfficeHtml(d)
  return serializeIframeDocument(d)
}

// ── Self-check (runs only in dev, import.meta.env?.DEV) ──

export function _selfCheck(): boolean {
  const fixture = `<!DOCTYPE html>
<html>
<head>
  <style>section.slide{width:1920px;height:1080px}</style>
  <script>console.log('should be stripped')</script>
</head>
<body>
  <section class="slide"><div>S1</div></section>
  <section class="slide"><div>S2</div></section>
</body>
</html>`

  // isHtmlDeck
  if (!isHtmlDeck(fixture)) return false
  if (isHtmlDeck('<div>no slide</div>')) return false

  // countSlides
  if (countSlides(fixture) !== 2) return false
  if (countSlides('') !== 0) return false

  // extractHeadInnerHtml
  const head = extractHeadInnerHtml(fixture)
  if (head.includes('script')) return false
  if (!head.includes('section.slide')) return false

  // buildSlideThumbSrcDoc
  const thumb0 = buildSlideThumbSrcDoc(fixture, 0)
  if (!thumb0.includes('S1')) return false
  if (thumb0.includes('S2')) return false
  if (!thumb0.includes('<section class="slide"')) return false
  if (thumb0.includes('console.log')) return false
  if (!thumb0.includes('width:1920px!important')) return false

  const oob = buildSlideThumbSrcDoc(fixture, 99)
  if (oob !== '') return false

  const neg = buildSlideThumbSrcDoc(fixture, -1)
  if (neg !== '') return false

  // stripScripts (via a fresh parse)
  {
    const d = new DOMParser().parseFromString(
      '<html><head><script>a</script><style>b</style></head><body><script>c</script><p>x</p></body></html>',
      'text/html',
    )
    stripScripts(d)
    if (d.querySelector('script') != null) return false
    if (d.querySelector('style') == null) return false
    if (d.querySelector('p') == null) return false
  }

  // serializeIframeDocument
  {
    const d = new DOMParser().parseFromString(
      '<!DOCTYPE html><html><head></head><body><p>hi</p></body></html>',
      'text/html',
    )
    const s = serializeIframeDocument(d)
    if (!s.startsWith('<!DOCTYPE html>')) return false
    if (!s.includes('<p>hi</p>')) return false
  }

  // stripEditorChrome
  {
    const d = new DOMParser().parseFromString(
      '<!DOCTYPE html><html><head><style id="ft-pres-editor-style">x</style></head><body><section class="slide ft-slide-active" contenteditable="true">t</section></body></html>',
      'text/html',
    )
    stripEditorChrome(d)
    if (d.getElementById('ft-pres-editor-style')) return false
    if (d.querySelector('.ft-slide-active')) return false
    if (d.querySelector('[contenteditable]')) return false
  }

  // persist clone must not strip live contenteditable
  {
    const live = new DOMParser().parseFromString(
      '<!DOCTYPE html><html><body contenteditable="true"><p>hi</p></body></html>',
      'text/html',
    )
    const persisted = persistHtmlFromLiveDoc(live)
    if (live.body.getAttribute('contenteditable') !== 'true') return false
    if (persisted.includes('contenteditable')) return false
    if (!persisted.includes('<p>hi</p>')) return false
  }

  // stripUnsafeOfficeHtml
  {
    const d = new DOMParser().parseFromString(
      '<html><head><script type="importmap">{}</script><style>.x{}</style></head><body><table><tr><td onclick="x">a</td></tr></table><img src="x" onerror="y"><iframe></iframe></body></html>',
      'text/html',
    )
    stripUnsafeOfficeHtml(d)
    if (d.querySelector('script')) return false
    if (d.querySelector('iframe')) return false
    if (d.querySelector('[onclick],[onerror]')) return false
    if (!d.querySelector('style')) return false
    if (!d.querySelector('table')) return false
  }

  return true
}

// ── Chat-card thumbnail (Lane T1) ──

/** Escape a stylesheet so it cannot break out of the `<style>` we wrap it in. */
function escapeStyleText(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style')
}

/**
 * A page's own declared px size, read from its inline `style` (fallback: `width`/`height`
 * attributes). `null` when the page does not commit to a pixel box — the caller then
 * leaves the layout untouched. Only `width`/`height` proper match, not `max-width` etc.
 */
function declaredPagePx(el: Element, prop: 'width' | 'height'): number | null {
  const style = el.getAttribute('style') ?? ''
  const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([0-9]*\\.?[0-9]+)px`, 'i').exec(style)
  const raw = m ? m[1] : el.getAttribute(prop)
  if (raw == null) return null
  const v = Number.parseFloat(raw)
  return Number.isFinite(v) && v > 0 ? v : null
}

/**
 * Fixed design surface for a card thumbnail. Chromium crops the iframe to its element
 * box, which the card CSS sets to 16:9 — so a taller page shows only its top, and a
 * page that is exactly 16:9 shows whole. Deliberately NOT `DECK_DESIGN_W`: a 3:4 portrait
 * canvas must still be cropped to 16:9 rather than letterboxed.
 *
 * The card declares `container-type: inline-size` and scales this iframe with
 * `transform: scale(calc(100cqw / 1920px))`; nothing here may scale on its own.
 */
const CARD_THUMB_W = 1920
const CARD_THUMB_H = 1080

/**
 * Build the `srcDoc` for a chat artifact card's thumbnail: one fixed 1920x1080 design
 * surface showing a page's first screen.
 *
 * No "is this a presentation?" check — every HTML artifact takes this one path:
 *   - a page (`.slide` / `[data-page]`) → only the FIRST one, so a multi-page deck shows
 *     its cover and nothing else;
 *   - no page → the whole `<body>`, so a plain document still gets a thumbnail.
 *
 * The document is made self-contained-ish by inlining the deck's own `<style>` blocks and
 * adding `<base href="file:///">` so relative URLs still resolve; scripts never run
 * (`stripUnsafeOfficeHtml`) and the iframe is `sandbox=""` on top of that.
 *
 * A page that declares its own px box (a DeckModel from a `.pptx` import is 1280x720,
 * not 1920x1080) is contained on the surface: scale is `min(surface/page)` per axis,
 * derived from the page's OWN declared size — never a hardcoded ratio — so a 4:3 canvas
 * letterboxes and a 16:9 canvas fills. Pages with no declared px size (the HTML deck's
 * `inset:0` .slide) and pages that already measure 1920x1080 are emitted byte-for-byte
 * as before.
 *
 * Returns '' when there is nothing to show or the environment has no `DOMParser`; the
 * caller renders its skeleton in that case.
 */
export function buildHtmlCardThumbSrcDoc(html: string): string {
  if (!html || !html.trim()) return ''
  if (typeof DOMParser === 'undefined') return ''
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(html, 'text/html')
  } catch {
    return ''
  }
  try {
    stripUnsafeOfficeHtml(doc) // drops script/iframe/on*/javascript: and stylesheet <link>s
    stripScripts(doc)

    // First page, in document order; `is-active` wins when the runtime left one marked.
    const pages = Array.from(doc.querySelectorAll('section.slide, section[data-page]'))
    const active = pages.find((p) => p.classList.contains('is-active'))
    const page = active ?? pages[0] ?? null

    // Inherit the head of the sanitized doc, like the deck editor's headHtml: for an
    // assembled artifact the base/theme CSS lives in `<style>` blocks (scaffold.ts
    // inlines it), so this is what makes the card look like the slide. Stylesheet
    // `<link>`s were already dropped above — no network, and no broken relative refs.
    const headHtml = headInnerHtmlOf(doc)

    const surfaceRule =
      `html,body{margin:0!important;padding:0!important;overflow:hidden!important;` +
      `width:${CARD_THUMB_W}px!important;height:${CARD_THUMB_H}px!important}` +
      'img,video,svg,canvas{max-width:100%!important}'

    const bodyHtml = page ? (page as HTMLElement).outerHTML : doc.body.innerHTML
    if (!bodyHtml.trim()) return ''

    // Contain a self-sized page (a DeckModel's 1280x720 section) on the 1920x1080 surface.
    // The factor is measured from the page, so a 16:9 page fills and a 4:3 page letterboxes.
    // A 1920x1080 page — and every page with no declared px size — skips this and is
    // emitted exactly as before.
    const pageW = page ? declaredPagePx(page, 'width') : null
    const pageH = page ? declaredPagePx(page, 'height') : null
    let content = bodyHtml
    if (pageW != null && pageH != null && (pageW !== CARD_THUMB_W || pageH !== CARD_THUMB_H)) {
      const scale = Math.min(CARD_THUMB_W / pageW, CARD_THUMB_H / pageH)
      const left = (CARD_THUMB_W - pageW * scale) / 2
      const top = (CARD_THUMB_H - pageH * scale) / 2
      content =
        `<div id="ft-card-thumb-stage" style="position:absolute;left:0;top:0;` +
        `width:${CARD_THUMB_W}px;height:${CARD_THUMB_H}px;overflow:hidden">` +
        `<div id="ft-card-thumb-page" style="position:absolute;left:${left}px;top:${top}px;` +
        `width:${pageW}px;height:${pageH}px;transform:scale(${scale});transform-origin:0 0">` +
        bodyHtml +
        '</div></div>'
    }

    return (
      '<!DOCTYPE html>\n<html>\n<head>' +
      '<meta charset="utf-8">' +
      '<base href="file:///">' +
      headHtml +
      `<style id="ft-card-thumb-surface">${escapeStyleText(surfaceRule)}</style>` +
      '</head>\n<body>' +
      content +
      '</body>\n</html>'
    )
  } catch {
    return ''
  }
}

