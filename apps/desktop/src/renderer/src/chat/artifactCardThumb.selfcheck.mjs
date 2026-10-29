// Selfcheck for the whole-card HTML thumbnail (Lane T2).
// Source guards on ArtifactChatCard.tsx + one REAL build through T1's
// buildHtmlCardThumbSrcDoc + a negative control that must actually turn red.
// Run: node apps/desktop/src/renderer/src/chat/artifactCardThumb.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cardFile = join(here, 'ArtifactChatCard.tsx')
const cssFile = join(here, '..', 'App.css')
const deckFile = join(here, '..', 'output', 'editors', 'deckHtml.ts')
const src = readFileSync(cardFile, 'utf8')
const css = readFileSync(cssFile, 'utf8')
const deckSrc = readFileSync(deckFile, 'utf8')

/** The frozen card-name overlay contract (lane L2). */
const NAME_SPAN = '<span className="ft-artifact-card-name">{displayTitle}</span>'

let n = 0
let skips = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}
// A skip is NOT a pass: it is printed and counted separately, never silently green.
const skip = (msg) => {
  skips++
  console.warn(`SKIP: ${msg}`)
}

// Everything the user asked to delete. Assertion 1.
const FORBIDDEN = [
  'FormatGlyph',
  'ft-artifact-card-body',
  'ft-artifact-card-arrow',
  'ft-artifact-card-title',
  'previewSnippet',
]

/** The opening tag of the card root (the element carrying className="ft-artifact-card"). */
function rootTagOf(s) {
  const idx = s.indexOf('className="ft-artifact-card"')
  if (idx < 0) return null
  const open = s.lastIndexOf('<', idx)
  const close = s.indexOf('>', idx)
  if (open < 0 || close < 0) return null
  return s.slice(open, close + 1)
}

/**
 * All source guards as one list of failures, so the negative control below can run the
 * exact same checks on a mutated string and prove they go red.
 */
function checkSource(s) {
  const fails = []

  // 1. the deleted things must be gone
  for (const token of FORBIDDEN) {
    if (s.includes(token)) fails.push(`still references ${token} (should have been deleted)`)
  }

  // 2. root is a <div> with the full keyboard-accessibility trio
  const root = rootTagOf(s)
  if (!root) {
    fails.push('no element with className="ft-artifact-card"')
  } else {
    if (!root.startsWith('<div')) fails.push('card root is not a <div> (iframe may not live inside a <button>)')
    if (!/role="button"/.test(root)) fails.push('card root lost role="button"')
    if (!/tabIndex=\{?0\}?/.test(root)) fails.push('card root lost tabIndex')
    if (!/onKeyDown/.test(root)) fails.push('card root lost onKeyDown')
  }

  // 3. the iframe is sandboxed with no capabilities and is click-through
  if (!/\bsandbox=""/.test(s)) fails.push('iframe is missing sandbox=""')
  if (!/pointerEvents:\s*'none'/.test(s)) fails.push("iframe is missing pointerEvents: 'none'")

  // 4. lazy loading is really wired (not just a comment)
  if (!/IntersectionObserver/.test(s)) fails.push('no IntersectionObserver — cards would all build at once')
  if (!/\.disconnect\(\)/.test(s)) fails.push('IntersectionObserver is never disconnected')

  // 5. inline width cap preserved (narrow windows may go under it, never over)
  if (!/maxWidth:\s*440/.test(s)) fails.push('inline maxWidth: 440 was dropped (card would fill the column)')

  // 6. the iframe must NOT pin its own size inline. App.css lays it out at a fixed
  //    1920x1080 and scales it with transform; an inline width/height wins over a
  //    stylesheet rule, so adding one silently breaks the thumbnail (this bit us once).
  const iframeTag = (s.match(/<iframe[\s\S]*?\/?>/) || [''])[0]
  if (iframeTag && /(\bwidth|\bheight)\s*:/.test(iframeTag)) {
    fails.push('iframe pins its own width/height inline — it overrides App.css 1920x1080 + scale')
  }

  // 7. the card-name overlay (frozen contract). It must be the LAST child of the card
  //    root — i.e. it comes AFTER the pdf/image/srcDoc/skeleton ternary chain, never
  //    inside one branch — so it renders for every format including the skeleton.
  const nameSpans = s.match(/<span className="ft-artifact-card-name">\{displayTitle\}<\/span>/g) || []
  if (nameSpans.length === 0) {
    fails.push(`missing the card-name overlay ${NAME_SPAN}`)
  } else if (nameSpans.length > 1) {
    fails.push('ft-artifact-card-name overlay must be rendered exactly once (once per branch = conditional)')
  }
  if (nameSpans.length === 1 && root) {
    const inner = s.slice(s.indexOf(root) + root.length, s.lastIndexOf('</div>')).trim()
    if (!inner.endsWith(NAME_SPAN)) {
      fails.push('ft-artifact-card-name must be the LAST child of the card root (after the pdf/image/srcDoc/skeleton chain)')
    }
  }

  // 8. doc/table fallback (lane L3). When htmlThumbText finds no HTML, the card must
  //    fall through to L1's doc/table builder instead of leaving the skeleton empty.
  if (!s.includes('docCardThumbHtml')) {
    fails.push('card never references docCardThumbHtml (markdown/table artifacts stay skeletons)')
  }
  if (!s.includes('buildDocCardThumbSrcDoc')) {
    fails.push('card never references buildDocCardThumbSrcDoc (the doc/table srcdoc is never built)')
  }
  // 9. the card root publishes the per-kind design-surface width, so App.css can scale
  //    the 640-wide doc/table surface and the 1920-wide deck surface with one rule.
  if (root && !root.includes('--ft-card-thumb-w')) {
    fails.push('card root does not set the inline --ft-card-thumb-w (doc/table would scale at 1920)')
  }

  // 10. face selection is driven by the payload shape (lane L2): deck/HTML take the
  //     1920 surface through deckCardThumbHtml; everything document-like takes the 640
  //     surface through docCardThumbHtml. No "first builder that returns wins".
  if (!/const deckClass\s*=\s*(?:isDeckArtifact \|\|\s*)?c\.type === 'html' \|\| c\.type === 'deck'/.test(s)) {
    fails.push('card does not decide the thumb kind from the payload type (html/deck → 1920, rest → 640)')
  }
  if (!s.includes('deckCardThumbHtml')) {
    fails.push('card never references deckCardThumbHtml (a DeckModel artifact stays a skeleton)')
  }

  return fails
}

/**
 * CSS half of the same contract, on the real App.css. Kept as one list so the negative
 * control below can run it on a mutated stylesheet and prove the guard goes red.
 */
function checkCss(c) {
  const fails = []

  const cardRule = c.match(/\.ft-artifact-card\s*\{[\s\S]*?\}/)
  if (!cardRule) {
    fails.push('no .ft-artifact-card rule in App.css')
  } else if (!/position:\s*relative/.test(cardRule[0])) {
    fails.push('.ft-artifact-card must be position: relative (the overlay anchor)')
  }
  // The 16:9 + inline-size contract is what makes the card a container at all. QA-1029b
  // Lane G must never be "fixed" by weakening these (assistant path shares them).
  if (cardRule) {
    if (!/\bwidth:\s*100%/.test(cardRule[0])) {
      fails.push('.ft-artifact-card must keep width: 100% (thumbnail contract)')
    }
    if (!/aspect-ratio:\s*16\s*\/\s*9/.test(cardRule[0])) {
      fails.push('.ft-artifact-card must keep aspect-ratio: 16 / 9 (thumbnail contract)')
    }
    if (!/container-type:\s*inline-size/.test(cardRule[0])) {
      fails.push('.ft-artifact-card must keep container-type: inline-size (the iframe scale divisor reads 100cqw)')
    }
  }

  // QA-1029b Lane G: the wrap stays align-items: flex-end (the text bubble hugs the right
  // edge), and the attachment GROUP inside a user bubble is stretched so the 100%-wide
  // card has a definite cross size instead of shrink-wrapping to ~4px.
  const wrapUser = c.match(/\.ft-bubble-wrap-user\s*\{[\s\S]*?\}/)
  if (!wrapUser) {
    fails.push('no .ft-bubble-wrap-user rule in App.css')
  } else if (!/align-items:\s*flex-end/.test(wrapUser[0])) {
    fails.push('.ft-bubble-wrap-user must keep align-items: flex-end (the text bubble\'s alignment)')
  }

  const userGroup = c.match(/\.ft-bubble-wrap-user\s+\.ft-attachment-card-group\s*\{[\s\S]*?\}/)
  if (!userGroup) {
    fails.push(
      'no .ft-bubble-wrap-user .ft-attachment-card-group rule — a 100%-wide 16:9 card in a flex-end column shrink-wraps to ~4px',
    )
  } else {
    // QA-1029b Lane G (corrected in the same sweep): `align-self: stretch` and
    // `width: 100%` do NOT fix this — the wrap is a COLUMN flex container with
    // `align-items: flex-end`, so the group is a flex item on the cross axis and a
    // percentage width resolves against a shrink-to-fit wrap. Measured in the live
    // renderer on macOS: stretch+100% => group 4 px / card 4x2 px; a DEFINITE width
    // => 440x248. The rule must therefore carry a definite width plus max-width:100%.
    const ug = userGroup[0]
    if (!/\bwidth:\s*\d+(\.\d+)?px/.test(ug)) {
      fails.push('user-bubble attachment group must set a DEFINITE width (px) — a percentage width resolves against the shrink-to-fit wrap and still collapses to ~4px')
    }
    if (!/\bmax-width:\s*100%/.test(ug)) {
      fails.push('user-bubble attachment group must clamp with max-width: 100% (narrow windows)')
    }
  }

  const nameRule = c.match(/\.ft-artifact-card-name\s*\{[\s\S]*?\}/)
  if (!nameRule) {
    fails.push('no .ft-artifact-card-name rule in App.css')
    return fails
  }
  const nr = nameRule[0]
  if (!/position:\s*absolute/.test(nr)) fails.push('.ft-artifact-card-name must be position: absolute')
  if (!/pointer-events:\s*none/.test(nr)) {
    fails.push('.ft-artifact-card-name must be pointer-events: none (clicks pass through to the card)')
  }
  if (!/z-index\s*:/.test(nr)) fails.push('.ft-artifact-card-name must set a z-index')
  if (!/\btop\s*:/.test(nr)) fails.push('.ft-artifact-card-name must set top')
  if (!/\bleft\s*:/.test(nr)) fails.push('.ft-artifact-card-name must set left')

  // iframe scaling divisor must be the per-card CSS variable (deck default 1920px), so
  // markdown/table cards can opt into a 640px design surface. Lane L3.
  const iframeRule = c.match(/\.ft-artifact-card\s*>\s*iframe[\s\S]*?\{[\s\S]*?\}/)
  if (!iframeRule) {
    fails.push('no .ft-artifact-card > iframe rule in App.css')
  } else {
    const ir = iframeRule[0]
    if (!/var\(--ft-card-thumb-w\s*,\s*1920px\)/.test(ir)) {
      fails.push('iframe scale divisor must use var(--ft-card-thumb-w, 1920px)')
    }
    if (/calc\(\s*100cqw\s*\/\s*1920px\s*\)/.test(ir)) {
      fails.push('iframe scale divisor still hardcodes calc(100cqw / 1920px)')
    }
  }

  return fails
}

/**
 * F1 guards, on `deckHtml.ts`, runnable on a mutated string so the negative control below
 * can prove them. The scale must be measured from the page, and a 1920x1080 page must skip
 * the wrapper entirely (byte-identical srcdoc).
 */
function checkDeckScale(s) {
  const fails = []
  if (!s.includes('function declaredPagePx(')) fails.push('F1: no declaredPagePx helper (page size must be measured, not assumed)')
  if (!s.includes('Math.min(CARD_THUMB_W / pageW, CARD_THUMB_H / pageH)')) {
    fails.push('F1: scale is not derived from the measured page size (contain formula missing)')
  }
  if (!s.includes('pageW !== CARD_THUMB_W || pageH !== CARD_THUMB_H')) {
    fails.push('F1: 1920x1080 pages are not skipped — the byte-identical guarantee is gone')
  }
  if (!s.includes('ft-card-thumb-page')) fails.push('F1: no scaled page wrapper in the srcdoc')
  if (/scale\(1\.5\)/.test(s)) fails.push('F1: hardcoded scale(1.5) — must be computed from the page')
  return fails
}
const origFails = checkSource(src)
assert(origFails.length === 0, `ArtifactChatCard.tsx source guards: ${origFails.join('; ')}`)
assert(rootTagOf(src).startsWith('<div'), 'card root element is a <div>')
assert(!/previewSnippet/.test(src), 'previewSnippet (whole call chain) is gone')
assert(!/<FormatGlyph/.test(src), 'FormatGlyph is gone')

// ---- F1 source guards on the real deckHtml.ts ----
const deckFails = checkDeckScale(deckSrc)
assert(deckFails.length === 0, `deckHtml.ts F1 guards: ${deckFails.join('; ')}`)

// ---- assertions: CSS overlay guards on the real App.css ----
const cssFails = checkCss(css)
assert(cssFails.length === 0, `App.css overlay guards: ${cssFails.join('; ')}`)
assert(
  /\.ft-artifact-card-name\s*\{[\s\S]*?pointer-events:\s*none/.test(css),
  '.ft-artifact-card-name rule pins pointer-events: none',
)

// ---- QA-1029b Lane G: user-bubble attachment group must not shrink-wrap the card ----
// Named assertions on the real App.css, one per clause, so a mutation reds by name.
const laneGRule = css.match(/\.ft-bubble-wrap-user\s+\.ft-attachment-card-group\s*\{[\s\S]*?\}/)?.[0] ?? ''
assert(laneGRule !== '', 'G1: .ft-bubble-wrap-user .ft-attachment-card-group rule exists')
assert(
  /\bwidth:\s*\d+(\.\d+)?px/.test(laneGRule),
  'G1: user-bubble attachment group sets a DEFINITE width (percentage widths collapse: measured 4px)',
)
assert(/\bmax-width:\s*100%/.test(laneGRule), 'G1: user-bubble attachment group clamps with max-width: 100%')
assert(
  /\.ft-artifact-card\s*\{[\s\S]*?\bwidth:\s*100%[\s\S]*?aspect-ratio:\s*16\s*\/\s*9[\s\S]*?container-type:\s*inline-size/.test(css),
  'G2: .ft-artifact-card keeps width: 100% + aspect-ratio: 16 / 9 + container-type: inline-size',
)
assert(
  /\.ft-bubble-wrap-user\s*\{[\s\S]*?align-items:\s*flex-end/.test(css),
  'G3: .ft-bubble-wrap-user keeps align-items: flex-end (text bubble still hugs the right edge)',
)
// the group must NOT be styled via the wrap's align-items (that would move the text bubble);
// [^}]* keeps this inside the one rule body — [\s\S]*? would run past `}` into later rules.
assert(
  !/\.ft-bubble-wrap-user\s*\{[^}]*align-items:\s*stretch/.test(css),
  'G4: the wrap itself is untouched — stretch belongs on the group, not .ft-bubble-wrap-user',
)

// ---- assertion 6: really run T1's function on a 2-page fixture ----
const FIXTURE = `<!DOCTYPE html>
<html>
<head><style>section.slide{width:1920px;height:1080px}</style></head>
<body>
  <section class="slide is-active"><div><h1>PAGE-ONE-MARKER</h1></div></section>
  <section class="slide"><div><h1>PAGE-TWO-MARKER</h1></div></section>
</body>
</html>`

async function runThumbBuilder() {
  let mod
  try {
    mod = await import('../output/editors/deckHtml.ts')
  } catch (e) {
    skip(`cannot import deckHtml.ts (${e.message}) — real-build assertion NOT run`)
    return
  }
  const fn = mod.buildHtmlCardThumbSrcDoc
  if (typeof fn !== 'function') {
    skip('T1 buildHtmlCardThumbSrcDoc is not exported yet (lane T1 pending) — real-build assertion NOT run')
    return
  }
  if (typeof globalThis.DOMParser === 'undefined') {
    try {
      const { parseHTML } = await import('linkedom')
      const park = parseHTML('<!DOCTYPE html><html><body></body></html>')
      globalThis.DOMParser = park.DOMParser
    } catch (e) {
      skip(`no global DOMParser and linkedom unavailable (${e.message}) — real-build assertion NOT run`)
      return
    }
  }
  if (typeof globalThis.DOMParser === 'undefined') {
    skip('no global DOMParser — real-build assertion NOT run')
    return
  }
  const out = fn(FIXTURE)
  assert(typeof out === 'string' && out.length > 0, 'T1 build returns a non-empty srcDoc for a 2-page fixture')
  assert(out.includes('PAGE-ONE-MARKER'), 'T1 srcDoc contains the cover page (PAGE-ONE-MARKER)')
  assert(!out.includes('PAGE-TWO-MARKER'), 'T1 srcDoc must NOT contain page 2 (PAGE-TWO-MARKER)')
}

await runThumbBuilder()

// ---- F1: a self-sized page (DeckModel 1280x720) is contained on the 1920x1080 surface ----
async function runDeckScale() {
  if (typeof globalThis.DOMParser === 'undefined') {
    try {
      const { parseHTML } = await import('linkedom')
      const park = parseHTML('<!DOCTYPE html><html><body></body></html>')
      globalThis.DOMParser = park.DOMParser
    } catch (e) {
      skip(`no global DOMParser and linkedom unavailable (${e.message}) — F1 scale assertion NOT run`)
      return
    }
  }
  let fn
  try {
    const mod = await import('../output/editors/deckHtml.ts')
    fn = mod.buildHtmlCardThumbSrcDoc
  } catch (e) {
    skip(`cannot import deckHtml.ts (${e.message}) — F1 scale assertion NOT run`)
    return
  }
  if (typeof fn !== 'function') {
    skip('buildHtmlCardThumbSrcDoc missing — F1 scale assertion NOT run')
    return
  }

  const pageHtml = (w, h, marker) =>
    '<!DOCTYPE html><html><head><style>.slide{}</style></head><body>' +
    `<section class="slide is-active" style="position:relative;width:${w}px;height:${h}px;background:#fff"><h1>${marker}</h1></section>` +
    '<section class="slide"><h1>PAGE-TWO</h1></section></body></html>'

  const readScale = (srcdoc) => {
    const doc = new globalThis.DOMParser().parseFromString(srcdoc, 'text/html')
    const el = doc.querySelector('#ft-card-thumb-page')
    if (!el) return null
    const st = el.getAttribute('style') ?? ''
    const w = Number(/(?:^|;)\s*width:\s*([0-9.]+)px/.exec(st)?.[1])
    const h = Number(/(?:^|;)\s*height:\s*([0-9.]+)px/.exec(st)?.[1])
    const s = Number(/transform:scale\(([0-9.]+)\)/.exec(st)?.[1])
    return { w, h, s, scaledW: w * s, scaledH: h * s }
  }

  // 16:9 1280x720 (the .pptx case) must fill the surface.
  const out1280 = fn(pageHtml(1280, 720, 'COVER-1280'))
  assert(out1280.includes('COVER-1280'), 'F1: the 1280x720 cover is missing from the srcdoc')
  assert(!out1280.includes('PAGE-TWO'), 'F1: only the cover page must be kept')
  const m1280 = readScale(out1280)
  assert(m1280 !== null, 'F1: a 1280x720 page must be wrapped for contain scaling')
  assert(Math.abs(m1280.s - 1.5) < 1e-9, `F1: 1280x720 scale must be measured as 1.5 (got ${m1280.s})`)
  assert(
    Math.abs(m1280.scaledW - 1920) < 0.5 && Math.abs(m1280.scaledH - 1080) < 0.5,
    `F1: scaled page ${m1280.scaledW}x${m1280.scaledH} must fill 1920x1080 (contain)`,
  )

  // The exact 1920x1080 page must NOT be wrapped (srcdoc stays as it was).
  const out1920 = fn(pageHtml(1920, 1080, 'COVER-1920'))
  assert(!out1920.includes('ft-card-thumb-stage') && !out1920.includes('ft-card-thumb-page'), 'F1: a 1920x1080 page must not be wrapped')

  // A page that never commits to a px box (the HTML deck's inset:0 .slide) must not be wrapped.
  const outCss = fn('<!DOCTYPE html><html><head><style>section.slide{width:1920px;height:1080px}</style></head><body><section class="slide is-active"><h1>COVER-CSS</h1></section></body></html>')
  assert(!outCss.includes('ft-card-thumb-page'), 'F1: a page with no declared px size must not be wrapped')

  // 3:4 portrait must contain (letterbox), never stretch.
  const mPortrait = readScale(fn(pageHtml(960, 1280, 'COVER-PORTRAIT')))
  assert(mPortrait !== null, 'F1: a 960x1280 page must still be wrapped')
  assert(
    mPortrait.scaledW <= 1920.5 && mPortrait.scaledH <= 1080.5 &&
      (Math.abs(mPortrait.scaledH - 1080) < 0.5 || Math.abs(mPortrait.scaledW - 1920) < 0.5),
    `F1: portrait ${mPortrait.scaledW}x${mPortrait.scaledH} must contain inside 1920x1080`,
  )
  assert(
    Math.abs(mPortrait.scaledW / mPortrait.scaledH - 960 / 1280) < 1e-3,
    'F1: portrait must keep its aspect ratio (等比)',
  )

  console.log(`F1 scale: 1280x720 -> ${m1280.scaledW}x${m1280.scaledH} @${m1280.s}; portrait -> ${mPortrait.scaledW}x${mPortrait.scaledH} @${mPortrait.s}`)
}
await runDeckScale()

// ---- assertion 7: really run L1's doc/table builder on real payloads ----
async function runDocThumbBuilder() {
  let mod
  try {
    mod = await import('./docCardThumb.ts')
  } catch (e) {
    skip(`cannot import docCardThumb.ts (${e.message}) — doc/table build assertion NOT run`)
    return
  }
  const build = mod.buildDocCardThumbSrcDoc
  const toHtml = mod.docCardThumbHtml
  if (typeof build !== 'function' || typeof toHtml !== 'function') {
    skip('L1 docCardThumb exports missing — doc/table build assertion NOT run')
    return
  }
  const mdHtml = toHtml({ format: 'document', markdown: '# Title\n\nHello *world*' })
  assert(typeof mdHtml === 'string' && mdHtml.length > 0, 'L1 docCardThumbHtml returns non-empty HTML for a markdown document')
  const mdSrcDoc = build(mdHtml)
  assert(typeof mdSrcDoc === 'string' && mdSrcDoc.length > 0, 'L1 buildDocCardThumbSrcDoc returns a non-empty srcDoc')
  assert(mdSrcDoc.includes('640px') && mdSrcDoc.includes('360px'), 'L1 doc srcDoc contains the 640x360 surface marker')
  const tableHtml = toHtml({ format: 'spreadsheet', columns: ['A', 'B'], rows: [['1', '2']] })
  assert(typeof tableHtml === 'string' && tableHtml.includes('<table>'), 'L1 docCardThumbHtml returns a non-empty <table> for a spreadsheet payload')

  // word family (batch 2 wrote it; batch 3 adds the missing coverage)
  const wordHtml = toHtml({ format: 'word', markdown: '# Word Title\n\nWORD-BODY-MARKER' })
  assert(typeof wordHtml === 'string' && wordHtml.includes('Word Title') && wordHtml.includes('WORD-BODY-MARKER'), 'docCardThumbHtml renders the word family')

  // sheet family (SheetModel) — batch 2 wrote it; batch 3 adds the missing coverage
  const SHEET_FIXTURE = {
    version: 1,
    sheets: [{ name: 'S', maxRow: 0, maxCol: 0, cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'SHEET-MODEL-MARKER' } }] }],
  }
  const sheetHtml = toHtml({ format: 'sheet', sheet: SHEET_FIXTURE })
  assert(typeof sheetHtml === 'string' && sheetHtml.includes('<table>') && sheetHtml.includes('SHEET-MODEL-MARKER'), 'docCardThumbHtml renders the sheet family (SheetModel → table)')

  // doc family (DocModel, lane L2) — must land on the 640 surface
  const DOC_FIXTURE = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'DOC-MODEL-MARKER' }] }] }
  const docHtml = toHtml({ format: 'doc', doc: DOC_FIXTURE })
  assert(typeof docHtml === 'string' && docHtml.includes('DOC-MODEL-MARKER'), 'docCardThumbHtml renders the doc family (DocModel)')
  assert(build(docHtml).includes('640px'), 'DocModel srcDoc rides the 640px surface')
  assert(toHtml({ format: 'deck', deck: {} }) === '', 'docCardThumbHtml must NOT render a deck (deck belongs to the 1920 surface)')

  // deck family (DeckModel, lane L2) — deckCardThumbHtml → 1920 surface
  const deckFn = mod.deckCardThumbHtml
  if (typeof deckFn !== 'function') {
    skip('deckCardThumbHtml not exported — deck-model assertion NOT run')
  } else {
    const DECK_FIXTURE = {
      version: 1,
      width: 1280,
      height: 720,
      slides: [{ bg: '#fff', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['DECK-MODEL-MARKER'], kind: 'text' }] }],
    }
    const deckHtml = deckFn({ format: 'deck', deck: DECK_FIXTURE })
    assert(typeof deckHtml === 'string' && deckHtml.includes('DECK-MODEL-MARKER'), 'deckCardThumbHtml renders a DeckModel')
    assert(deckFn({ format: 'html', html: '<div>HTML-MARKER</div>' }).includes('HTML-MARKER'), 'deckCardThumbHtml passes html content through')
    assert(deckFn({ format: 'document', markdown: '# x' }) === '', 'deckCardThumbHtml must not render a document family')
  }
}
await runDocThumbBuilder()

// ---- negative control: removing sandbox="" must turn assertion 3 red ----
const unsandboxed = src.replace('sandbox=""', 'sandbox="allow-scripts allow-same-origin"')
assert(unsandboxed !== src, 'negative control actually mutated the source')
const nFails = checkSource(unsandboxed)
assert(nFails.some((f) => f.includes('sandbox=""')), `negative control: dropped sandbox="" must fail the guard (got: ${nFails.join('; ')})`)

// ---- second negative control: re-adding a deleted token must turn assertion 1 red ----
const reglyphed = src.replace('className="ft-artifact-card"', 'className="ft-artifact-card" data-x={<FormatGlyph />}')
assert(reglyphed !== src, 'negative control #2 actually mutated the source')
assert(checkSource(reglyphed).some((f) => f.includes('FormatGlyph')), 'negative control #2: re-added FormatGlyph must fail the guard')

// ---- third negative control: dropping the card-name span must fail the overlay guard by name ----
const noName = src.replace(/<span className="ft-artifact-card-name">\{displayTitle\}<\/span>/, '')
assert(noName !== src, 'negative control #3 actually mutated the source')
assert(
  checkSource(noName).some((f) => f.includes('ft-artifact-card-name')),
  'negative control #3: removed card-name span must fail the overlay guard',
)

// ---- F1 negative control: dropping the 1920x1080 skip must red by name ----
const noSkip = deckSrc.replace('pageW !== CARD_THUMB_W || pageH !== CARD_THUMB_H', 'true')
assert(noSkip !== deckSrc, 'F1 negative control actually mutated the source')
const ncDeck = checkDeckScale(noSkip)
assert(
  ncDeck.some((f) => f.includes('byte-identical')),
  `F1 negative control: dropped 1920x1080 skip must fail by name (got: ${ncDeck.join('; ')})`,
)

// ---- F1 negative control #2: hardcoding the scale must red by name ----
const hardScale = deckSrc.replace(
  'Math.min(CARD_THUMB_W / pageW, CARD_THUMB_H / pageH)',
  '1.5',
).replace('pageW !== CARD_THUMB_W || pageH !== CARD_THUMB_H', 'true')
const ncDeck2 = checkDeckScale(hardScale)
assert(
  ncDeck2.some((f) => f.includes('derived from the measured page size')) || ncDeck2.some((f) => f.includes('hardcoded scale')),
  `F1 negative control #2: a hardcoded scale must fail by name (got: ${ncDeck2.join('; ')})`,
)

// ---- fourth negative control: dropping the .ft-artifact-card-name CSS rule must fail the CSS guard ----
const noNameCss = css.replace(/\.ft-artifact-card-name\s*\{[\s\S]*?\}/, '')
assert(noNameCss !== css, 'negative control #4 actually mutated the CSS')
assert(
  checkCss(noNameCss).some((f) => f.includes('ft-artifact-card-name')),
  'negative control #4: removed .ft-artifact-card-name rule must fail the CSS guard',
)

// ---- fifth negative control: removing the doc fallback must fail by name ----
const noDocFallback = src.replace(/docCardThumbHtml/g, '')
assert(noDocFallback !== src, 'negative control #5 actually mutated the source')
const noDocFails = checkSource(noDocFallback)
assert(
  noDocFails.some((f) => f.includes('docCardThumbHtml')),
  `negative control #5: dropped docCardThumbHtml must fail the guard by name (got: ${noDocFails.join('; ')})`,
)
console.log(
  `NEGCTL #5 docCardThumbHtml removed -> ${noDocFails.filter((f) => /docCardThumbHtml|buildDocCardThumbSrcDoc|--ft-card-thumb-w/.test(f)).join('; ')}`,
)

// ---- sixth negative control: removing the thumb-width CSS var must fail by name ----
const noThumbVar = css.replace('var(--ft-card-thumb-w, 1920px)', '1920px')
assert(noThumbVar !== css, 'negative control #6 actually mutated the CSS')
const noThumbFails = checkCss(noThumbVar)
assert(
  noThumbFails.some((f) => f.includes('--ft-card-thumb-w')),
  `negative control #6: dropped --ft-card-thumb-w must fail the CSS guard by name (got: ${noThumbFails.join('; ')})`,
)
console.log(`NEGCTL #6 --ft-card-thumb-w var dropped -> ${noThumbFails.join('; ')}`)

// ---- eighth negative control: deleting Lane G's scoped rule must red by name ----
const noUserGroup = css.replace(/\.ft-bubble-wrap-user\s+\.ft-attachment-card-group\s*\{[\s\S]*?\}/, '')
assert(noUserGroup !== css, 'negative control #8 actually mutated the CSS')
const noUserGroupFails = checkCss(noUserGroup)
assert(
  noUserGroupFails.some((f) => f.includes('shrink-wraps to ~4px')),
  `negative control #8: deleted Lane G rule must fail by name (got: ${noUserGroupFails.join('; ')})`,
)
console.log(`NEGCTL #8 lane-G rule deleted -> ${noUserGroupFails.join('; ')}`)

// ---- seventh negative control: dropping the kind-by-format guard must fail by name ----
// QA14 D: the guard now also accepts the deck-format branch (isDeckArtifact || ...), so the
// mutation targets the payload-type test itself instead of the whole assignment.
const noKindGate = src.replace("c.type === 'html' || c.type === 'deck'", 'true')
assert(noKindGate !== src, 'negative control #7 actually mutated the source')
const noKindFails = checkSource(noKindGate)
assert(
  noKindFails.some((f) => f.includes('payload type')),
  `negative control #7: dropped kind-by-format guard must fail by name (got: ${noKindFails.join('; ')})`,
)
console.log(`NEGCTL #7 kind-by-format guard dropped -> ${noKindFails.filter((f) => f.includes('payload type')).join('; ')}`)

console.log(`PASSED ${n} assertions` + (skips > 0 ? ` (${skips} skipped — SKIPS ARE NOT PASSES)` : ''))
