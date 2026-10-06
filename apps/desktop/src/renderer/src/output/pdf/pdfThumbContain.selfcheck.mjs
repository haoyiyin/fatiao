// Selfcheck for the PDF chat-card thumbnail contain fit (lane L1, batch 4).
//
// Two layers, both against the real artifacts:
//   1. GEOMETRY — the exported pure `containSize` (what PdfThumb calls at runtime),
//      asserted on real page shapes (A4 / Letter / 4:3 / 16:9 / landscape / square)
//      plus a sweep that proves "fits inside" and "one axis touches" for every combo.
//   2. SOURCE GUARDS — PdfViewer.tsx / PdfViewer.css must still compute the fit from
//      measured geometry; the old crop recipe (`scale:0.3`, `height:auto`) must be gone.
// Negative controls mutate the source IN MEMORY and must turn the guards red by name.
//
// Run: node --import tsx apps/desktop/src/renderer/src/output/pdf/pdfThumbContain.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const viewerFile = join(here, 'PdfViewer.tsx')
const cssFile = join(here, 'PdfViewer.css')
const fitFile = join(here, 'pdfThumbFit.ts')

const viewerSrc = readFileSync(viewerFile, 'utf8')
const cssSrc = readFileSync(cssFile, 'utf8')
const fitSrc = readFileSync(fitFile, 'utf8')

const { containSize } = await import('./pdfThumbFit.ts')

let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

const EPS = 1e-9
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol

// ── 1. geometry ────────────────────────────────────────────────────────────

// Real page shapes (pdf.js units = PDF points at scale 1).
const PAGES = {
  A4: { w: 595.28, h: 841.89 },
  Letter: { w: 612, h: 792 },
  fourThree: { w: 800, h: 600 },
  sixteenNine: { w: 960, h: 540 },
  landscape: { w: 1600, h: 600 },
  square: { w: 500, h: 500 },
}
// Two representative thumb boxes: the card at max width and a narrower one.
const BOXES = {
  cardFull: { w: 440, h: 218 },
  cardNarrow: { w: 300, h: 149 },
}

for (const [pName, page] of Object.entries(PAGES)) {
  for (const [bName, box] of Object.entries(BOXES)) {
    const fit = containSize(box, page)
    assert(fit !== null, `containSize(${bName}, ${pName}) must not be null`)
    // never crops: both axes inside the measured box
    assert(fit.w <= box.w + EPS, `${pName} in ${bName}: width ${fit.w} must fit ${box.w}`)
    assert(fit.h <= box.h + EPS, `${pName} in ${bName}: height ${fit.h} must fit ${box.h}`)
    // aspect preserved (that is what makes it "not stretched")
    assert(
      near(fit.w / fit.h, page.w / page.h, 1e-9),
      `${pName} in ${bName}: aspect ${fit.w / fit.h} must equal page ${page.w / page.h}`,
    )
    // contain = largest fit: one axis touches the box edge (no unused margin)
    const fill = Math.max(fit.w / box.w, fit.h / box.h)
    assert(near(fill, 1, 1e-9), `${pName} in ${bName}: fill ${fill} must be exactly 1 (contain)`)
  }
}

// Explicit per-shape expectations: which axis is the limiting one.
const a4 = containSize(BOXES.cardFull, PAGES.A4)
assert(near(a4.h, BOXES.cardFull.h), 'A4 portrait is height-limited (fills 218, letterboxed on width)')
assert(near(a4.w, PAGES.A4.w * (BOXES.cardFull.h / PAGES.A4.h), 1e-6), 'A4 width = pageW * (218/pageH)')
const wide = containSize(BOXES.cardFull, PAGES.landscape)
assert(near(wide.w, BOXES.cardFull.w), '1600x600 landscape is width-limited (fills 440)')
assert(wide.h < BOXES.cardFull.h, '1600x600 landscape leaves vertical letterbox')

// Degenerate geometry → null (caller keeps the canvas untouched; never NaN/0px).
for (const [box, page] of [
  [{ w: 0, h: 100 }, PAGES.A4],
  [{ w: 100, h: 0 }, PAGES.A4],
  [{ w: -1, h: 10 }, PAGES.A4],
  [BOXES.cardFull, { w: 0, h: 10 }],
  [BOXES.cardFull, { w: 10, h: 0 }],
  [BOXES.cardFull, { w: NaN, h: 10 }],
]) {
  assert(containSize(box, page) === null, `degenerate box/page must return null: ${JSON.stringify([box, page])}`)
}

// ── 2. source guards ───────────────────────────────────────────────────────

/** All the ways PdfViewer could go back to cropping / stretching. Returns offenders. */
function viewerProblems(src) {
  const out = []
  if (!/from '\.\/pdfThumbFit'/.test(src)) out.push('PdfViewer does not import the contain fit helper')
  if (!/containSize\(/.test(src)) out.push('PdfViewer never calls containSize — the fit is not computed')
  if (/scale:\s*0\.3/.test(src)) out.push('PdfViewer still renders at a hard-coded scale: 0.3')
  if (/\.style\.height\s*=\s*'auto'/.test(src)) out.push('canvas height is back to auto — the page grows and gets cropped')
  if (/\.style\.width\s*=\s*'100%'/.test(src)) out.push('canvas width is back to 100% — the page is stretched')
  if (!/getViewport\(\{\s*scale:\s*1\s*\}\)/.test(src)) out.push('page is no longer measured at 1:1 (fit aspect must come from the page)')
  if (!/ResizeObserver/.test(src)) out.push('thumb box is not measured — the fit cannot come from real geometry')
  if (!/containSize\(boxSize,\s*pageSize\)/.test(src)) out.push('the fit is not derived from the measured box + page size')
  return out
}
const offenders = viewerProblems(viewerSrc)
assert(offenders.length === 0, `PdfViewer.tsx guards: ${offenders.join('; ')}`)

assert(
  /\.ft-pdf-thumb-canvas\s*\{[^}]*flex:\s*0 0 auto/.test(cssSrc),
  'PdfViewer.css: the fitted canvas must not be shrunk by its centred flex parent',
)
assert(
  /\.ft-pdf-thumb\s*\{[^}]*overflow:\s*hidden/.test(cssSrc),
  'PdfViewer.css: .ft-pdf-thumb keeps overflow:hidden as a safety net',
)
assert(
  /export function containSize/.test(fitSrc) && /Math\.min\(/.test(fitSrc),
  'pdfThumbFit.ts: contain must be Math.min over both axis scales',
)

// Negative controls: each mutation must be caught by name (in-memory, no file touched).
const NEG = [
  ['hard-coded render scale', (s) => s.replace(/getViewport\(\{\s*scale:\s*1\s*\}\)/, 'getViewport({ scale: 0.3 })')],
  ['canvas stretched back to width:100%', (s) => s.replace('const fit = containSize(boxSize, pageSize)', "canvas.style.width = '100%'; const fit = containSize(boxSize, pageSize)")],
  ['canvas height:auto (crop)', (s) => s.replace('const fit = containSize(boxSize, pageSize)', "canvas.style.height = 'auto'; const fit = containSize(boxSize, pageSize)")],
  ['fit not computed', (s) => s.replace('const fit = containSize(boxSize, pageSize)', 'const fit = boxSize')],
  ['no ResizeObserver', (s) => s.replace(/ResizeObserver/g, 'NotAnObserver')],
]
NEG.forEach(([label, mutate], i) => {
  const mutated = mutate(viewerSrc)
  assert(mutated !== viewerSrc, `NEGCTL setup: ${label} mutation was a no-op`)
  const probs = viewerProblems(mutated)
  assert(probs.length > 0, `NEGCTL #${i + 1} ${label} -> guard must turn red`)
})

// ── 3. measurement table (raw, for the lane report) ─────────────────────────
console.log('page           pageW x pageH   box      -> fit        fillX    fillY    axis')
for (const [pName, page] of Object.entries(PAGES)) {
  const box = BOXES.cardFull
  const fit = containSize(box, page)
  const fx = fit.w / box.w
  const fy = fit.h / box.h
  const axis = near(fx, 1, 1e-9) ? 'width' : 'height'
  console.log(
    `${pName.padEnd(14)} ${String(page.w).padStart(6)} x ${String(page.h).padEnd(7)} ${box.w}x${box.h} -> ` +
      `${fit.w.toFixed(1).padStart(6)} x ${fit.h.toFixed(1).padEnd(6)} ${fx.toFixed(3)}    ${fy.toFixed(3)}    ${axis}`,
  )
}
console.log(`containSize asserts=${n}`)
console.log(`PASSED ${n} assertions`)
