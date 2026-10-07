// Selfcheck for the image chat-card thumbnail + the shared pill band (lane L2, batch 4).
//
// Pure-CSS lane, so the gate is a source guard over App.css + ArtifactChatCard.tsx with
// numeric assertions on the pill geometry the CSS declares. The real-renderer facts
// (computed `object-fit`, computed band height, pill↔pixel clearance) are asserted by
// lane L3's Electron e2e over live DOM.
//
// Rules under test:
//   * `.ft-artifact-card-thumb-img img` letterboxes (`object-fit: contain`), never crops.
//   * the media thumb box reserves the pill band, and the band is DERIVED from the pill's
//     own CSS geometry (no literal band px anywhere).
//   * `.ft-artifact-card-name` reads the same variables (single source, cannot drift).
//   * `--ft-card-thumb-w` is set only for the iframe face.
//
// Run: node --import tsx apps/desktop/src/renderer/src/chat/imageThumbContain.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cssFile = join(here, '..', 'App.css')
const cardFile = join(here, 'ArtifactChatCard.tsx')
const css = readFileSync(cssFile, 'utf8')
const cardSrc = readFileSync(cardFile, 'utf8')

let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Body of the (single) rule whose selector is exactly `sel`. */
function rule(cssText, sel) {
  const m = new RegExp(esc(sel) + '\\s*\\{([^}]*)\\}').exec(cssText)
  return m ? m[1] : null
}

const cardBlock = rule(css, '.ft-artifact-card')
const nameBlock = rule(css, '.ft-artifact-card-name')
const mediaBlock = rule(css, '.ft-artifact-card-thumb-img')
const imgBlock = rule(css, '.ft-artifact-card-thumb-img img')

assert(cardBlock !== null, 'App.css must define .ft-artifact-card')
assert(nameBlock !== null, 'App.css must define .ft-artifact-card-name')
assert(mediaBlock !== null, 'App.css must define .ft-artifact-card-thumb-img')
assert(imgBlock !== null, 'App.css must define .ft-artifact-card-thumb-img img')

// ── geometry single source ─────────────────────────────────────────────────
const VAR_NAMES = [
  '--ft-card-pill-top',
  '--ft-card-pill-pad-y',
  '--ft-card-pill-font-size',
  '--ft-card-pill-line-ratio',
  '--ft-card-pill-h',
  '--ft-card-pill-band',
]
for (const v of VAR_NAMES) {
  assert(new RegExp(esc(v) + '\\s*:').test(cardBlock), `App.css: .ft-artifact-card must declare ${v}`)
}
const pxVar = (name, block) => {
  const m = new RegExp(esc(name) + '\\s*:\\s*([0-9.]+)px').exec(block)
  return m ? parseFloat(m[1]) : null
}
const unitVar = (name, block) => {
  const m = new RegExp(esc(name) + '\\s*:\\s*([0-9.]+)\\s*;').exec(block)
  return m ? parseFloat(m[1]) : null
}
const pillTop = pxVar('--ft-card-pill-top', cardBlock)
const pillPadY = pxVar('--ft-card-pill-pad-y', cardBlock)
const pillFontPx = pxVar('--ft-card-pill-font-size', cardBlock)
const pillLineRatio = unitVar('--ft-card-pill-line-ratio', cardBlock)
assert(pillTop > 0 && pillPadY > 0 && pillFontPx > 0 && pillLineRatio > 0, 'pill geometry vars must be positive numbers')

const pillHDecl = /--ft-card-pill-h:\s*calc\(([^;]*)\)/.exec(cardBlock)
assert(pillHDecl !== null, 'pill height must be a calc(), not a literal')
for (const dep of ['--ft-card-pill-pad-y', '--ft-card-pill-font-size', '--ft-card-pill-line-ratio']) {
  assert(pillHDecl[1].includes(`var(${dep})`), `pill height calc must derive from var(${dep})`)
}

const bandDecl = /--ft-card-pill-band:\s*calc\(([^;]*)\)/.exec(cardBlock)
assert(bandDecl !== null, 'pill band must be a calc(), not a literal')
assert(!/[0-9.]+px/.test(bandDecl[1]), `pill band must not contain a literal px value (got: ${bandDecl[1]})`)
assert(
  bandDecl[1].includes('var(--ft-card-pill-top)') && bandDecl[1].includes('var(--ft-card-pill-h)'),
  'pill band must derive from the pill top inset + pill height',
)

// Evaluate the CSS numbers: band must clear the pill's own bottom edge.
const pillH = 2 * pillPadY + pillFontPx * pillLineRatio
const band = 2 * pillTop + pillH
assert(Math.abs(pillH - 21) < 1e-9, `pill height must evaluate from its parts (got ${pillH})`)
assert(Math.abs(band - 37) < 1e-9, `pill band must equal 2*top + pillH (got ${band})`)
assert(band > pillTop + pillH, `band (${band}) must exceed pill bottom (${pillTop + pillH}) — otherwise the pill sits on content`)

// ── the pill actually consumes those vars ──────────────────────────────────
assert(
  new RegExp('top:\\s*var\\(--ft-card-pill-top\\)').test(nameBlock),
  '.ft-artifact-card-name must position with var(--ft-card-pill-top)',
)
assert(
  /padding:\s*var\(--ft-card-pill-pad-y\)/.test(nameBlock),
  '.ft-artifact-card-name vertical padding must come from var(--ft-card-pill-pad-y)',
)
assert(
  /font-size:\s*var\(--ft-card-pill-font-size\)/.test(nameBlock),
  '.ft-artifact-card-name font-size must come from var(--ft-card-pill-font-size)',
)
assert(
  /line-height:\s*var\(--ft-card-pill-line-ratio\)/.test(nameBlock),
  '.ft-artifact-card-name line-height must come from var(--ft-card-pill-line-ratio)',
)

// ── media thumb: reserve the band, letterbox the image ─────────────────────
assert(
  /padding-top:\s*var\(--ft-card-pill-band\)/.test(mediaBlock),
  '.ft-artifact-card-thumb-img must reserve the pill band via padding-top: var(--ft-card-pill-band)',
)
assert(/box-sizing:\s*border-box/.test(mediaBlock), 'the band must shrink the content box (box-sizing: border-box)')
assert(
  /object-fit:\s*contain/.test(imgBlock),
  '.ft-artifact-card-thumb-img img must letterbox (object-fit: contain)',
)
assert(
  !/object-fit:\s*cover/.test(imgBlock),
  '.ft-artifact-card-thumb-img img must not crop (object-fit: cover is back)',
)
assert(!/height:\s*auto/.test(imgBlock), 'the image box must not fall back to height:auto (breaks the contain box)')

// ── source guards on the card component ────────────────────────────────────
function cardProblems(src) {
  const out = []
  if (!/--ft-card-thumb-w/.test(src)) out.push('ArtifactChatCard no longer sets --ft-card-thumb-w')
  if (!/!pdfSrc && !imageSrc && !thumbImgSrc && htmlSource/.test(src)) {
    out.push('--ft-card-thumb-w is not gated to the iframe face (pdf/image/thumb consume nothing from it)')
  }
  if (!/ft-artifact-card-thumb ft-artifact-card-thumb-img/.test(src)) {
    out.push('the media thumb wrapper class changed — App.css band target is stale')
  }
  return out
}
const probs = cardProblems(cardSrc)
assert(probs.length === 0, `ArtifactChatCard.tsx guards: ${probs.join('; ')}`)

// In-memory negative controls — each must turn the guard red by name.
function ncCss(label, re, repl, probe) {
  const mutated = css.replace(re, repl)
  assert(mutated !== css, `NEGCTL setup: ${label} mutation was a no-op`)
  assert(probe(mutated), `NEGCTL ${label} -> guard must turn red`)
}
ncCss('img object-fit back to cover', /object-fit:\s*contain; \/\* letterbox/, 'object-fit: cover; /* letterbox', (m) =>
  /object-fit:\s*cover/.test(rule(m, '.ft-artifact-card-thumb-img img') || ''),
)
ncCss('media thumb band removed', /padding-top:\s*var\(--ft-card-pill-band\);/, '', (m) =>
  !/padding-top:\s*var\(--ft-card-pill-band\)/.test(rule(m, '.ft-artifact-card-thumb-img') || ''),
)
ncCss('band hard-coded to a literal px', /--ft-card-pill-band:\s*calc\([^;]*\)/, '--ft-card-pill-band: 30px', (m) => {
  const decl = /--ft-card-pill-band:\s*calc\(([^;]*)\)/.exec(rule(m, '.ft-artifact-card') || '')
  return decl === null || /[0-9.]+px/.test(decl[1])
})
ncCss('pill stops using its own top var', /top:\s*var\(--ft-card-pill-top\)/, 'top: 8px', (m) =>
  !/top:\s*var\(--ft-card-pill-top\)/.test(rule(m, '.ft-artifact-card-name') || ''),
)
{
  const mutatedSrc = cardSrc.replace(/!pdfSrc && !imageSrc && !thumbImgSrc && htmlSource/, 'htmlSource')
  assert(mutatedSrc !== cardSrc, 'NEGCTL setup: thumb-var gate mutation was a no-op')
  assert(cardProblems(mutatedSrc).length > 0, 'NEGCTL thumb var ungated on the iframe face -> guard must turn red')
}

console.log(
  `pill top=${pillTop} padY=${pillPadY} font=${pillFontPx} ratio=${pillLineRatio} -> pillH=${pillH} band=${band}`,
)
console.log(`PASSED ${n} assertions`)
