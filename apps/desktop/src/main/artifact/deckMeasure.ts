/**
 * Measure a deck's REAL layout in Chromium and turn it into a DeckModel.
 *
 * The CSS-only model in exportFormats has no flexbox/grid engine: it guesses block positions by
 * accumulating estimated heights, so an exported pptx never quite matched the deck (reported as
 * "排版丢失"). Chromium already knows the answer — lay the deck out at its natural canvas size and
 * read every visible block's box + computed style, then emit those boxes as slide coordinates.
 *
 * Runs only when Electron is present (the export runs in main). Headless callers and selfchecks get
 * `null` and fall back to htmlToDeckModel, which is why this module must never be imported statically
 * from exportFormats.
 */
import { join } from 'path'
import { writeFileSync } from 'fs'
import { withPrivateTempDir } from './privateTemp'
import type { DeckBlock, DeckFill, DeckModel, DeckRun } from '@fatiao/shared'

/** Runs inside the page. Returns JSON (the string is what executeJavaScript resolves). */
// NOTE: this is a template literal — do NOT write a backtick inside it (a CSS selector quoted as
// `.divider` ends the literal early, and tsc then parses the rest of the deck CSS as TypeScript).
export const MEASURE_JS = `(function(){
  var BLOCK_TAGS = ['div','section','ul','ol','table','p','h1','h2','h3','h4','h5','h6','li','main','article','header','footer','aside','figure']
  var CHROME = ['progress-bar','overview','notes-overlay','hint-bar','deck-pager','presenter']
  // Pages, in priority order:
  //   1. legacy '.deck > section.slide' (unchanged - a '.deck' wrapper wins outright),
  //   2. open-slide pages ('.os-page[data-idx]', standalone export; '.fatiao-os-page', the
  //      capture script's synthetic wrapper around live '[data-osd-canvas]' elements),
  //   3. raw '[data-osd-canvas]' canvases themselves (live editor with no wrapper).
  var legacy = [].slice.call(document.querySelectorAll('.deck > section.slide, .deck > section, body > section.slide, section.slide'))
  var osPages = [].slice.call(document.querySelectorAll('.fatiao-os-page, .os-page[data-idx]'))
  if (osPages.length > 1) osPages.sort(function(a, b){ return (parseInt(a.getAttribute('data-idx'), 10) || 0) - (parseInt(b.getAttribute('data-idx'), 10) || 0) })
  var canvases = [].slice.call(document.querySelectorAll('[data-osd-canvas]'))
  var slides = legacy.length ? legacy : (osPages.length ? osPages : canvases)
  if (!slides.length) return null
  // open-slide marks inactive pages with the 'hidden' attribute; its stylesheet pins
  // '.os-page[hidden]{display:none!important}' INSIDE a Tailwind @layer, and a layered
  // !important beats an unlayered !important (CSS cascade layers). A stylesheet override
  // therefore loses; removing the attribute is what actually reveals every page.
  slides.forEach(function(sec){ try { sec.removeAttribute('hidden') } catch (e) {} })
  var deckEl = document.querySelector('.deck')
  var osFrame = document.querySelector('.os-frame')
  var canvas = deckEl || osFrame || canvases[0] || document.body
  // The measuring box: the deck container, else the first slide itself. For a wrapper-less deck
  // (no .deck container) the body box is the WINDOW width, not the slide's own canvas, so the
  // 1280/width font scale was wrong: a 960px deck measured against a 1920 body scaled every size
  // by 1280/1920 instead of 1280/960 - half-size text in the exported pptx.
  var cr = (deckEl || osFrame || canvases[0] || slides[0] || document.body).getBoundingClientRect()
  if (!(cr.width > 0 && cr.height > 0)) return null
  var pct = function(v, total){ return Math.round((v / total) * 10000) / 100 }
  var rgb = function(c){
    var m = /rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/.exec(c || '')
    if (!m) return null
    if (m[4] !== undefined && parseFloat(m[4]) < 0.02) return null
    var h = function(x){ var n = Math.round(parseFloat(x)); return (n < 16 ? '0' : '') + n.toString(16) }
    return ('#' + h(m[1]) + h(m[2]) + h(m[3])).toUpperCase()
  }
  // Alpha is part of the paint. Dropping it painted a translucent cover wash as an opaque block.
  var alphaOf = function(c){
    var m = /rgba?\\(\\s*[\\d.]+\\s*,\\s*[\\d.]+\\s*,\\s*[\\d.]+\\s*,\\s*([\\d.]+)\\s*\\)/.exec(c || '')
    if (!m) return 1
    var a = parseFloat(m[1])
    return isNaN(a) ? 1 : Math.max(0, Math.min(1, a))
  }
  var round3 = function(v){ return Math.round(v * 1000) / 1000 }
  var gradient = function(bg){
    if (!bg || bg.indexOf('gradient') < 0) return null
    var stops = []
    var alphas = []
    var re = /rgba?\\(\\s*[\\d.]+\\s*,\\s*[\\d.]+\\s*,\\s*[\\d.]+(?:\\s*,\\s*[\\d.]+)?\\s*\\)/g
    var m
    while ((m = re.exec(bg))) { var hex = rgb(m[0]); if (hex) { stops.push(hex); alphas.push(alphaOf(m[0])) } }
    if (stops.length < 2) return null
    var angle = 180
    var am = /(-?[\\d.]+)deg/.exec(bg)
    if (am) { var a = ((parseFloat(am[1]) % 360) + 360) % 360; angle = Math.round(a) }
    return { color: stops[0], color2: stops[1], angle: angle,
      alpha: alphas[0] < 1 ? round3(alphas[0]) : undefined,
      alpha2: alphas[1] < 1 ? round3(alphas[1]) : undefined }
  }
  // background-clip:text paints the gradient into the glyphs, not into a box. Emitting the box fill
  // turned a gradient headline into a solid colour rectangle with washed-out text on top.
  var clipText = function(cs){ return cs.webkitBackgroundClip === 'text' || cs.backgroundClip === 'text' }
  var textFillOf = function(cs){
    if (!clipText(cs)) return undefined
    var g = gradient(cs.backgroundImage)
    if (g) return { kind: 'gradient', color: g.color, color2: g.color2, angle: g.angle, alpha: g.alpha, alpha2: g.alpha2 }
    var solid = rgb(cs.backgroundColor)
    return solid ? { kind: 'solid', color: solid, alpha: alphaOf(cs.backgroundColor) < 1 ? round3(alphaOf(cs.backgroundColor)) : undefined } : undefined
  }
  var styleOf = function(cs, fallback){
    return {
      color: rgb(cs.color) || fallback.color,
      size: Math.round((parseFloat(cs.fontSize) || 16) * 100) / 100,
      bold: (parseInt(cs.fontWeight, 10) || 400) >= 600,
      italic: cs.fontStyle === 'italic',
      fam: cs.fontFamily,
      fill: textFillOf(cs),
    }
  }
  // Rich runs: a headline whose span carries its own colour or gradient keeps that split. Flattened to
  // the parent it stayed the parent's plain colour (a pink/purple gradient title became white).
  var collectRuns = function(el, own){
    var runs = []
    var visit = function(node, st){
      if (node.nodeType === 3) {
        var t = (node.textContent || '').replace(/\\s+/g, ' ')
        if (!t) return
        var last = runs[runs.length - 1]
        if (last && !last.fill && !st.fill && last.color === st.color && last.size === st.size && last.bold === st.bold && last.italic === st.italic) { last.text += t; return }
        runs.push({ text: t, color: st.color, size: st.size, bold: st.bold, italic: st.italic, fam: st.fam, fill: st.fill })
        return
      }
      if (node.nodeType !== 1) return
      var tag = node.tagName.toLowerCase()
      if (tag === 'br') {
        // A hard break inside a line is layout, not decoration: a caption authored as two lines
        // came out as ONE merged line in the pptx because textContent has no character for <br>.
        // Carry it as \\n; the writer turns it into <a:br/>.
        var prev = runs[runs.length - 1]
        if (prev && !prev.fill && !st.fill) { prev.text += '\\n' } else {
          runs.push({ text: '\\n', color: st.color, size: st.size, bold: st.bold, italic: st.italic, fam: st.fam, fill: st.fill })
        }
        return
      }
      if (tag === 'script' || tag === 'style' || tag === 'svg' || tag === 'canvas') return
      var cs2 = getComputedStyle(node)
      if (cs2.display === 'none' || cs2.visibility === 'hidden' || parseFloat(cs2.opacity) === 0) return
      var st2 = styleOf(cs2, st)
      if (!st2.fill) st2.fill = st.fill
      for (var i = 0; i < node.childNodes.length; i++) visit(node.childNodes[i], st2)
    }
    for (var i = 0; i < el.childNodes.length; i++) visit(el.childNodes[i], own)
    return runs.length > 1 ? runs.slice(0, 8) : []
  }
  // Same reason as collectRuns' br branch: build the text with \\n at every <br> and only then
  // normalise runs of spaces, so the break survives instead of being flattened away.
  var textWithBreaks = function(el){
    var s = ''
    var visit = function(n){
      // Collapse INSIDE the text node. Source formatting (a newline between two spans) is rendered
      // as a space by the browser, so it must not become a break. After this collapse the only
      // '\\n' left in the buffer is the one the br branch appended.
      if (n.nodeType === 3) { s += (n.textContent || '').replace(/\\s+/g, ' '); return }
      if (n.nodeType !== 1) return
      var tag = n.tagName.toLowerCase()
      if (tag === 'br') { s += '\\n'; return }
      if (tag === 'script' || tag === 'style') return
      for (var i = 0; i < n.childNodes.length; i++) visit(n.childNodes[i])
    }
    for (var i = 0; i < el.childNodes.length; i++) visit(el.childNodes[i])
    return s.replace(/\\s*\\n\\s*/g, '\\n').replace(/  +/g, ' ').trim()
  }
  // A headline whose ONLY glyph paint comes from a clipped descendant (background-clip:text on the lone
  // span, e.g. <h1><span class="gradient-text">Ready?</span></h1>) otherwise falls back to the element's own
  // colour, which the clipped span set to transparent - and the viewer then paints its default BLACK.
  // Lift that descendant's fill onto the block. Only used when the block itself carries no fill.
  var loneClippedFill = function(el, own){
    if (own && own.fill) return undefined
    var found
    var visit = function(node){
      if (found || node.nodeType !== 1) return
      var tag = node.tagName.toLowerCase()
      if (tag === 'script' || tag === 'style' || tag === 'svg' || tag === 'canvas') return
      var cs2 = getComputedStyle(node)
      if (cs2.display === 'none' || cs2.visibility === 'hidden') return
      var f = textFillOf(cs2)
      if (f) { found = f; return }
      for (var i = 0; i < node.childNodes.length; i++) visit(node.childNodes[i])
    }
    for (var i = 0; i < el.childNodes.length; i++) visit(el.childNodes[i])
    return found
  }
  var out = []
  slides.forEach(function(sec, slideIdx){
    var sr = sec.getBoundingClientRect()
    // The SLIDE is the coordinate basis, not the deck/body box. A hand-authored deck with no
    // .deck wrapper lays its sections out in one scroll document, so the canvas box fell back to
    // document.body and every percentage was taken against the WHOLE document: a 7-slide flow deck
    // emitted an 81pt headline in a 10pt-tall box (height / 7) and the pptx printed the text on top
    // of itself. Percent geometry is scale-free, so a slide-relative basis is right for both shapes
    // (with a .deck canvas every slide rect equals the canvas rect, i.e. unchanged output).
    if (!(sr.width > 0 && sr.height > 0)) sr = cr
    var blocks = []
    var sawText = 0
    var walk = function(el, depth){
      if (depth > 12) return
      var kids = [].slice.call(el.children)
      for (var i = 0; i < kids.length; i++) {
        var c = kids[i]
        var tag = c.tagName.toLowerCase()
        if (tag === 'script' || tag === 'style' || tag === 'canvas') continue
        if (tag === 'svg' || c.hasAttribute('data-graphic')) {
          // Vector art cannot be expressed as OOXML primitives, so it travels as a picture. Until
          // now the walk skipped <svg> outright: the diagram's boxes and connectors disappeared and
          // only its <text> content survived, re-flowed as an ordinary paragraph.
          var gr = c.getBoundingClientRect()
          if (gr.width >= 16 && gr.height >= 16) {
            var label = c.getAttribute('aria-label') || c.getAttribute('data-graphic') || ''
            if (!label) { var ttl = c.querySelector('title'); label = ttl ? (ttl.textContent || '') : '' }
            if (!label) label = (c.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
            blocks.push({
              graphic: true, slide: slideIdx,
              x: pct(gr.left - sr.left, sr.width), y: pct(gr.top - sr.top, sr.height),
              w: pct(gr.width, sr.width), h: pct(gr.height, sr.height),
              // viewport rect for the capture window (CSS px), slide-relative: the capture window
              // pins every slide at its origin (freezeCss forces .slide{position:absolute;inset:0}),
              // so a slide-relative rect IS the capture coordinate. Viewport coords were negative
              // for a flex-centred deck and capturePage clamps a negative x - which baked the
              // heading above the figure into the picture.
              vx: Math.round(gr.left - sr.left), vy: Math.round(gr.top - sr.top),
              vw: Math.round(gr.width), vh: Math.round(gr.height),
              alt: label, text: '', color: '', size: 0, bold: false, italic: false, align: 'left',
            })
            sawText++
          }
          continue
        }
        if (tag === 'img') {
          // Raster images travel as a picture too. Only data: URLs carry their own bytes - a
          // network URL cannot be embedded in the pptx, so it is skipped rather than emitted as
          // an unresolvable image block.
          var ics = getComputedStyle(c)
          if (ics.display === 'none' || ics.visibility === 'hidden' || parseFloat(ics.opacity) === 0) continue
          var ir = c.getBoundingClientRect()
          var isrc = c.getAttribute('src') || ''
          if (ir.width >= 8 && ir.height >= 8 && isrc.indexOf('data:') === 0) {
            blocks.push({
              img: true, slide: slideIdx,
              x: pct(ir.left - sr.left, sr.width), y: pct(ir.top - sr.top, sr.height),
              w: pct(ir.width, sr.width), h: pct(ir.height, sr.height),
              // The FULL data URL travels as the mediaRef: exportFormats keys its byPrefix map
              // by it. A truncated prefix (the old 80-char key) collapsed two images whose
              // headers match onto one ppt/media part - both pictures rendered the second
              // image's bytes (E2 review).
              src: isrc, alt: c.getAttribute('alt') || '',
              text: '', color: '', size: 0, bold: false, italic: false, align: 'left',
            })
            sawText++
          }
          continue
        }
        var cls = c.getAttribute('class') || ''
        var isChrome = false
        for (var ci = 0; ci < CHROME.length; ci++) if (cls.indexOf(CHROME[ci]) >= 0) isChrome = true
        if (isChrome) continue
        var cs = getComputedStyle(c)
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue
        var r = c.getBoundingClientRect()
        // shape first: a container with its own paint reads as a card/box in the pptx
        var g = gradient(cs.backgroundImage)
        var bgHex = rgb(cs.backgroundColor)
        var bgAlpha = alphaOf(cs.backgroundColor)
        var borderHex = rgb(cs.borderTopColor)
        var hasBorder = parseFloat(cs.borderTopWidth) > 0 && !!borderHex
        // A rule IS a shape: .divider is 1px tall and .divider-accent 3px, so demanding that
        // BOTH dimensions exceed 8px silently dropped every divider from the pptx while the
        // preview shows them. Keep the area guard for blobs, but let a long thin line through.
        var bigEnough = Math.max(r.width, r.height) > 8 && Math.min(r.width, r.height) >= 1
        if ((g || bgHex || hasBorder) && bigEnough && !clipText(cs)) {
          var shape = {
            x: pct(r.left - sr.left, sr.width), y: pct(r.top - sr.top, sr.height),
            w: pct(r.width, sr.width), h: pct(r.height, sr.height),
            text: '', color: '', size: 0, bold: false, italic: false, align: 'left',
            fill: g
              ? { kind: 'gradient', color: g.color, color2: g.color2, angle: g.angle, alpha: g.alpha, alpha2: g.alpha2 }
              : (bgHex ? { kind: 'solid', color: bgHex, alpha: bgAlpha < 1 ? round3(bgAlpha) : undefined } : null),
            line: hasBorder ? { color: borderHex, width: 1, alpha: alphaOf(cs.borderTopColor) < 1 ? round3(alphaOf(cs.borderTopColor)) : undefined } : null,
            radius: parseFloat(cs.borderTopLeftRadius) > 0,
          }
          blocks.push(shape)
        }
        var hasBlockKid = false
        var hasImgKid = false
        for (var j = 0; j < c.children.length; j++) {
          var kc = c.children[j]
          var kt = kc.tagName.toLowerCase()
          if (BLOCK_TAGS.indexOf(kt) >= 0 || kt === 'svg' || kc.hasAttribute('data-graphic')) { hasBlockKid = true; break }
          if (kt === 'img') hasImgKid = true
        }
        // An <img> child has to be walked on its own, otherwise the wrapper stays a leaf and the
        // picture never reaches the pptx (a picture-only card emitted no image block). A wrapper
        // with its OWN raw text next to the image stays a leaf: the child walk only visits
        // elements, so descending would silently drop those words, and losing text is the worse
        // failure (the image was already dropped before images travelled as blocks).
        if (!hasBlockKid && hasImgKid) {
          var ownText = false
          for (var ti = 0; ti < c.childNodes.length; ti++) {
            var tn = c.childNodes[ti]
            if (tn.nodeType === 3 && /\\S/.test(tn.textContent || '')) { ownText = true; break }
          }
          if (!ownText) hasBlockKid = true
        }
        // A flex/grid container lays its children out as separate boxes even when they are spans:
        // descending keeps each cell at its real position instead of merging the row into one run of
        // concatenated text ("Fatiao技能生态").
        if (!hasBlockKid && /flex|grid/.test(cs.display) && c.children.length > 1) hasBlockKid = true
        if (hasBlockKid) { walk(c, depth + 1); continue }
        var txt = textWithBreaks(c)
        if (!txt) continue
        if (r.width < 4 || r.height < 4) continue
        // letterSpacing: the pptx run has to carry the same tracking. A -0.04em figure measures
        // 290px in Chromium but renders 315px in LibreOffice without it, so the line breaks.
        var lsRaw = cs.letterSpacing
        var ls = (lsRaw && lsRaw !== 'normal') ? (parseFloat(lsRaw) || 0) : 0
        var lhRaw = cs.lineHeight
        var lhPx = parseFloat(lhRaw)
        var fz = parseFloat(cs.fontSize) || 0
        var lhRatio = (!isNaN(lhPx) && fz > 0) ? lhPx / fz : undefined
        // How many lines Chromium actually laid out. Carried so the pptx can refuse to re-wrap a
        // block that was authored as one line: a shrink-to-fit box (flex item) is EXACTLY as wide
        // as its text (measured boxW == textW), so under different viewer font metrics any width
        // error pushes the last glyph onto a second line - measured, 2 of 3 captions wrapped.
        var lineCount = Math.max(1, Math.round(r.height / (lhPx > 0 ? lhPx : (fz > 0 ? fz * 1.2 : 16))))
        var own = styleOf(cs, { color: rgb(cs.color) || '' })
        var runs = collectRuns(c, own)
        // Prefer an explicit run fill; otherwise lift a lone clipped descendant (see loneClippedFill).
        var blockFill = own.fill || loneClippedFill(c, own)
        blocks.push({
          x: pct(r.left - sr.left, sr.width), y: pct(r.top - sr.top, sr.height),
          w: pct(r.width, sr.width), h: pct(r.height, sr.height),
          text: txt, color: own.color || '', size: own.size,
          bold: own.bold, italic: own.italic,
          align: cs.textAlign === 'center' ? 'ctr' : (cs.textAlign === 'right' ? 'r' : 'l'),
          fam: cs.fontFamily, ls: ls, lh: lhRatio, nl: lineCount,
          ...(blockFill ? { textFill: blockFill } : {}),
          ...(runs.length ? { runs: runs } : {}),
        })
        sawText++
      }
    }
    walk(sec, 0)
    if (!sawText) return
    var scs = getComputedStyle(sec)
    out.push({ bg: rgb(scs.backgroundColor) || rgb(getComputedStyle(canvas).backgroundColor) || '#FFFFFF', fg: rgb(scs.color) || '#111111', blocks: blocks })
  })
  return JSON.stringify({ slides: out, width: cr.width, height: cr.height })
})()`

/**
 * DeckModel from measured rows. Pure so the mapping is testable without a browser:
 * measured boxes are already percentages of the canvas, which is what DeckBlock wants.
 */
/** One vector graphic to rasterize for the pptx: a ref the model block points at, and where it is. */
export type DeckGraphicJob = {
  ref: string
  slide: number
  /** Canvas px (CSS px in the capture window), not percent: the capture needs real pixels. */
  x: number
  y: number
  w: number
  h: number
  alt: string
}

/**
 * Capture jobs for the graphics a measurement found, numbered exactly as measurementsToModel numbers
 * them (`graphic-<slide>-<n>`), so a block's mediaRef always resolves. Pure, so a selfcheck can prove
 * the two agree.
 */
export function deckGraphicsPlan(measured: {
  slides: { blocks: (Record<string, unknown> & { graphic?: unknown; alt?: unknown; vx?: unknown; vy?: unknown; vw?: unknown; vh?: unknown })[] }[]
}): DeckGraphicJob[] {
  const jobs: DeckGraphicJob[] = []
  for (let si = 0; si < measured.slides.length; si++) {
    let n = 0
    for (const b of measured.slides[si].blocks) {
      if (b.graphic !== true) continue
      jobs.push({
        ref: `graphic-${si}-${n++}`,
        slide: si,
        x: Number(b.vx) || 0,
        y: Number(b.vy) || 0,
        w: Number(b.vw) || 0,
        h: Number(b.vh) || 0,
        alt: typeof b.alt === 'string' ? b.alt : '',
      })
    }
  }
  return jobs
}

// Keyed weakly so nothing leaks between exports and a caller that ignores graphics costs nothing.
const graphicsByModel = new WeakMap<object, DeckGraphicJob[]>()

export function setDeckGraphicsPlan(model: object, jobs: DeckGraphicJob[]): void {
  if (jobs.length > 0) graphicsByModel.set(model, jobs)
}

/** Capture jobs recorded for a model measured in this process (empty when there are none). */
export function deckGraphicsForModel(model: object | null | undefined): DeckGraphicJob[] {
  return model ? graphicsByModel.get(model) ?? [] : []
}

export function measurementsToModel(measured: { slides: { bg: string; fg: string; blocks: (Record<string, unknown> & { text: string; ls?: number; lh?: number; nl?: number; fill?: { kind: string; color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number } | null; textFill?: { kind: string; color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number } | null; runs?: { text: string; color?: string; size?: number; bold?: boolean; italic?: boolean; fam?: string; fill?: { kind: string; color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number } | null }[]; line?: { color: string; width: number; alpha?: number } | null; radius?: boolean })[] }[]; width?: number }, pickFonts: (stack: string) => { latin: string; ea: string }): DeckModel {
  const slides: DeckModel['slides'] = []
  // fill comes off a measured box: keep the alpha (a translucent cover wash painted opaque read as a
  // bright colour block in the pptx).
  const toFill = (f: { kind: string; color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number } | null | undefined): DeckFill | undefined => {
    if (!f) return undefined
    if (f.kind === 'gradient') {
      return {
        kind: 'gradient', color: f.color, color2: f.color2, angle: f.angle,
        ...(typeof f.alpha === 'number' ? { alpha: f.alpha } : {}),
        ...(typeof f.alpha2 === 'number' ? { alpha2: f.alpha2 } : {}),
      }
    }
    return { kind: 'solid', color: f.color, ...(typeof f.alpha === 'number' ? { alpha: f.alpha } : {}) }
  }
  // Measured px are canvas px (the deck is laid out at its own size, e.g. 1920x1080) while the model
  // is a 1280x720 canvas: without this, a 72px heading became 72 model px instead of 48 and every box
  // overflowed. Percent geometry needs no scaling.
  const pxScale = typeof measured.width === 'number' && measured.width > 0 ? 1280 / measured.width : 1
  for (let si = 0; si < measured.slides.length; si++) {
    const s = measured.slides[si]
    const blocks: DeckBlock[] = []
    let graphicCount = 0
    for (const b of s.blocks) {
      const font = b.fam ? pickFonts(String(b.fam)) : null
      // B1: vector art travels as a picture. Before this, an inline <svg> was skipped by the walk and
      // only its <text> content reached the pptx, re-flowed as a paragraph, so every diagram lost its
      // boxes and connectors. The writer already knows how to embed an image block.
      if ((b as { graphic?: unknown }).graphic === true) {
        const alt = (b as { alt?: unknown }).alt
        blocks.push({
          x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h),
          lines: [], kind: 'image', mediaRef: `graphic-${si}-${graphicCount++}`,
          ...(typeof alt === 'string' && alt ? { alt } : {}),
        })
        continue
      }
      // Raster art: same picture treatment as the vector branch above, keyed by the FULL data URL
      // so exportFormats' byPrefix lookup finds the bytes and sha1-renames the ref.
      if ((b as { img?: unknown }).img === true) {
        const alt = (b as { alt?: unknown }).alt
        blocks.push({
          x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h),
          lines: [], kind: 'image', mediaRef: String((b as { src?: unknown }).src ?? ''),
          ...(typeof alt === 'string' && alt ? { alt } : {}),
        })
        continue
      }
      if (!b.text) {
        blocks.push({
          x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h), lines: [], kind: 'text',
          ...(toFill(b.fill) ? { fill: toFill(b.fill) } : {}),
          ...(b.line ? { line: { color: b.line.color, width: b.line.width, ...(typeof b.line.alpha === 'number' && Number.isFinite(b.line.alpha) && b.line.alpha >= 0 && b.line.alpha < 1 ? { alpha: b.line.alpha } : {}) } } : {}),
          ...(b.radius ? { geom: 'roundRect' } : {}),
        })
        continue
      }
      const size = typeof b.size === 'number' && b.size > 0 ? Math.round(b.size * pxScale * 100) / 100 : undefined
      const spc = typeof b.ls === 'number' && Number.isFinite(b.ls) && b.ls !== 0 ? Math.round(b.ls * pxScale * 100) / 100 : undefined
      const lhRatio = typeof b.lh === 'number' && Number.isFinite(b.lh) && b.lh > 0.3 && b.lh < 5 && size != null ? b.lh : undefined
      const lnSpcPct = lhRatio != null ? Math.round(lhRatio * 100000) : undefined
      // Headroom on the anchor side only. The pptx viewer renders the declared typeface and adds its
      // own CJK break spacing, so a box that fit exactly in Chromium wraps one character onto a
      // second line. Reserve roughly half a glyph of the run's own size (never less than ~3 model px).
      // Growing away from the anchor edge leaves every glyph where Chromium put it.
      const padPx = Math.max(3.2, (size ?? 16) * 0.6)
      const pad = (padPx / 1280) * 100
      const talign = b.align && b.align !== 'l' ? b.align : 'l'
      const bx = talign === 'ctr' ? Number(b.x) - pad / 2 : Number(b.x) - (talign === 'r' ? pad : 0)
      // Rich measured runs win over the block's single colour: a gradient/coloured span keeps its own
      // paint (background-clip:text on a title used to flatten to the parent's plain colour).
      const measuredRuns = Array.isArray(b.runs) ? b.runs : []
      const runs: DeckRun[] | null = measuredRuns.length
        ? measuredRuns.map((r) => ({
            text: String(r.text ?? ''),
            ...(r.color ? { color: String(r.color) } : {}),
            ...(typeof r.size === 'number' && r.size > 0 ? { size: Math.round(r.size * pxScale * 100) / 100 } : {}),
            ...(r.bold ? { bold: true } : {}),
            ...(r.italic ? { italic: true } : {}),
            ...(toFill(r.fill) ? { fill: toFill(r.fill) } : {}),
            ...(r.fam ? pickFonts(String(r.fam)) : (font ?? {})),
          }))
        : null
      const needParas = !!(runs || b.bold || b.italic || (b.align && b.align !== 'l') || b.textFill)
      // One visual line in the browser and no hard break: tell the writer not to wrap. Leaving
      // wrap=square lets the viewer's own metrics re-wrap a line the author (and the preview) put
      // on one line, which is how a caption's last character dropped to a second line.
      const noWrap = (b as { nl?: unknown }).nl === 1 && !String(b.text ?? '').includes('\n')
      blocks.push({
        x: bx, y: Number(b.y), w: Number(b.w) + pad, h: Number(b.h),
        lines: [b.text], kind: 'text',
        ...(noWrap ? { noWrap: true } : {}),
        ...(b.color ? { color: String(b.color) } : {}),
        ...(size ? { size } : {}),
        ...(spc ? { spc } : {}),
        ...(lnSpcPct != null ? { lnSpcPct } : {}),
        ...(toFill(b.textFill as never) ? { textFill: toFill(b.textFill as never) } : {}),
        ...(font ? font : {}),
        ...(needParas
          ? {
              paras: [{
                runs: runs ?? [{ text: b.text, bold: !!b.bold, italic: !!b.italic, color: b.color ? String(b.color) : undefined, size, ...(spc ? { spc } : {}), ...(font ?? {}) }],
                ...(b.align && b.align !== 'l' ? { align: b.align as 'ctr' | 'r' } : {}),
              }],
            }
          : {}),
      })
    }
    slides.push({ bg: s.bg, fg: s.fg, blocks })
  }
  return { version: 2, width: 1280, height: 720, slides }
}

/** Lay the deck out at its canvas size in a hidden window and read the boxes. Null on any failure. */
export function measureDeck(html: string, canvas: { w: number; h: number }, pickFonts: (stack: string) => { latin: string; ea: string }, assets?: { css: string; faces?: unknown[] } | null): Promise<DeckModel | null> {
  // Own 0700 dir per measure: the page is the whole deck with webfonts inlined, and a crash must not
  // leave it readable in the shared tmpdir. The wrapper returns whatever the core resolves (or rejects).
  return withPrivateTempDir('fatiao-measure-', (dir) => measureDeckIn(dir, html, canvas, pickFonts, assets))
}

async function measureDeckIn(dir: string, html: string, canvas: { w: number; h: number }, pickFonts: (stack: string) => { latin: string; ea: string }, assets?: { css: string; faces?: unknown[] } | null): Promise<DeckModel | null> {
  let win: import('electron').BrowserWindow | null = null
  try {
    // lazy: keeps this module importable in a plain node selfcheck
    // Electron main is CJS, where `await import('electron')` resolves to the real module. A
    // transpiling loader (jiti) can hand back a namespace whose BrowserWindow is not constructable,
    // so fall back to a plain CJS require of the same package.
    let BrowserWindow: typeof import('electron').BrowserWindow | undefined
    {
      const mod = (await import('electron')) as { BrowserWindow?: unknown; default?: { BrowserWindow?: unknown } }
      const direct = mod.BrowserWindow ?? mod.default?.BrowserWindow
      if (typeof direct === 'function') BrowserWindow = direct as typeof import('electron').BrowserWindow
      else {
        try {
          const { createRequire } = await import('node:module')
          const { __filename } = globalThis as { __filename?: string }
          const base = typeof __filename === 'string' ? __filename : `${process.cwd()}/noop.js`
          const cjs = createRequire(base)('electron') as { BrowserWindow?: typeof import('electron').BrowserWindow }
          if (typeof cjs.BrowserWindow === 'function') BrowserWindow = cjs.BrowserWindow
        } catch { /* not CJS either */ }
      }
    }
    if (typeof BrowserWindow !== 'function') return null
    win = new BrowserWindow({
      show: false,
      width: Math.max(320, Math.round(canvas.w)),
      height: Math.max(240, Math.round(canvas.h)),
      webPreferences: {
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: true,
        backgroundThrottling: false,
        partition: 'fatiao-measure:memory',
      },
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const tmp = join(dir, 'measure.html')
    // Inline the deck's remote webfonts first. The window loads a local file, so a CSS @import to
    // Google Fonts resolves too late (or not at all) and the measurement would reflect fallback
    // metrics - which is how a deck authored with Inter got laid out for Segoe UI.
    let page = html
    try {
      if (assets && assets.css) {
        const { inlineWebfonts } = await import('./deckFonts')
        page = inlineWebfonts(page, assets as never)
      } else {
        const { collectDeckWebfonts, inlineWebfonts } = await import('./deckFonts')
        page = inlineWebfonts(page, await collectDeckWebfonts(page))
      }
    } catch { /* measure with whatever the system has */ }
    // Force the canvas: the deck is authored at canvas.w x canvas.h and scaled by CSS elsewhere.
    // Freeze motion to the END state before measuring: .slide starts opacity:0 / translateX(30px),
    // stagger-list children start opacity:0. MEASURE_JS skips opacity:0, so a mid-animation snapshot
    // drops titles and cards from the pptx. Print CSS already freezes; this window is not print.
    writeFileSync(tmp, page.replace('</head>', `<style data-fatiao-measure>.deck{transform:none!important;width:${canvas.w}px!important;height:${canvas.h}px!important}.os-frame,[data-osd-canvas]{transform:none!important;width:${canvas.w}px!important;height:${canvas.h}px!important}.fatiao-os-page,.os-page{opacity:1!important;transform:none!important;visibility:visible!important}.os-page[hidden]{display:block!important}.slide{opacity:1!important;transform:none!important;visibility:visible!important}[class*="anim-"]{animation:none!important;transition:none!important;opacity:1!important;transform:none!important;filter:none!important;clip-path:none!important}.anim-stagger-list>*{opacity:1!important;transform:none!important;filter:none!important}.anim-typewriter{width:auto!important;overflow:visible!important;border-right:none!important}</style></head>`), 'utf-8')
    await win.loadFile(tmp)
    // fonts.ready, not a fixed sleep: inlined data: fonts still have to decode before metrics settle
    await win.webContents.executeJavaScript('document.fonts.ready.then(function(){ return true })', true).catch(() => null)
    await new Promise((r) => setTimeout(r, 150))
    const raw = (await win.webContents.executeJavaScript(MEASURE_JS, true)) as string | null
    if (!raw) return null
    const parsed = JSON.parse(raw) as Parameters<typeof measurementsToModel>[0] & { width: number; height: number }
    if (!parsed.slides || parsed.slides.length === 0) return null
    const model = measurementsToModel(parsed, pickFonts)
    if (model.slides.every((s) => s.blocks.length === 0)) return null
    setDeckGraphicsPlan(model, deckGraphicsPlan(parsed))
    return model
  } catch {
    return null
  } finally {
    try { win?.destroy() } catch { /* already gone */ }
  }
}
