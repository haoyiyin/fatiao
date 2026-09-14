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

// ── Exports ──

/** True if HTML has ≥1 `section.slide`. */
export function isHtmlDeck(html: string): boolean {
  const doc = safeParse(html)
  if (!doc) return false
  return doc.querySelectorAll('section.slide').length > 0
}

/** Number of `section.slide` elements. */
export function countSlides(html: string): number {
  const doc = safeParse(html)
  if (!doc) return 0
  return doc.querySelectorAll('section.slide').length
}

/** InnerHTML of &lt;head&gt; with &lt;script&gt; tags and &lt;meta http-equiv=refresh&gt; removed (styles/link kept). */
export function extractHeadInnerHtml(html: string): string {
  const doc = safeParse(html)
  if (!doc) return ''
  const head = doc.head
  if (!head) return ''
  // Clone so we don't mutate the original parse
  const clone = head.cloneNode(true) as HTMLHeadElement
  stripScripts(clone)
  // Drop client-side redirects — meta refresh can navigate the preview iframe.
  clone.querySelectorAll('meta').forEach((m) => {
    if ((m.getAttribute('http-equiv') ?? '').toLowerCase() === 'refresh') m.remove()
  })
  return clone.innerHTML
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
  const doc = safeParse(html)
  if (!doc) return ''

  const slides = doc.querySelectorAll('section.slide')
  if (index < 0 || index >= slides.length) return ''

  const section = slides[index].cloneNode(true) as HTMLElement
  // Defense-in-depth: strip scripts, on* attrs, javascript: hrefs, iframe/object, meta refresh.
  // Callers sandbox the iframe; this is an extra layer in the srcDoc itself.
  stripUnsafeOfficeHtml(section)
  const headHtml = extractHeadInnerHtml(html)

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
<head>${headHtml}${thumbChrome}</head>
<body>${section.outerHTML}</body>
</html>`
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
