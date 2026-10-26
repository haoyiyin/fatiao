#!/usr/bin/env node
/**
 * CSS geometry guards for two layout bugs that only a real window could show.
 *
 * These are static assertions on App.css because the failure mode is a CSS
 * combination, not a value any TS unit can compute:
 *
 *  (1) RTL heatmap. `.ft-heatmap-month` is positioned with `left: calc(--wk * pitch)`,
 *      i.e. physical coordinates, while `margin-left: 30px` on the label strip and the
 *      flex column order flip under [dir=rtl]. Measured in the app at [dir=rtl]:
 *      the column grid started at x=810 while the month labels stayed at x=-200 —
 *      every label ~1000px from its own column, 6 of 13 labels inside the panel.
 *      The fix pins the INNER boxes to ltr; the scroller must keep the document
 *      direction because heatmapPin.ts pins the newest week at -max under rtl.
 *
 *  (2) Hero clipping. `.ft-new-task .ft-hero` is a scroll container with
 *      `justify-content: center`. When the content is taller than the box, centring
 *      puts the first child ABOVE the top edge and `scrollTop` cannot go negative,
 *      so the heading is unreachable. Measured at 900x670: title 23px above the
 *      hero's top; at 800x560 the clip grew to 98px and scrolling never reached it.
 *      The fix centres with `margin:auto` on the first/last child instead, which
 *      falls back to top-aligned scrolling once the content overflows.
 *
 * Run: node apps/desktop/src/renderer/src/chat/heatmapRtlHero.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CSS = readFileSync(join(HERE, '..', 'App.css'), 'utf-8')

/** Every declaration block whose selector list contains the given selector. */
function rulesFor(selector) {
  const out = []
  // naive but sufficient: "<selector list> { <body> }" pairs, comments stripped first
  const src = CSS.replace(/\/\*[\s\S]*?\*\//g, '')
  const re = /([^{}]+)\{([^{}]*)\}/g
  let m
  while ((m = re.exec(src)) !== null) {
    const selectors = m[1].split(',').map((s) => s.trim())
    if (selectors.includes(selector)) out.push(m[2])
  }
  return out
}

function prop(selector, name) {
  for (const body of rulesFor(selector)) {
    const mm = body.match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`))
    if (mm) return mm[1].trim()
  }
  return undefined
}

let failed = 0
function check(label, cond, detail) {
  if (cond) console.log(`PASS ${label}`)
  else { failed++; console.log(`FAIL ${label}${detail ? ` — ${detail}` : ''}`) }
}

// ── (1) the RTL heatmap pins its inner boxes to ltr ──────────────────────────
const innerBoxes = ['.ft-heatmap-body', '.ft-heatmap-months', '.ft-heatmap-weekdays', '.ft-heatmap-columns']
for (const sel of innerBoxes) {
  const dir = prop(`[dir='rtl'] ${sel}`, 'direction')
  check(`[dir=rtl] ${sel} is pinned to direction:ltr (it positions with left:)`, dir === 'ltr', String(dir))
}
// the label text itself follows the document direction
check(
  "[dir=rtl] .ft-heatmap-month keeps its text direction",
  prop("[dir='rtl'] .ft-heatmap-month", 'direction') === 'rtl',
  String(prop("[dir='rtl'] .ft-heatmap-month", 'direction')),
)
// the SCROLLER must NOT be pinned: heatmapPin.ts pins the newest week at -max under rtl
check(
  "[dir=rtl] .ft-heatmap-scroll is left on the document direction (heatmapPin relies on rtl)",
  prop("[dir='rtl'] .ft-heatmap-scroll", 'direction') === undefined,
  String(prop("[dir='rtl'] .ft-heatmap-scroll", 'direction')),
)
// QA-1026 §2: the weekday gutter is now a SIBLING of the scroller
// (.ft-heatmap-gutter), so the label strip must NOT reserve its width again —
// that 30px became a double offset once the gutter moved out. The gutter box
// itself carries the width now (22px weekday box + 8px gap).
check(
  '.ft-heatmap-months does not reserve the gutter width (gutter is a sibling now)',
  prop('.ft-heatmap-months', 'margin-left') === '0',
  String(prop('.ft-heatmap-months', 'margin-left')),
)
check(
  '.ft-heatmap-gutter reserves 22px weekday box + 8px gap',
  prop('.ft-heatmap-gutter', 'width') === '30px',
  String(prop('.ft-heatmap-gutter', 'width')),
)
check(
  '.ft-heatmap-weekdays inside the gutter has no extra right margin',
  prop('.ft-heatmap-gutter .ft-heatmap-weekdays', 'margin-right') === '0',
  String(prop('.ft-heatmap-gutter .ft-heatmap-weekdays', 'margin-right')),
)

// ── (2) the hero centres without clipping its top edge ───────────────────────
check(
  '.ft-new-task .ft-hero does not centre a scroll container with justify-content',
  prop('.ft-new-task .ft-hero', 'justify-content') === 'flex-start',
  String(prop('.ft-new-task .ft-hero', 'justify-content')),
)
check(
  '.ft-new-task .ft-hero keeps overflow-y:auto (it is the scroll container)',
  prop('.ft-new-task .ft-hero', 'overflow-y') === 'auto',
  String(prop('.ft-new-task .ft-hero', 'overflow-y')),
)
check(
  'the first child gets margin-top:auto (centres only while it fits)',
  prop('.ft-new-task .ft-hero > :first-child', 'margin-top') === 'auto',
  String(prop('.ft-new-task .ft-hero > :first-child', 'margin-top')),
)
check(
  'the last child gets margin-bottom:auto (symmetric centring)',
  prop('.ft-new-task .ft-hero > :last-child', 'margin-bottom') === 'auto',
  String(prop('.ft-new-task .ft-hero > :last-child', 'margin-bottom')),
)

console.log('')
if (failed) {
  console.log(`heatmapRtlHero.selfcheck: ${failed} FAILURE(S)`)
  process.exit(1)
}
console.log('heatmapRtlHero.selfcheck: OK')
