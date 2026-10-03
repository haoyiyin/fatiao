/**
 * htmlPages — pure functions for paginated HTML (WebDeckEditor)
 * Pagination = explicit marker only:
 *   section[data-page]  OR  section.page  OR  section.slide  → 1 page each
 * No marker → whole document = 1 page.
 * No regex OOXML; jszip parse is in main; here only DOM.
 */

import { getDeckDoc } from './deckHtml'

export interface HtmlPage {
  id: string
  index: number
  outerHtml: string
  title: string
  /** Parsed section backing `outerHtml` (absent for the whole-body single-page shape). O(1) thumbnails. */
  element?: Element | null
}

function safeParse(html: string): Document | null {
  try {
    return new DOMParser().parseFromString(html, 'text/html')
  } catch {
    return null
  }
}

/** Read-only parse: shares deckHtml's one memoized document for the whole open. */
function readDoc(html: string): Document | null {
  const doc = getDeckDoc(html)
  // deckHtml.safeParse can fall back to an XML document (no body); page splitting needs a body.
  if (doc && doc.body) return doc
  return safeParse(html)
}

function isPageSection(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'section') return false
  if (el.hasAttribute('data-page')) return true
  if (el.classList.contains('page')) return true
  if (el.classList.contains('slide')) return true
  return false
}

function extractTitleFromSection(section: Element): string {
  const h = section.querySelector('h1,h2,h3,h4')
  if (h && h.textContent) {
    const t = h.textContent.trim()
    if (t) return t.slice(0, 80)
  }
  const text = (section.textContent ?? '').trim().replace(/\s+/g, ' ')
  if (!text) return ''
  return text.slice(0, 40)
}

function pageIdOf(el: Element, index: number): string {
  const explicit = el.getAttribute('id')
  if (explicit) return explicit
  const dp = el.getAttribute('data-page')
  if (dp) return `page-${dp}`
  return `page-${index}`
}

export function extractPageTitle(outerHtml: string): string {
  const doc = safeParse(outerHtml)
  if (!doc) return ''
  const el = doc.body.firstElementChild as Element | null
  if (!el) {
    const t = (doc.body.textContent ?? '').trim().replace(/\s+/g, ' ')
    return t.slice(0, 40)
  }
  return extractTitleFromSection(el)
}

export function splitHtmlPages(html: string): HtmlPage[] {
  if (!html || !html.trim()) {
    return [{ id: 'page-0', index: 0, outerHtml: '', title: '' }]
  }
  const doc = readDoc(html)
  if (!doc) return [{ id: 'page-0', index: 0, outerHtml: html, title: extractPageTitle(html) }]
  const sections = Array.from(doc.body.querySelectorAll('section')).filter(isPageSection)
  if (sections.length === 0) {
    const bodyInner = doc.body.innerHTML
    // whole document = 1 page; preserve whatever is in body (or full html if body empty)
    const outer = bodyInner.trim() ? bodyInner : html
    return [{ id: 'page-0', index: 0, outerHtml: outer, title: extractPageTitle(outer), element: null }]
  }
  return sections.map((el, i) => ({
    id: pageIdOf(el, i),
    index: i,
    outerHtml: el.outerHTML,
    title: extractTitleFromSection(el),
    element: el,
  }))
}

function serializeDoc(doc: Document): string {
  const dt = doc.doctype
  let doctype = '<!DOCTYPE html>'
  if (dt) {
    const pub = dt.publicId ? ` PUBLIC "${dt.publicId}"` : ''
    const sys = dt.systemId ? ` "${dt.systemId}"` : ''
    doctype = `<!DOCTYPE ${dt.name}${pub}${sys}>`
  }
  return `${doctype}\n${doc.documentElement.outerHTML}`
}

export function rebuildHtml(originalHtml: string, pages: HtmlPage[]): string {
  // keep head from original; body becomes pages in order
  if (!originalHtml || !originalHtml.trim()) {
    if (pages.length === 0) return '<!DOCTYPE html><html><head></head><body></body></html>'
    return `<!DOCTYPE html><html><head></head><body>${pages.map((p) => p.outerHtml).join('\n')}</body></html>`
  }
  const doc = safeParse(originalHtml)
  if (!doc) {
    return `<!DOCTYPE html><html><head></head><body>${pages.map((p) => p.outerHtml).join('\n')}</body></html>`
  }
  // preserve head (clone outer so doctype stays)
  const headInner = doc.head ? doc.head.innerHTML : ''
  const bodyOfPages = pages.map((p) => p.outerHtml).join('\n')
  return `<!DOCTYPE html>\n<html><head>${headInner}</head><body>${bodyOfPages}</body></html>`
}

export function countPages(html: string): number {
  return splitHtmlPages(html).length
}

function cloneDoc(html: string): Document | null {
  return safeParse(html)
}

export function insertHtmlPage(html: string, index: number, opts?: { title?: string; bodyHtml?: string }): string {
  const pages = splitHtmlPages(html)
  // normalize index
  const at = Math.max(0, Math.min(index, pages.length))
  const title = opts?.title ?? `Page ${at + 1}`
  const body = opts?.bodyHtml ?? `<p>${title}</p>`
  const newId = `page-${Date.now().toString(36)}-${at}`
  // data-page is the canonical marker; add class page for robustness
  const outer = `<section data-page="${newId}" class="page"><h2>${title}</h2>${body}</section>`
  const newPage: HtmlPage = { id: newId, index: at, outerHtml: outer, title }
  const next = [...pages.slice(0, at), newPage, ...pages.slice(at)]
  // renumber indices
  next.forEach((p, i) => (p.index = i))
  // if original had no marker (single whole-doc page), rebuild will replace body with sections — that's correct per spec
  return rebuildHtml(html, next)
}

export function deleteHtmlPage(html: string, index: number): string {
  const pages = splitHtmlPages(html)
  if (pages.length <= 1) return html // keep at least 1
  if (index < 0 || index >= pages.length) return html
  const next = pages.filter((_, i) => i !== index)
  next.forEach((p, i) => (p.index = i))
  return rebuildHtml(html, next)
}

export function moveHtmlPage(html: string, from: number, to: number): string {
  const pages = splitHtmlPages(html)
  const n = pages.length
  if (from < 0 || from >= n || to < 0 || to >= n || from === to) return html
  const next = [...pages]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  next.forEach((p, i) => (p.index = i))
  return rebuildHtml(html, next)
}

/**
 * In-place page surgery (delete / move).
 *
 * rebuildHtml() keeps the `<head>` plus the page sections only, so it DROPS everything else
 * living in the body: a live deck's inlined runtime `<script>` and its `.deck` wrapper. A page
 * delete therefore used to kill the deck (no runtime, no wrapper, and the editor fell back to
 * the static path). These two functions touch only the section elements and leave the rest of
 * the document byte-identical.
 */
function pageSections(doc: Document): Element[] {
  return Array.from(doc.body.querySelectorAll('section')).filter(isPageSection)
}

/**
 * Replace ONE page's markup and leave every other byte of the document alone.
 *
 * rebuildHtml() rebuilds the whole body from the section list, so committing a text edit used to
 * drop a live deck's `.deck` wrapper (the 1920×1080 canvas) and its inlined runtime `<script>`.
 * The deck then rendered and exported through the static fallback path — an edited deck silently
 * became a plain document. removePageInPlace/movePageInPlace already avoid this for delete/move;
 * the edit-commit path was the one still calling rebuildHtml.
 *
 * Falls back to the old whole-body rebuild only when the document has no page marker at all —
 * there the single "page" IS the whole body, so rebuilding it is the correct behaviour.
 */
export function replacePageInPlace(html: string, index: number, outerHtml: string): string {
  const fragment = outerHtml.trim()
  if (!fragment) return html
  const doc = safeParse(html)
  if (!doc) return html
  const sections = pageSections(doc)
  // No page marker anywhere (a plain HTML page, where the whole body IS the single page): the
  // legacy whole-body rebuild is the correct behaviour, and there is no wrapper to preserve.
  if (sections.length === 0) {
    return rebuildHtml(html, [{ id: 'page-0', index: 0, outerHtml: fragment, title: extractPageTitle(fragment) }])
  }
  // The document DOES have a wrapper to preserve. The fragment must be a page section — that is
  // what persistEditedPageFromDoc returns for a deck (the stage holds exactly one section). If it
  // is not, fail closed: refusing the edit keeps the deck intact, whereas rebuilding would drop
  // its `.deck` canvas wrapper and inlined runtime <script>. Preferring the document's integrity
  // over one lost edit is the right trade for a SoR artifact.
  if (!/^<section[\s>]/i.test(fragment)) return html
  if (index < 0 || index >= sections.length) return html
  // String assign, not a second parse: linkedom — the selfcheck's DOM — parses a bare <section>
  // fragment into a nonsense tree (documentElement IS the section, with <head>/<body> nested
  // inside it), so unwrapping via body.firstElementChild drops the edit in tests while working in
  // a real browser. That divergence is exactly how this bug hid the first time.
  sections[index].outerHTML = fragment
  return serializeDoc(doc)
}

export function removePageInPlace(html: string, index: number): string {
  const doc = safeParse(html)
  if (!doc) return html
  const sections = pageSections(doc)
  if (sections.length <= 1 || index < 0 || index >= sections.length) return html
  sections[index].remove()
  return serializeDoc(doc)
}

export function movePageInPlace(html: string, from: number, to: number): string {
  const doc = safeParse(html)
  if (!doc) return html
  const sections = pageSections(doc)
  const n = sections.length
  if (from < 0 || from >= n || to < 0 || to >= n || from === to) return html
  const el = sections[from]
  const target = sections[to]
  const parent = target.parentElement
  if (!parent) return html
  el.remove()
  parent.insertBefore(el, from < to ? target.nextSibling : target)
  return serializeDoc(doc)
}

// re-export helper for WebDeckEditor thumbnail: head extraction
export function extractHeadInnerHtmlForPages(html: string): string {
  const doc = safeParse(html)
  if (!doc || !doc.head) return ''
  return doc.head.innerHTML
}
