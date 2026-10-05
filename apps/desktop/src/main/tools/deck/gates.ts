/**
 * Host deck gates (L1) — structure + computed-style checks, no Python, no external browser.
 *
 * Two layers:
 *  - PURE: `evaluateStatic(html)` parses the HTML string (H5 canvas shape, resource embedding,
 *    inlined images, animation tells, Q3 diversity, Q4 content). Testable with inline fixtures.
 *  - COMPUTED: `evaluateComputed(raw)` applies thresholds to the raw measurement the offscreen
 *    window produced (Q1 contrast, Q2 type scale, Q5-Q8 Chinese typography, render-derived
 *    overflow / blank bands / hollow cards).
 *
 * `runGates` ties them together: it always runs the static layer, then the offscreen layer when
 * Electron is available. When the engine is unavailable it returns the static findings plus
 * `degraded:true` and a reason instead of throwing — callers surface that and stop (G2).
 *
 * Scope note: only the rules named in docs/plans/slides-node-runtime.md §4 L1 are ported. The rest
 * of the Python `scripts/lint-deck.py` gate set stays the dev-only oracle (see the report).
 */
export type FindingSeverity = 'blocker' | 'major' | 'minor' | 'note'

export interface Finding {
  rule: string
  severity: FindingSeverity
  slide: number | null
  anchor: string
  description: string
  suggested_fix: string
  fix_class: string
}

export interface RenderMeasurement {
  page: number
  slideRect: { x: number; y: number; w: number; h: number }
  blocks: { sel: string; x: number; y: number; w: number; h: number; overflow: boolean }[]
  overflowBlocks: string[]
  occupancy: { blankBands: { top: number; bottom: number; height: number }[]; richness: number }
  fontsReady: boolean
}

export interface RawElement {
  sel: string
  tag: string
  classes: string[]
  text: string
  x: number
  y: number
  w: number
  h: number
  fontSize: number
  lineHeight: number | null
  letterSpacingEm: number | null
  fontFamily: string
  color: [number, number, number, number] | null
  bg: [number, number, number, number] | null
  bgGradient?: boolean
  hollow?: boolean
  textAutospace: string | null
  isHeading: boolean
  isCaption: boolean
  overflow: boolean
  overflowPx: number
  textLength?: number
  cjk?: boolean
  cjkAdjacent?: boolean
  cjkCount?: number
}

export interface RawPage {
  page: number
  family: string
  slideRect: { x: number; y: number; w: number; h: number }
  elements: RawElement[]
  overflowBlocks: string[]
  occupancy: { blankBands: { top: number; bottom: number; height: number }[]; richness: number }
  density: [number, number]
  fontsReady: boolean
}

export interface RawMeasurement {
  pages: RawPage[]
  deckSlides: number
  fontsReady: boolean
  canvas: { w: number; h: number }
}

export interface GatesResult {
  findings: Finding[]
  pages: RenderMeasurement[]
  degraded?: boolean
  reason?: string
}

// ── severity / fix metadata (mirrors lint-deck.py's SEVERITY / FIX_CLASS tables) ──

const SEVERITY: Record<string, FindingSeverity> = {
  H2: 'blocker',
  H5: 'blocker',
  Q1: 'major',
  Q2: 'major',
  Q3: 'major',
  Q4: 'major',
  Q5: 'major',
  Q6: 'major',
  Q7: 'major',
  Q8: 'major',
  R1: 'major',
  R2: 'minor',
  R3: 'minor',
}

const FIX_CLASS: Record<string, string> = {
  H2: 'assets',
  H5: 'structure',
  Q1: 'color',
  Q2: 'type',
  Q3: 'layout',
  Q4: 'content',
  Q5: 'typography',
  Q6: 'typography',
  Q7: 'typography',
  Q8: 'typography',
  R1: 'overflow',
  R2: 'layout',
  R3: 'layout',
}

function finding(
  rule: string,
  slide: number | null,
  anchor: string,
  description: string,
  suggested_fix: string,
): Finding {
  return {
    rule,
    severity: SEVERITY[rule] ?? 'major',
    slide,
    anchor,
    description,
    suggested_fix,
    fix_class: FIX_CLASS[rule] ?? 'layout',
  }
}

// ── HTML scanning helpers (dependency-free, mirrors rasterPdf's masking discipline) ──

const VOID_TAGS = new Set(['br', 'img', 'hr', 'meta', 'link', 'input', 'source', 'track', 'wbr', 'area', 'base', 'col', 'embed'])

interface TagTok {
  closing: boolean
  tag: string
  attrs: string
  start: number
  end: number
  selfClosing: boolean
  void: boolean
}

/** Blank style/script/comment bodies so markup-looking text inside them cannot be read as the deck. */
function maskNonMarkup(html: string): string {
  const blank = (s: string): string => s.replace(/[^\n]/g, ' ')
  return html
    .replace(/<style\b[\s\S]*?<\/style>/gi, blank)
    .replace(/<script\b[\s\S]*?<\/script>/gi, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
}

/** Keep tags, blank script/style bodies: used for the H2 resource scan. */
function maskBodiesOnly(html: string): string {
  return html
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, '$1$2')
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style>)/gi, '$1$2')
    .replace(/<!--[\s\S]*?-->/g, ' ')
}

function scanTags(src: string): TagTok[] {
  const re = /<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
  const out: TagTok[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    const tag = m[2].toLowerCase()
    out.push({
      closing: m[1] === '/',
      tag,
      attrs: m[3] ?? '',
      start: m.index,
      end: m.index + m[0].length,
      selfClosing: /\/\s*$/.test(m[3] ?? ''),
      void: VOID_TAGS.has(tag),
    })
  }
  return out
}

function classAttr(attrs: string): string {
  const m = /class\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : ''
}

function attrValue(attrs: string, name: string): string | null {
  const re = new RegExp(name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i')
  const m = re.exec(attrs)
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null
}

function classTokens(value: string | null | undefined): string[] {
  return (value ?? '').split(/\s+/).filter(Boolean)
}

interface SlidesStats {
  hasDeck: boolean
  directSlides: number
  totalSlides: number
  slidesWithPage: number
}

function deckSlideStats(html: string): SlidesStats {
  const tags = scanTags(maskNonMarkup(html))
  let hasDeck = false
  let directSlides = 0
  let totalSlides = 0
  let slidesWithPage = 0
  let deckElemDepth = -1
  let depth = 0
  for (const t of tags) {
    if (t.closing) {
      depth--
      if (deckElemDepth >= 0 && depth < deckElemDepth) deckElemDepth = -1
      continue
    }
    const cls = classAttr(t.attrs)
    if (deckElemDepth < 0 && t.tag === 'div' && /\bdeck\b/.test(cls)) {
      hasDeck = true
      deckElemDepth = depth
    }
    const isSlide = t.tag === 'section' && /\bslide\b/.test(cls)
    if (isSlide) {
      totalSlides++
      if (attrValue(t.attrs, 'data-page') !== null) slidesWithPage++
      if (deckElemDepth >= 0 && depth === deckElemDepth + 1) directSlides++
    }
    if (!t.void && !t.selfClosing) depth++
  }
  return { hasDeck, directSlides, totalSlides, slidesWithPage }
}

interface SlideChunk {
  html: string
  start: number
  end: number
  attrs: string
}

/** Top-level `section.slide` chunks (nested slides do not double-count). */
export function extractSlides(html: string): SlideChunk[] {
  const src = maskNonMarkup(html)
  const tags = scanTags(src)
  const found: SlideChunk[] = []
  for (let i = 0; i < tags.length; i++) {
    const t = tags[i]
    if (t.closing || t.tag !== 'section') continue
    if (!/\bslide\b/.test(classAttr(t.attrs))) continue
    let depth = 0
    let end = src.length
    for (let j = i; j < tags.length; j++) {
      const u = tags[j]
      if (u.tag !== 'section') continue
      if (u.closing) depth--
      else if (!u.selfClosing) depth++
      if (depth <= 0) {
        end = u.end
        break
      }
    }
    found.push({ html: html.slice(t.start, end), start: t.start, end, attrs: t.attrs })
  }
  const top = found.filter((s) => !found.some((p) => p !== s && s.start > p.start && s.start < p.end))
  return top
}

/** The raw `data-family` value ('' when the attribute is absent). */
function declaredFamily(slideHtml: string): string {
  const m = /data-family\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(slideHtml)
  return (m?.[1] ?? m?.[2] ?? '').trim()
}

function familyOf(slideHtml: string): string {
  const declared = declaredFamily(slideHtml)
  if (declared) return 'family:' + declared
  const toks = new Set<string>()
  const re = /class\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
  let cm: RegExpExecArray | null
  while ((cm = re.exec(slideHtml))) for (const t of classTokens(cm[1] ?? cm[2])) toks.add(t)
  return 'sig:' + [...toks].sort().join(',')
}

function slideHasClass(slideHtml: string, token: string): boolean {
  const re = /class\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(slideHtml))) {
    if (classTokens(m[1] ?? m[2]).includes(token)) return true
  }
  return false
}

function equalCardGrid(slideHtml: string): boolean {
  let hasGrid = false
  const re = /class\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(slideHtml))) {
    const toks = classTokens(m[1] ?? m[2])
    if (toks.includes('grid') && (toks.includes('g2') || toks.includes('g3') || toks.includes('g4'))) {
      hasGrid = true
      break
    }
  }
  if (!hasGrid) return false
  return /class\s*=\s*(?:"[^"]*\bcard\b[^"]*"|'[^']*\bcard\b[^']*')/i.test(slideHtml)
}

function staticDensity(slideHtml: string): [number, number] {
  const body = slideHtml.replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
  const blocks = (body.match(/<[a-zA-Z][\w:-]*/g) ?? []).length
  const runs = (body.match(/>[^<>]+</g) ?? []).length
  return [blocks, runs]
}

function visibleText(slideHtml: string): string {
  const s = slideHtml
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
  return s.replace(/\s+/g, ' ').trim()
}

// ── Q4 content lists (ported verbatim from lint-deck.py) ──

const AI_FILLER = ['赋能', '抓手', '闭环', '全方位', '颗粒度', '拉通', '势能', '组合拳', '底层逻辑', '顶层设计', '降本增效', '提质增效', '形成合力', '多点开花']
const SOURCE_HINT = /来源|source|出处|引用|样本|数据|n\s*=|据\s/
const FAKE_GROWTH = /(?:增长|提升|提高|上升|上涨|增加|下降|降低|减少|下跌|涨幅|增幅)[^。；;，,]{0,12}\d+\.\d+\s*%|\d+\.\d+\s*%[^。；;，,]{0,12}(?:的增长|的提升|的上升|的下降)/
const TOPIC_LABEL = /^(?:关于|有关).{1,24}$/

// ── static gates ──

export function evaluateStatic(html: string, blocks?: Record<string, string>): Finding[] {
  const out: Finding[] = []
  const masked = maskNonMarkup(html)

  // H5 — pages live in a `<div class="deck">` canvas, are its direct children, carry data-page.
  const stats = deckSlideStats(html)
  if (!stats.hasDeck) {
    out.push(finding('H5', null, 'document', 'the pages are not wrapped in a <div class="deck"> canvas', 'wrap every section.slide in one <div class="deck"> container'))
  } else {
    if (stats.totalSlides === 0) out.push(finding('H5', null, 'deck', 'the deck canvas holds no section.slide page', 'make each page a section.slide inside <div class="deck">'))
    if (stats.directSlides < stats.totalSlides) out.push(finding('H5', null, 'deck', `${stats.totalSlides - stats.directSlides} page(s) are nested, not direct children of the deck canvas`, 'keep every section.slide a direct child of <div class="deck">'))
    if (stats.slidesWithPage < stats.totalSlides) out.push(finding('H5', null, 'deck', `${stats.totalSlides - stats.slidesWithPage} page(s) miss the data-page attribute`, 'give every section.slide a data-page number'))
  }

  // H2 — the file must be self-contained: no external stylesheet/script, images inlined, no anim.
  const tagScan = maskBodiesOnly(html)
  if (/<link\b[^>]*rel\s*=\s*["']?stylesheet/i.test(tagScan)) {
    out.push(finding('H2', null, 'link stylesheet', 'an external <link rel="stylesheet"> is not inlined', 'inline the CSS into a <style> block (deck.scaffold does this)'))
  }
  if (/<script\b[^>]*\bsrc\s*=/i.test(tagScan)) {
    out.push(finding('H2', null, 'script src', 'an external <script src> is not inlined', 'inline the runtime into a <script> block (deck.scaffold does this)'))
  }
  if (/<canvas\b/i.test(tagScan)) {
    out.push(finding('H2', null, 'canvas', '<canvas> does not survive export', 'use inline SVG with real values instead'))
  }

  // Image references must be inlined, and stay under the per-image / total caps.
  let imageBytes = 0
  const dataBytes = (url: string): number => {
    const m = /^data:[^;,]*(?:;base64)?,(.*)$/s.exec(url)
    if (!m) return 0
    const payload = m[1] ?? ''
    return Math.floor(payload.length * 0.75)
  }
  const noteImage = (url: string, slide: number | null): void => {
    if (!url || url.startsWith('data:') || url === '' || url.startsWith('#')) {
      if (url.startsWith('data:')) {
        const b = dataBytes(url)
        imageBytes += b
        if (b > 4 * 1024 * 1024) out.push(finding('H2', slide, 'img', `an inlined image is ${(b / 1024 / 1024).toFixed(1)}MB (cap 4MB)`, 'downscale or drop the image'))
      }
      return
    }
    out.push(finding('H2', slide, 'img', `image reference "${url.slice(0, 60)}" is not inlined`, 'inline it as a data: URL (deck.scaffold inlines local images)'))
  }
  const slides = extractSlides(html)
  for (let i = 0; i < slides.length; i++) {
    const body = slides[i].html
    const imgRe = /<img\b[^>]*>/gi
    let im: RegExpExecArray | null
    while ((im = imgRe.exec(body))) {
      noteImage(attrValue(im[0], 'src') ?? '', i + 1)
      const ss = attrValue(im[0], 'srcset') ?? ''
      if (ss) {
        for (const part of ss.split(',')) {
          const u = part.trim().split(/\s+/)[0] ?? ''
          if (u) noteImage(u, i + 1)
        }
      }
    }
    const logoRe = /data-logo\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
    let lm: RegExpExecArray | null
    while ((lm = logoRe.exec(body))) noteImage(lm[1] ?? lm[2] ?? '', i + 1)
    const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\)/gi
    let um: RegExpExecArray | null
    while ((um = urlRe.exec(body))) {
      const u = (um[1] ?? um[2] ?? um[3] ?? '').trim()
      if (u && !u.startsWith('data:') && !u.startsWith('#')) noteImage(u, i + 1)
    }
    if (/\bdata-anim\b|class\s*=\s*["'][^"']*\banim-|style\s*=\s*["'][^"']*animation\s*:/i.test(body)) {
      out.push(finding('H2', i + 1, 'anim', 'an animation tell (data-anim / anim-* class / inline animation) will not export', 'remove the animation and design the slide in its end state'))
    }
  }
  if (imageBytes > 24 * 1024 * 1024) {
    out.push(finding('H2', null, 'images', `inlined images total ${(imageBytes / 1024 / 1024).toFixed(1)}MB (cap 24MB)`, 'drop or downscale images so the deck stays portable'))
  }

  // Q3 — diversity / density (decks of >= 3 pages).
  if (slides.length >= 3) {
    const fams = slides.map((s) => familyOf(s.html))
    const byFamily = new Map<string, number[]>()
    for (let i = 0; i < fams.length; i++) {
      const arr = byFamily.get(fams[i]) ?? []
      arr.push(i + 1)
      byFamily.set(fams[i], arr)
    }
    for (const [fam, pages] of byFamily) {
      if (pages.length > 1) {
        const label = fam.split(':').slice(1).join(':') || fam
        out.push(finding('Q3', pages[1], 'family', `pages ${pages.join(',')} share one layout family (${label})`, 'rotate layout families — one per page, no repeats'))
      }
    }
    for (let i = 1; i < fams.length; i++) {
      if (fams[i] === fams[i - 1]) {
        const label = fams[i].split(':').slice(1).join(':') || fams[i]
        out.push(finding('Q3', i + 1, 'family', `pages ${i} and ${i + 1} are adjacent twins (${label})`, 'make neighbouring pages use different families'))
      }
    }
    const grids = slides.map((s, i) => (equalCardGrid(s.html) ? i + 1 : 0)).filter((n) => n > 0)
    if (grids.length > 1) out.push(finding('Q3', grids[1], 'grid', `equal-card grid used on pages ${grids.join(',')} (budget 1)`, 'keep at most one equal-card grid in the deck'))
    const kickers = slides.map((s, i) => (slideHasClass(s.html, 'kicker') || slideHasClass(s.html, 'eyebrow') ? i + 1 : 0)).filter((n) => n > 0)
    if (kickers.length > 2) out.push(finding('Q3', kickers[2], 'kicker', `kicker/eyebrow on pages ${kickers.join(',')} (budget 2)`, 'cut kickers to at most two for the whole deck'))
    const density = slides.map((s) => staticDensity(s.html))
    for (let i = 1; i < density.length; i++) {
      if (density[i][0] === density[i - 1][0] && density[i][1] === density[i - 1][1]) {
        out.push(finding('Q3', i + 1, 'density', `pages ${i} and ${i + 1} have identical density (blocks=${density[i][0]}, runs=${density[i][1]})`, 'vary the rhythm between neighbouring pages'))
      }
    }
  }

  // Q3 catalog conformance — only when the caller supplied the block catalog. The
  // deck path passes `deck.blocks`' role map, so hand-written / unknown families
  // and a body block printed as the cover fail here instead of shipping.
  if (blocks && slides.length > 0) {
    const declared = slides.map((s) => declaredFamily(s.html))
    for (let i = 0; i < declared.length; i++) {
      const fam = declared[i]
      if (!fam) {
        out.push(
          finding('Q3', i + 1, 'family', `page ${i + 1} has no data-family (not a catalog block)`, 'pick a block from deck.blocks and land it with deck.addPage'),
        )
        continue
      }
      const role = blocks[fam]
      if (!role) {
        out.push(
          finding('Q3', i + 1, 'family', `page ${i + 1} uses "${fam}", which is not in the block catalog`, 'pick a real slug from deck.blocks — never invent one from memory'),
        )
        continue
      }
      if (i === 0 && role !== 'cover') {
        out.push(
          finding('Q3', 1, 'family', `page 1 must be a cover block, but "${fam}" is a ${role} block`, 'open with a cover block (deck.blocks { role: "cover" })'),
        )
      } else if (i > 0 && role === 'cover') {
        out.push(
          finding('Q3', i + 1, 'family', `page ${i + 1} reuses a cover block ("${fam}") mid-deck`, 'use a body block for interior pages'),
        )
      }
    }
  }

  // Q4 — content lint: filler words, unsourced decimal growth, topic-label titles.
  for (let i = 0; i < slides.length; i++) {
    const text = visibleText(slides[i].html)
    for (const word of AI_FILLER) {
      if (text.includes(word)) {
        out.push(finding('Q4', i + 1, word, `empty filler word "${word}"`, 'say the concrete claim instead of the filler phrase'))
      }
    }
    if (FAKE_GROWTH.test(text) && !SOURCE_HINT.test(text)) {
      out.push(finding('Q4', i + 1, 'precise percentage', 'a percentage with a decimal point but no source on the page', 'round the number or name the source'))
    }
    const titleRe = /<(h[1-4])\b[^>]*>([^<]{1,40})<\/\1>/gi
    let tm: RegExpExecArray | null
    while ((tm = titleRe.exec(slides[i].html))) {
      const title = (tm[2] ?? '').replace(/\s+/g, '')
      if (TOPIC_LABEL.test(title) || (/(介绍|概述|简介|说明)$/.test(title) && title.length <= 16)) {
        out.push(finding('Q4', i + 1, title, `the title "${title}" is a topic label`, 'write the claim the page makes instead of a topic label'))
      }
    }
  }

  return out
}

// ── computed gates ──

function contrast(a: [number, number, number, number], b: [number, number, number, number]): number {
  const lum = (c: [number, number, number, number]): number => {
    const ch = (x: number): number => {
      const v = x / 255
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2])
  }
  const l1 = lum(a)
  const l2 = lum(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

const CJK_FAMILIES = new Set(['noto sans sc', 'noto serif sc', 'noto sans cjk sc', 'noto serif cjk sc', 'source han sans sc', 'source han serif sc', 'source han sans tc', 'pingfang sc', 'pingfang tc', 'hiragino sans gb', 'hiragino sans tc', 'microsoft yahei', 'microsoft jhenghei', 'simsun', 'nsimsun', 'songti sc', 'heiti sc', 'stheiti', 'lihei pro', 'wenquanyi micro hei', 'sarasa gothic sc'])
const AUTOSPACE_OK = new Set(['normal', 'auto'])
const BODY_FLOOR = 16
const CAPTION_FLOOR = 12

function fontFamilies(stack: string): string[] {
  return stack
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, '').toLowerCase())
    .filter(Boolean)
}

export function evaluateComputed(raw: RawMeasurement): Finding[] {
  const out: Finding[] = []
  for (const page of raw.pages) {
    const seen = new Set<string>()
    for (const el of page.elements) {
      if (el.hollow) {
        out.push(finding('R3', page.page, el.sel, 'a card renders as an empty box (no text, no media)', 'fill the card or drop it'))
        continue
      }
      if (!el.text) continue
      // Q1 contrast (captions/chrome are exempt, like the Python gate).
      if (!el.isCaption && el.color && el.bg) {
        const ratio = contrast(el.color, el.bg)
        const floor = el.fontSize >= 32 ? 3 : 4.5
        if (ratio < floor) {
          const key = `Q1:${Math.round(ratio * 100)}`
          if (!seen.has(key)) {
            seen.add(key)
            out.push(finding('Q1', page.page, el.sel, `contrast ${ratio.toFixed(2)}:1 is below ${floor}:1 at ${el.fontSize}px`, 'raise the text/background contrast to at least 4.5:1 (3:1 at display sizes)'))
          }
        }
      }
      // Q2 type scale.
      if (el.isCaption) {
        if (el.fontSize > 0 && el.fontSize < CAPTION_FLOOR) {
          const key = `Q2c:${el.fontSize}`
          if (!seen.has(key)) {
            seen.add(key)
            out.push(finding('Q2', page.page, el.sel, `caption at ${el.fontSize}px is below the ${CAPTION_FLOOR}px floor`, 'raise caption text to at least 12px'))
          }
        }
      } else if (el.fontSize > 0 && el.fontSize < BODY_FLOOR) {
        const key = `Q2b:${el.fontSize}`
        if (!seen.has(key)) {
          seen.add(key)
          out.push(finding('Q2', page.page, el.sel, `body copy at ${el.fontSize}px is below the ${BODY_FLOOR}px floor`, 'raise body copy to at least 16px'))
        }
      }
      if (!el.cjk) continue
      // Q5-Q8 are scoped to body copy / titles; captions and chrome are exempt (lint-deck.py skips
      // captions for the whole Chinese-typography pass).
      if (el.isCaption) continue
      // Q5 Chinese body line-height.
      if (!el.isHeading && el.lineHeight != null && el.lineHeight < 1.5 - 1e-9) {
        const key = `Q5:${el.lineHeight}`
        if (!seen.has(key)) {
          seen.add(key)
          out.push(finding('Q5', page.page, el.sel, `Chinese body line-height ${el.lineHeight} is below 1.5`, 'set Chinese body line-height to at least 1.5'))
        }
      }
      // Q6 Chinese title tracking.
      if (el.isHeading && el.fontSize > 0 && el.fontSize < 48 && (el.cjkCount ?? 0) >= 2 && el.letterSpacingEm != null && el.letterSpacingEm < -1e-9) {
        const key = `Q6:${el.letterSpacingEm}`
        if (!seen.has(key)) {
          seen.add(key)
          out.push(finding('Q6', page.page, el.sel, `Chinese title tracked at ${el.letterSpacingEm}em (negative)`, 'reset Chinese title tracking to 0 and tighten Latin only'))
        }
      }
      // Q7 Chinese body stack.
      if (!el.isHeading) {
        const fams = fontFamilies(el.fontFamily)
        if (fams.length > 0 && !fams.some((f) => CJK_FAMILIES.has(f))) {
          const key = `Q7:${fams.join(',')}`
          if (!seen.has(key)) {
            seen.add(key)
            out.push(finding('Q7', page.page, el.sel, `body stack (${fams.slice(0, 3).join(', ')}) names no Chinese family`, "add 'Noto Sans SC' to the body font stack"))
          }
        }
      }
      // Q8 CJK/Latin autospace on display runs.
      if (el.fontSize > 28 && el.cjkAdjacent) {
        const ta = (el.textAutospace ?? '').trim().toLowerCase()
        if (!AUTOSPACE_OK.has(ta)) {
          const key = `Q8:${ta}`
          if (!seen.has(key)) {
            seen.add(key)
            out.push(finding('Q8', page.page, el.sel, `mixed CJK/Latin at ${el.fontSize}px without autospacing (${ta || 'not declared'})`, 'keep the design system text-autospace:normal on the mixed run'))
          }
        }
      }
    }
    // R1 — blocks overflowing the slide rect (clipped / cropped on export).
    if (page.overflowBlocks.length > 0) {
      out.push(finding('R1', page.page, page.overflowBlocks[0], `${page.overflowBlocks.length} block(s) overflow the slide canvas`, 'shrink or move the overflowing blocks inside the canvas'))
    }
    // R2 — large blank bands (a page with a big empty void reads as unfinished).
    for (const band of page.occupancy.blankBands) {
      if (band.height >= page.slideRect.h * 0.25) {
        out.push(finding('R2', page.page, `blank:${band.top}`, `a blank band of ${band.height}px sits between content`, 'fill the band or rebalance the page'))
        break
      }
    }
  }
  return out
}

export function toRenderMeasurement(page: RawPage): RenderMeasurement {
  return {
    page: page.page,
    slideRect: page.slideRect,
    blocks: page.elements.map((e) => ({ sel: e.sel, x: e.x, y: e.y, w: e.w, h: e.h, overflow: e.overflow })),
    overflowBlocks: page.overflowBlocks,
    occupancy: page.occupancy,
    fontsReady: page.fontsReady,
  }
}

/** Structural-only findings on an HTML string (no browser). Exposed for the selfcheck. */
export function evaluateStaticOnly(html: string): Finding[] {
  return evaluateStatic(html)
}

/**
 * Full gate run. Static layer always runs; the offscreen layer runs when Electron is available.
 * Never throws: on an unavailable engine it returns static findings + `degraded:true`.
 */
export async function runGates(
  html: string,
  opts: { canvas: { w: number; h: number }; blocks?: Record<string, string> },
): Promise<GatesResult> {
  const staticFindings = evaluateStatic(html, opts.blocks)
  try {
    const engine = await import('./render')
    const availability = engine.engineAvailable()
    if (!availability.available) {
      return { findings: staticFindings, pages: [], degraded: true, reason: availability.reason }
    }
    const raw = await engine.measureRaw(html, opts.canvas)
    if (!raw || raw.pages.length === 0) {
      return { findings: staticFindings, pages: [], degraded: true, reason: 'no .slide pages could be measured' }
    }
    const computedFindings = evaluateComputed(raw)
    return {
      findings: [...staticFindings, ...computedFindings],
      pages: raw.pages.map(toRenderMeasurement),
    }
  } catch (e) {
    return {
      findings: staticFindings,
      pages: [],
      degraded: true,
      reason: e instanceof Error ? e.message : String(e),
    }
  }
}
