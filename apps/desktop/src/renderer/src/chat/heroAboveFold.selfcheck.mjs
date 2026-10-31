#!/usr/bin/env node
/**
 * chat/heroAboveFold.selfcheck.mjs — QA-174 §2: hero title + subtitle + the WHOLE
 * heatmap above the fold, at 800x560 and 1200x800, on both hero mounts.
 *
 * The failure was a geometry combination, not a value any TS unit can compute, so this
 * is a static gate over the two files that carry it (chat/HeroHeatmap.tsx + App.css):
 *
 *   1. The wrapper must shrink its LAYOUT height, not just its paint. The old wrapper
 *      used a bare `transform: scale(.8)`: the panel painted at 80% but still reserved
 *      its full 249px, so the hero overflowed by ~50px and the title was pushed above
 *      the top edge of the scroll container (measured: title.top = -49 at 800x560).
 *      The fix zooms the wrapper (`zoom: var(--ft-hero-hm-scale)`), which resizes the
 *      box itself.
 *   2. One knob only: `--ft-hero-hm-scale` is declared in App.css's `.ft-hero-heatmap`
 *      rule (and once more, tighter, inside `@media (max-height: 700px)`) and NO page
 *      re-declares it, so the two hero mounts cannot drift.
 *   3. `@media (max-height: 700px)` exists and trims the title size, the subtitle's
 *      max-width and the heatmap's vertical padding / stats row.
 *   4. The `margin: auto` centring idiom survives on `.ft-new-task .ft-hero` (and on the
 *      base `.ft-hero`, which is the MessageList mount): it is what makes an overflowing
 *      hero fall back to top-aligned scrolling instead of clipping the top.
 *   5. TaskHeatmap's PITCH / CELL / `--ft-hm-pitch` are untouched (the month-label maths
 *      depends on them).
 *   6. DOM order (#209): on BOTH hero mounts the heatmap comes BEFORE the composer. The
 *      new-task page carries both blocks, so it compares indices in one file; MessageList
 *      renders the empty hero and ChatPanel renders the composer right below it, so that
 *      mount is checked against the ChatPanel ordering.
 *
 * #177 pins (2026-10-26): the default hero type and gutters grew so the first screen
 * reads as a real page instead of a squeezed strip — title 24 -> 28px, subtitle
 * 13 -> 15px, `--ft-hero-hm-scale` 0.8 -> 1, horizontal gutters 16 -> 8px on
 * `.ft-hero`, `.ft-new-task .ft-hero` and `.ft-composer`. CELL 16 / PITCH 20 /
 * `--ft-hm-pitch: 20px` stay frozen, and the @media (max-height: 700px) notch
 * (0.62 / title 20 / clamped subtitle) still compresses the 800x560 window — its
 * horizontal padding moved with the base rule so it does not re-widen.
 *
 * Run: node apps/desktop/src/renderer/src/chat/heroAboveFold.selfcheck.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(resolve(here, rel), 'utf8')

const css = read('../App.css')
const heroSrc = read('HeroHeatmap.tsx')
const pageSrc = read('NewTaskPage.tsx')
const listSrc = read('MessageList.tsx')
const heatSrc = read('TaskHeatmap.tsx')

let passed = 0
function check(name, cond, detail) {
  if (cond) {
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } else {
    console.error(`FAIL - ${name}${detail === undefined ? '' : ` — ${detail}`}`)
    process.exitCode = 1
  }
}

/** CSS with comments stripped, so a commented-out rule can never satisfy a check. */
const cssPlain = css.replace(/\/\*[\s\S]*?\*\//g, '')

/**
 * Every top-level-agnostic `selector { body }` pair (comments stripped). Nested @media
 * bodies contain braces, so this also yields their inner rules — callers that need to
 * scope a check to a media block slice the text first (see mediaBlock()).
 */
function rules(text) {
  const out = []
  const re = /([^{}]+)\{([^{}]*)\}/g
  let m
  while ((m = re.exec(text)) !== null) {
    out.push({ selectors: m[1].split(',').map((s) => s.trim()).filter(Boolean), body: m[2] })
  }
  return out
}

/** Bodies of every rule whose selector list contains `selector` exactly. */
const bodiesOf = (text, selector) =>
  rules(text).filter((r) => r.selectors.includes(selector)).map((r) => r.body)

/** Declarations of `selector` scoped to a media block (brace-matched). */
function mediaBody(query) {
  const at = cssPlain.indexOf(`@media ${query}`)
  if (at < 0) return null
  const open = cssPlain.indexOf('{', at)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < cssPlain.length; i++) {
    if (cssPlain[i] === '{') depth += 1
    else if (cssPlain[i] === '}') {
      depth -= 1
      if (depth === 0) return cssPlain.slice(open + 1, i)
    }
  }
  return null
}

// ── 1. the wrapper shrinks its layout box ────────────────────────────────────
const wrapBodies = bodiesOf(cssPlain, '.ft-hero-heatmap')
check('.ft-hero-heatmap has a rule in App.css', wrapBodies.length >= 1, String(wrapBodies.length))
const wrapBody = wrapBodies[0] ?? ''
check(
  'the hero heatmap wrapper zooms with the --ft-hero-hm-scale knob (layout box shrinks, not just paint)',
  /(?:^|;)\s*zoom\s*:\s*var\(\s*--ft-hero-hm-scale\s*\)/.test(wrapBody),
  wrapBody.replace(/\s+/g, ' ').trim(),
)
check(
  'the wrapper does NOT rescale with a bare transform (a transform keeps reserving the old height)',
  !/(?:^|;)\s*transform\s*:\s*scale/.test(wrapBody) && !/(?:^|;)\s*transform-origin/.test(wrapBody),
  wrapBody.replace(/\s+/g, ' ').trim(),
)
check(
  'the wrapper keeps the agreed max width / opacity (720 / .85)',
  /(?:^|;)\s*max-width\s*:\s*720px/.test(wrapBody) && /(?:^|;)\s*opacity\s*:\s*0?\.85/.test(wrapBody),
  wrapBody.replace(/\s+/g, ' ').trim(),
)
check(
  'HeroHeatmap.tsx no longer carries an inline transform: scale wrapper style',
  !/transform\s*:\s*['"]scale\(/.test(heroSrc) && !/transformOrigin/.test(heroSrc),
  'inline transform found',
)
check(
  'HeroHeatmap.tsx mounts the shared `.ft-hero-heatmap` wrapper',
  /className="ft-hero-heatmap"/.test(heroSrc),
  heroSrc.slice(heroSrc.indexOf('<div')),
)
check(
  'no hero mount page rescales the heatmap itself (no scale(.8) outside the wrapper stylesheet)',
  !pageSrc.includes('scale(.8)') && !listSrc.includes('scale(.8)'),
)

// ── 2. one knob, one source of truth ─────────────────────────────────────────
const knobDecls = [...cssPlain.matchAll(/--ft-hero-hm-scale\s*:\s*([^;]+)/g)].map((m) => m[1].trim())
check(
  'the knob is declared exactly twice: base 1 (#177, was 0.8) and the short-window .62',
  knobDecls.length === 2 && /^1(?:\.0)?$/.test(knobDecls[0]) && knobDecls[1].startsWith('0.62'),
  JSON.stringify(knobDecls),
)
const short = mediaBody('(max-height: 700px)')
const knobOwners = rules(cssPlain).filter((r) => /(?:^|;)\s*--ft-hero-hm-scale\s*:/.test(r.body))
check(
  'both knob declarations sit on .ft-hero-heatmap and nowhere else (no page selector)',
  knobOwners.length === 2 && knobOwners.every((r) => r.selectors.length === 1 && r.selectors[0] === '.ft-hero-heatmap'),
  JSON.stringify(knobOwners.map((r) => r.selectors)),
)
check(
  'the short-window knob (.62) is inside @media (max-height: 700px)',
  short !== null && /\.ft-hero-heatmap\s*\{\s*--ft-hero-hm-scale\s*:\s*0\.62/.test(short),
)
// TS/TSX comments may *mention* the knob; only a declaration counts as re-declaring it.
const stripTsComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '')
for (const [name, src] of [['NewTaskPage.tsx', pageSrc], ['MessageList.tsx', listSrc], ['HeroHeatmap.tsx', heroSrc]]) {
  check(`${name} does not re-declare --ft-hero-hm-scale`, !/--ft-hero-hm-scale\s*:/.test(stripTsComments(src)))
}

// ── 3. the short-window media query trims title / subtitle / heatmap ─────────
check('@media (max-height: 700px) exists', short !== null)
const mq = short ?? ''
/** Bodies inside the media block whose selector list contains `suffix` (or ends with it). */
const mqBodies = (suffix) =>
  rules(mq)
    .filter((r) => r.selectors.some((sel) => sel === suffix || sel.endsWith(` ${suffix}`)))
    .map((r) => r.body)
check(
  'inside it, .ft-hero-title shrinks its font-size',
  mqBodies('.ft-hero-title').some((b) => /(?:^|;)\s*font-size\s*:\s*20px/.test(b)),
  JSON.stringify(mqBodies('.ft-hero-title')),
)
check(
  "inside it, .ft-hero-sub trims its max-width (and tightens its line-height)",
  mqBodies('.ft-hero-sub').some((b) => /(?:^|;)\s*max-width\s*:\s*640px/.test(b)) &&
    mqBodies('.ft-hero-sub').some((b) => /(?:^|;)\s*line-height\s*:\s*1\.35/.test(b)),
  JSON.stringify(mqBodies('.ft-hero-sub')),
)
check(
  'inside it, .ft-heatmap trims its vertical padding',
  mqBodies('.ft-heatmap').some((b) => /(?:^|;)\s*padding\s*:\s*8px\s+14px\s+6px/.test(b)),
  JSON.stringify(mqBodies('.ft-heatmap')),
)
check(
  'inside it, the heatmap stat row is trimmed (padding + value size)',
  mqBodies('.ft-heatmap-stat').some((b) => /(?:^|;)\s*padding\s*:\s*0\s+10px/.test(b)) &&
    mqBodies('.ft-heatmap-stat-value').some((b) => /(?:^|;)\s*font-size\s*:\s*15px/.test(b)),
  JSON.stringify(mqBodies('.ft-heatmap-stat-value')),
)

// ── 4. the margin:auto centring idiom survives on BOTH hero mounts ───────────
const firstChild = (sel) => bodiesOf(cssPlain, sel).some((b) => /(?:^|;)\s*margin-top\s*:\s*auto/.test(b))
const lastChild = (sel) => bodiesOf(cssPlain, sel).some((b) => /(?:^|;)\s*margin-bottom\s*:\s*auto/.test(b))
const noCentre = (sel) => bodiesOf(cssPlain, sel).every((b) => !/justify-content\s*:\s*center/.test(b))
check('.ft-new-task .ft-hero > :first-child keeps margin-top: auto', firstChild('.ft-new-task .ft-hero > :first-child'))
check('.ft-new-task .ft-hero > :last-child keeps margin-bottom: auto', lastChild('.ft-new-task .ft-hero > :last-child'))
check('.ft-new-task .ft-hero does not centre with justify-content (clips the top)', noCentre('.ft-new-task .ft-hero'))
check('.ft-hero (MessageList mount) > :first-child gets margin-top: auto', firstChild('.ft-hero > :first-child'))
check('.ft-hero (MessageList mount) > :last-child gets margin-bottom: auto', lastChild('.ft-hero > :last-child'))
check('.ft-hero (MessageList mount) no longer centres with justify-content', noCentre('.ft-hero'))

// ── 5. hero metrics actually landed (#177: 28 / 15 / scale 1 / 8px gutters) ──
/** First (non-media) body of an exact selector — the default desktop rule. */
const defaultBody = (selector) => bodiesOf(cssPlain, selector)[0] ?? ''
const heroBody = defaultBody('.ft-hero')
check(
  '.ft-hero padding is compact vertically and 8px horizontally (#177, was 16px)',
  /(?:^|;)\s*padding\s*:\s*(?:1[0-6]|[0-9])px\s+8px/.test(heroBody) && /(?:^|;)\s*gap\s*:\s*[1-8]px/.test(heroBody),
  heroBody.replace(/\s+/g, ' ').trim(),
)
const ntBody = bodiesOf(cssPlain, '.ft-new-task')[0] ?? ''
check(
  '.ft-new-task top padding is compact (<= 12px)',
  /(?:^|;)\s*padding\s*:\s*(?:0|1[0-2]|[0-9])px\s+0/.test(ntBody),
  ntBody.replace(/\s+/g, ' ').trim(),
)
const ntHeroBody = bodiesOf(cssPlain, '.ft-new-task .ft-hero')[0] ?? ''
check(
  '.ft-new-task .ft-hero keeps its shrink-from-zero scroller, a compact bottom padding and 8px horizontal gutters (#177, was 16px)',
  /(?:^|;)\s*min-height\s*:\s*0/.test(ntHeroBody) &&
    /(?:^|;)\s*overflow-y\s*:\s*auto/.test(ntHeroBody) &&
    /(?:^|;)\s*flex\s*:\s*1 1 0/.test(ntHeroBody) &&
    /(?:^|;)\s*padding\s*:\s*0\s+8px\s+[1-8]px/.test(ntHeroBody),
  ntHeroBody.replace(/\s+/g, ' ').trim(),
)

// ── 5b. hero type scale + composer gutters (#177) ───────────────────────────
const titleBody = defaultBody('.ft-hero-title')
check(
  '.ft-hero-title default font-size is 28px (#177, was 24px)',
  /(?:^|;)\s*font-size\s*:\s*28px/.test(titleBody),
  titleBody.replace(/\s+/g, ' ').trim(),
)
const subBody = defaultBody('.ft-hero-sub')
check(
  '.ft-hero-sub default font-size is 15px (#177, was 13px)',
  /(?:^|;)\s*font-size\s*:\s*15px/.test(subBody),
  subBody.replace(/\s+/g, ' ').trim(),
)
const composerBody = defaultBody('.ft-composer')
check(
  '.ft-composer horizontal padding is 8px (#177, was 16px)',
  /(?:^|;)\s*padding\s*:\s*8px\s+8px\s+16px/.test(composerBody),
  composerBody.replace(/\s+/g, ' ').trim(),
)
check(
  'inside @media (max-height: 700px) the hero gutter stays 8px (does not re-widen to 16)',
  mqBodies('.ft-hero').some((b) => /(?:^|;)\s*padding\s*:\s*8px\s+8px\s+[0-8]px/.test(b)) &&
    mqBodies('.ft-new-task .ft-hero').every((b) => !/(?:^|;)\s*padding\s*:\s*0\s+16px/.test(b)),
  JSON.stringify([...mqBodies('.ft-hero'), ...mqBodies('.ft-new-task .ft-hero')]),
)

// ── 6. TaskHeatmap geometry is frozen ───────────────────────────────────────
check('TaskHeatmap PITCH stays 20', /const PITCH = 20\b/.test(heatSrc), String(heatSrc.match(/const PITCH = [^\n]*/)))
check('TaskHeatmap CELL stays 16', /const CELL = 16\b/.test(heatSrc), String(heatSrc.match(/const CELL = [^\n]*/)))
const hmBody = bodiesOf(cssPlain, '.ft-heatmap')[0] ?? ''
check(
  '--ft-hm-pitch stays 20px',
  /(?:^|;)\s*--ft-hm-pitch\s*:\s*20px/.test(hmBody),
  String(/--ft-hm-pitch\s*:\s*[^;]+/.exec(hmBody)),
)

// ── 7. both hero mounts still take `locale` only ────────────────────────────
const tagAt = (src, at) => src.slice(at, src.indexOf('/>', at) + 2).trim()
const pageTag = tagAt(pageSrc, pageSrc.indexOf('<HeroHeatmap'))
const listTag = tagAt(listSrc, listSrc.indexOf('<HeroHeatmap'))
check('NewTaskPage still mounts <HeroHeatmap locale={locale} />', /^<HeroHeatmap locale=\{locale\} \/>$/.test(pageTag), pageTag)
check('MessageList still mounts <HeroHeatmap locale={locale} />', /^<HeroHeatmap locale=\{locale\} \/>$/.test(listTag), listTag)
check(
  'HeroHeatmap still takes `locale` and nothing else',
  /export function HeroHeatmap\(\{ locale \}: \{ locale: string \}\)/.test(heroSrc) && /<TaskHeatmap locale=\{locale\} \/>/.test(heroSrc),
  heroSrc.slice(heroSrc.indexOf('export function')),
)

// ── 8. DOM order: the heatmap precedes the composer on BOTH hero mounts (#209) ──
const chatPanelSrc = read('./ChatPanel.tsx')
const pageHm = pageSrc.indexOf('<HeroHeatmap')
const pageComposer = pageSrc.indexOf('<div className="ft-composer">')
// MessageList holds the hero only; its composer is the sibling ChatPanel renders below it.
const panelHero = chatPanelSrc.indexOf('<MessageList')
const panelComposer = chatPanelSrc.indexOf('<ChatComposer')
check(
  'on both hero mounts the heatmap comes before the composer in DOM order (#209)',
  pageHm > 0 &&
    pageComposer > 0 &&
    pageHm < pageComposer &&
    listSrc.indexOf('<div className="ft-composer">') < 0 &&
    panelHero > 0 &&
    panelComposer > 0 &&
    panelHero < panelComposer,
  JSON.stringify({ pageHm, pageComposer, panelHero, panelComposer }),
)

console.log(`\nheroAboveFold.selfcheck.mjs: ${passed} passed / ${process.exitCode ? '1+' : '0'} failed`)
if (process.exitCode) process.exit(process.exitCode)
