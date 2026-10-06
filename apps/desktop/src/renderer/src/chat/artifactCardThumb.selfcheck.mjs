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
const src = readFileSync(cardFile, 'utf8')
const css = readFileSync(cssFile, 'utf8')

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

  return fails
}

// ---- assertion 1-5: source guards on the real file ----
const origFails = checkSource(src)
assert(origFails.length === 0, `ArtifactChatCard.tsx source guards: ${origFails.join('; ')}`)
assert(rootTagOf(src).startsWith('<div'), 'card root element is a <div>')
assert(!/previewSnippet/.test(src), 'previewSnippet (whole call chain) is gone')
assert(!/<FormatGlyph/.test(src), 'FormatGlyph is gone')

// ---- assertions: CSS overlay guards on the real App.css ----
const cssFails = checkCss(css)
assert(cssFails.length === 0, `App.css overlay guards: ${cssFails.join('; ')}`)
assert(
  /\.ft-artifact-card-name\s*\{[\s\S]*?pointer-events:\s*none/.test(css),
  '.ft-artifact-card-name rule pins pointer-events: none',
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

// ---- fourth negative control: dropping the .ft-artifact-card-name CSS rule must fail the CSS guard ----
const noNameCss = css.replace(/\.ft-artifact-card-name\s*\{[\s\S]*?\}/, '')
assert(noNameCss !== css, 'negative control #4 actually mutated the CSS')
assert(
  checkCss(noNameCss).some((f) => f.includes('ft-artifact-card-name')),
  'negative control #4: removed .ft-artifact-card-name rule must fail the CSS guard',
)

console.log(`PASSED ${n} assertions` + (skips > 0 ? ` (${skips} skipped — SKIPS ARE NOT PASSES)` : ''))
