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
import { tmpdir } from 'os'
import { writeFileSync, unlinkSync } from 'fs'
import { randomBytes } from 'crypto'
import type { DeckBlock, DeckModel } from '@fatiao/shared'

/** Runs inside the page. Returns JSON (the string is what executeJavaScript resolves). */
export const MEASURE_JS = `(function(){
  var BLOCK_TAGS = ['div','section','ul','ol','table','p','h1','h2','h3','h4','h5','h6','li','main','article','header','footer','aside','figure']
  var CHROME = ['progress-bar','overview','notes-overlay','hint-bar','deck-pager','presenter']
  var slides = [].slice.call(document.querySelectorAll('.deck > section.slide, .deck > section, body > section.slide, section.slide'))
  if (!slides.length) return null
  var canvas = document.querySelector('.deck') || document.body
  var cr = canvas.getBoundingClientRect()
  if (!(cr.width > 0 && cr.height > 0)) return null
  var pct = function(v, total){ return Math.round((v / total) * 10000) / 100 }
  var rgb = function(c){
    var m = /rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/.exec(c || '')
    if (!m) return null
    if (m[4] !== undefined && parseFloat(m[4]) < 0.02) return null
    var h = function(x){ var n = Math.round(parseFloat(x)); return (n < 16 ? '0' : '') + n.toString(16) }
    return ('#' + h(m[1]) + h(m[2]) + h(m[3])).toUpperCase()
  }
  var gradient = function(bg){
    if (!bg || bg.indexOf('gradient') < 0) return null
    var stops = []
    var re = /rgba?\\(\\s*[\\d.]+\\s*,\\s*[\\d.]+\\s*,\\s*[\\d.]+(?:\\s*,\\s*[\\d.]+)?\\s*\\)/g
    var m
    while ((m = re.exec(bg))) { var hex = rgb(m[0]); if (hex) stops.push(hex) }
    if (stops.length < 2) return null
    var angle = 180
    var am = /(-?[\\d.]+)deg/.exec(bg)
    if (am) { var a = ((parseFloat(am[1]) % 360) + 360) % 360; angle = Math.round(a) }
    return { color: stops[0], color2: stops[1], angle: angle }
  }
  var out = []
  slides.forEach(function(sec){
    var sr = sec.getBoundingClientRect()
    var blocks = []
    var sawText = 0
    var walk = function(el, depth){
      if (depth > 12) return
      var kids = [].slice.call(el.children)
      for (var i = 0; i < kids.length; i++) {
        var c = kids[i]
        var tag = c.tagName.toLowerCase()
        if (tag === 'script' || tag === 'style' || tag === 'svg' || tag === 'canvas') continue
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
        var borderHex = rgb(cs.borderTopColor)
        var hasBorder = parseFloat(cs.borderTopWidth) > 0 && !!borderHex
        if ((g || bgHex || hasBorder) && (r.width > 8 && r.height > 8)) {
          var shape = {
            x: pct(r.left - cr.left, cr.width), y: pct(r.top - cr.top, cr.height),
            w: pct(r.width, cr.width), h: pct(r.height, cr.height),
            text: '', color: '', size: 0, bold: false, italic: false, align: 'left',
            fill: g ? { kind: 'gradient', color: g.color, color2: g.color2, angle: g.angle } : (bgHex ? { kind: 'solid', color: bgHex } : null),
            line: hasBorder ? { color: borderHex, width: 1 } : null,
            radius: parseFloat(cs.borderTopLeftRadius) > 0,
          }
          blocks.push(shape)
        }
        var hasBlockKid = false
        for (var j = 0; j < c.children.length; j++) {
          var kt = c.children[j].tagName.toLowerCase()
          if (BLOCK_TAGS.indexOf(kt) >= 0) { hasBlockKid = true; break }
        }
        // A flex/grid container lays its children out as separate boxes even when they are spans:
        // descending keeps each cell at its real position instead of merging the row into one run of
        // concatenated text ("Fatiao技能生态").
        if (!hasBlockKid && /flex|grid/.test(cs.display) && c.children.length > 1) hasBlockKid = true
        if (hasBlockKid) { walk(c, depth + 1); continue }
        var txt = (c.textContent || '').replace(/\\s+/g, ' ').trim()
        if (!txt) continue
        if (r.width < 4 || r.height < 4) continue
        blocks.push({
          x: pct(r.left - cr.left, cr.width), y: pct(r.top - cr.top, cr.height),
          w: pct(r.width, cr.width), h: pct(r.height, cr.height),
          text: txt, color: rgb(cs.color) || '', size: Math.round((parseFloat(cs.fontSize) || 16) * 100) / 100,
          bold: (parseInt(cs.fontWeight, 10) || 400) >= 600, italic: cs.fontStyle === 'italic',
          align: cs.textAlign === 'center' ? 'ctr' : (cs.textAlign === 'right' ? 'r' : 'l'),
          fam: cs.fontFamily,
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
export function measurementsToModel(measured: { slides: { bg: string; fg: string; blocks: (Record<string, unknown> & { text: string; fill?: { kind: string; color?: string; color2?: string; angle?: number } | null; line?: { color: string; width: number } | null; radius?: boolean })[] }[]; width?: number }, pickFonts: (stack: string) => { latin: string; ea: string }): DeckModel {
  const slides: DeckModel['slides'] = []
  // Measured px are canvas px (the deck is laid out at its own size, e.g. 1920x1080) while the model
  // is a 1280x720 canvas: without this, a 72px heading became 72 model px instead of 48 and every box
  // overflowed. Percent geometry needs no scaling.
  const pxScale = typeof measured.width === 'number' && measured.width > 0 ? 1280 / measured.width : 1
  for (const s of measured.slides) {
    const blocks: DeckBlock[] = []
    for (const b of s.blocks) {
      const font = b.fam ? pickFonts(String(b.fam)) : null
      if (!b.text) {
        blocks.push({
          x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h), lines: [], kind: 'text',
          ...(b.fill ? { fill: b.fill.kind === 'gradient' ? { kind: 'gradient' as const, color: b.fill.color, color2: b.fill.color2, angle: b.fill.angle } : { kind: 'solid' as const, color: b.fill.color } } : {}),
          ...(b.line ? { line: { color: b.line.color, width: b.line.width } } : {}),
          ...(b.radius ? { geom: 'roundRect' } : {}),
        })
        continue
      }
      const size = typeof b.size === 'number' && b.size > 0 ? Math.round(b.size * pxScale * 100) / 100 : undefined
      blocks.push({
        x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h),
        lines: [b.text], kind: 'text',
        ...(b.color ? { color: String(b.color) } : {}),
        ...(size ? { size } : {}),
        ...(font ? font : {}),
        ...(b.bold || b.italic || (b.align && b.align !== 'l') ? { paras: [{ runs: [{ text: b.text, bold: !!b.bold, italic: !!b.italic, color: b.color ? String(b.color) : undefined, size, ...(font ?? {}) }], ...(b.align && b.align !== 'l' ? { align: b.align as 'ctr' | 'r' } : {}) }] } : {}),
      })
    }
    slides.push({ bg: s.bg, fg: s.fg, blocks })
  }
  return { version: 2, width: 1280, height: 720, slides }
}

/** Lay the deck out at its canvas size in a hidden window and read the boxes. Null on any failure. */
export async function measureDeck(html: string, canvas: { w: number; h: number }, pickFonts: (stack: string) => { latin: string; ea: string }, assets?: { css: string; faces?: unknown[] } | null): Promise<DeckModel | null> {
  let win: import('electron').BrowserWindow | null = null
  let tmp = ''
  try {
    // lazy: keeps this module importable in a plain node selfcheck
    const { BrowserWindow } = await import('electron')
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
    tmp = join(tmpdir(), `fatiao-measure-${randomBytes(6).toString('hex')}.html`)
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
    writeFileSync(tmp, page.replace('</head>', `<style data-fatiao-measure>.deck{transform:none!important;width:${canvas.w}px!important;height:${canvas.h}px!important}</style></head>`), 'utf-8')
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
    return model
  } catch {
    return null
  } finally {
    try { win?.destroy() } catch { /* already gone */ }
    try { if (tmp) unlinkSync(tmp) } catch { /* best effort */ }
  }
}
