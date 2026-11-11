#!/usr/bin/env node
/**
 * chat/popupGeometry.selfcheck.mjs
 *
 * Run:
 *   node apps/desktop/src/renderer/src/chat/popupGeometry.selfcheck.mjs
 *
 * Gate for issue #240. The model listbox and each row's thinking-level menu are
 * PORTALED to <body> and positioned from the trigger's rect, so nothing but the
 * placement code keeps them inside the window. The shipped code ran off the right
 * edge (macOS, trigger near the right border):
 *   · the model list clamped with a flat `window.innerWidth - 240` guess instead of
 *     the box's own width, so a wider list painted past the edge;
 *   · the level menu clamped with `r.right - w`, with `w` a 96px fallback when the
 *     menu had not been measured — a wider label ran off the edge again.
 *
 *   1. PURE GEOMETRY  placePopupHorizontally: anchors honoured, both edges clamped,
 *                     garbage measurement never overflows, viewport narrower than
 *                     the box shrinks the box, `minWidth` can never beat the clamp,
 *                     nothing overflows under a trigger × width × viewport sweep.
 *   2. SOURCE GUARDS  both pickers call the ONE helper, neither keeps a private
 *                     clamp, the inline style carries `left` + `minWidth` +
 *                     `maxWidth`, and each keeps its own anchor side.
 *   3. MUTATIONS      every guard is fed a deliberately broken copy made by
 *                     mutate(), which asserts the needle exists and the text
 *                     really changed, and the guard must report RED.
 *   4. RUNTIME MUTATIONS  copies of the helper with one clamp removed are imported
 *                     and must fail the same sweep, so the sweep is proven to see
 *                     the #240 overflow rather than merely to pass.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  POPUP_FALLBACK_WIDTH,
  POPUP_MIN_WIDTH,
  POPUP_VIEWPORT_MARGIN,
  placePopupHorizontally,
} from './popupGeometry.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(here, name), 'utf8')

const modelPickerSrc = read('ModelPicker.tsx')
const pickerSrc = read('ThinkingLevelPicker.tsx')

let passed = 0
let failed = 0

function check(name, condition) {
  if (condition) {
    passed++
    console.log(`ok   ${name}`)
  } else {
    failed++
    console.log(`FAIL ${name}`)
  }
}

function stripComments(src) {
  let out = ''
  let i = 0
  let quote = null
  while (i < src.length) {
    const c = src[i]
    const next = src[i + 1]
    if (quote) {
      out += c
      if (c === '\\') {
        out += next === undefined ? '' : next
        i += 2
        continue
      }
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      out += c
      i++
      continue
    }
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && next === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

const modelPicker = stripComments(modelPickerSrc)
const picker = stripComments(pickerSrc)

const countOf = (text, needle) => text.split(needle).length - 1

function mutate(source, needle, replacement) {
  if (typeof source !== 'string') throw new TypeError('mutate: source is not a string')
  assert.ok(typeof needle === 'string' && needle.length > 0, 'mutate: needle is empty')
  assert.ok(source.includes(needle), `mutate: needle not found: ${JSON.stringify(needle.slice(0, 60))}`)
  return source.split(needle).join(replacement)
}

function expectRed(label, source, needle, replacement, guard) {
  const broken = mutate(source, needle, replacement)
  assert.notStrictEqual(broken, source, `mutate changed nothing: ${label}`)
  const failures = guard(broken)
  check(`red: ${label}`, failures.length > 0)
  for (const why of failures) console.log(`     ${why}`)
}

function expectGreen(label, source, guard) {
  const failures = guard(source)
  check(`green: ${label}`, failures.length === 0)
  for (const why of failures) console.log(`     ${why}`)
}

/* ── 1. the pure geometry ──────────────────────────────────────────────────── */

const place = (over) =>
  placePopupHorizontally({ triggerLeft: 100, triggerRight: 300, width: 200, viewportWidth: 1200, ...over })

/** No placement may ever put a right edge outside the viewport. */
const inside = (h, viewportWidth, margin = POPUP_VIEWPORT_MARGIN) =>
  h.left >= margin - 0.5 && h.left + h.width <= viewportWidth - margin + 0.5

check('the shipped constants are the ones the CSS floor agrees with',
  POPUP_VIEWPORT_MARGIN === 8 && POPUP_FALLBACK_WIDTH > 0 && POPUP_MIN_WIDTH > 0)

check('a trigger in the middle of a wide window keeps its left edge (align: left)',
  place({ align: 'left' }).left === 100)
check('a trigger in the middle of a wide window lines its right edge up (align: right)',
  place({ align: 'right', width: 120 }).left === 180)
check('align defaults to the trigger left edge', place({}).left === 100)
check('the measured width is returned unchanged when it fits',
  place({ width: 320 }).width === 320)

/* the bug: a trigger close to the right edge, a box wider than the guess. */
check('a right-edge trigger is pushed left so the box fully fits (issue #240)',
  (() => {
    const viewportWidth = 1000
    const h = place({ triggerLeft: 900, triggerRight: 990, width: 240, viewportWidth })
    return inside(h, viewportWidth) && h.left === 1000 - 240 - 8
  })())
check('a right-edge level menu lines its right edge up with the button',
  (() => {
    const h = place({ triggerLeft: 940, triggerRight: 990, width: 120, align: 'right', viewportWidth: 1000 })
    return inside(h, 1000) && h.left === 870
  })())
check('the clamp never depends on the anchor being on screen',
  (() => {
    const h = place({ triggerLeft: 4000, triggerRight: 4100, width: 240, viewportWidth: 800 })
    return inside(h, 800) && h.left === 800 - 240 - 8
  })())
check('a trigger hanging off the LEFT edge is floored at the margin',
  (() => {
    const h = place({ triggerLeft: -60, triggerRight: 40, width: 240, align: 'left', viewportWidth: 900 })
    return h.left === POPUP_VIEWPORT_MARGIN && inside(h, 900)
  })())
check('an align:right trigger off the left edge still stays inside',
  (() => {
    const h = place({ triggerLeft: -200, triggerRight: -120, width: 240, align: 'right', viewportWidth: 900 })
    return inside(h, 900) && h.left === POPUP_VIEWPORT_MARGIN
  })())

/* unmeasured / garbage: fall back, and the fallback is still clamped. */
check('an unmeasured box falls back to the caller width and is still clamped',
  (() => {
    const h = place({ width: 0, fallbackWidth: 240, triggerLeft: 900, triggerRight: 990, viewportWidth: 1000 })
    return h.width === 240 && inside(h, 1000)
  })())
check('a NaN / Infinity / string width never escapes the viewport', (() => {
  for (const width of [NaN, Infinity, -Infinity, '240', null, undefined, {}, [], -50]) {
    const h = place({ width, triggerLeft: 900, triggerRight: 990, viewportWidth: 1000 })
    if (!inside(h, 1000)) return false
  }
  return true
})())
check('a garbage trigger rect still yields a placement inside the viewport', (() => {
  for (const [triggerLeft, triggerRight] of [[NaN, NaN], [Infinity, Infinity], [undefined, undefined], ['a', 'b']]) {
    const h = place({ triggerLeft, triggerRight, viewportWidth: 800 })
    if (!inside(h, 800)) return false
  }
  return true
})())
check('a garbage viewport width never throws and never goes negative', (() => {
  for (const viewportWidth of [NaN, undefined, null, 0, -100, '1000']) {
    const h = place({ viewportWidth })
    if (!(h.left >= 0) || !(h.width >= 0)) return false
  }
  return true
})())

/* a window narrower than the box + margins: shrink instead of overflowing. */
check('a 300px-wide window shrinks the model list to fit', (() => {
  const h = place({ width: 384, viewportWidth: 300, minWidth: 224, fallbackWidth: 240 })
  return inside(h, 300) && h.width === 300 - 2 * POPUP_VIEWPORT_MARGIN
})())
check('a window narrower than the two margins alone still does not overflow', (() => {
  const h = place({ width: 384, viewportWidth: 12 })
  return h.width >= 0 && h.left >= 0 && h.left + h.width <= 12.5
})())
check('an unmeasured box claims its fallback, not the floor',
  place({ width: 0, fallbackWidth: 40, minWidth: 224, viewportWidth: 1200 }).width === 40)
check('the returned minWidth is the CSS floor while there is room for it',
  place({ width: 320, minWidth: 224 }).minWidth === 224)
check('the returned minWidth can never beat the clamped width',
  (() => {
    for (const viewportWidth of [12, 100, 200, 260, 320, 800]) {
      for (const width of [0, 84, 240, 384, 600]) {
        const h = place({ width, minWidth: 224, viewportWidth })
        if (h.minWidth > h.width || h.minWidth < 0) return false
      }
    }
    return true
  })())
check('the min-width floor never wins against the viewport',
  place({ width: 0, fallbackWidth: 40, minWidth: 224, viewportWidth: 200 }).minWidth === 40)

/* monotonic sweep: every trigger position x every width x every viewport. */
check('no trigger/width/viewport combination ever overflows', (() => {
  for (const viewportWidth of [320, 480, 640, 800, 1000, 1440, 2560]) {
    for (const width of [0, 84, 96, 120, 224, 240, 320, 384, 600]) {
      for (let triggerLeft = -200; triggerLeft <= viewportWidth + 200; triggerLeft += 40) {
        for (const align of ['left', 'right']) {
          const h = place({ triggerLeft, triggerRight: triggerLeft + 80, width, viewportWidth, align })
          if (!inside(h, viewportWidth)) return false
        }
      }
    }
  }
  return true
})())
check('the placement is deterministic for the same input',
  JSON.stringify(place({})) === JSON.stringify(place({})))

/* ── 2. source guards ──────────────────────────────────────────────────────── */

const HELPER_IMPORT = "from './popupGeometry'"
const HELPER_CALL = 'placePopupHorizontally({'

/** One shared constraint: both pickers call the ONE helper. */
function sharedHelperGuardFailures(text) {
  const failures = []
  if (!text.includes(HELPER_IMPORT)) {
    failures.push('the popup no longer imports the shared popupGeometry helper')
  }
  if (countOf(text, HELPER_CALL) !== 1) {
    failures.push(`the popup calls placePopupHorizontally ${countOf(text, HELPER_CALL)} times (need exactly 1)`)
  }
  if (!text.includes('viewportWidth: window.innerWidth')) {
    failures.push('the helper is no longer fed the live viewport width')
  }
  if (!text.includes('width: ') || countOf(text, 'offsetWidth') === 0) {
    failures.push('the helper is no longer fed the measured popup width (offsetWidth)')
  }
  return failures
}

/** The inline style must carry the clamp, not just the left edge. */
function styleBoundGuardFailures(text) {
  const failures = []
  if (!/left: `\$\{left\}px`,/.test(text)) {
    failures.push('the resolved left is no longer applied to the portaled box')
  }
  if (!/maxWidth: `\$\{width\}px`,/.test(text)) {
    failures.push('the clamped width is no longer applied as maxWidth (CSS could grow the box past it)')
  }
  if (!/minWidth: `\$\{minWidth\}px`,/.test(text)) {
    failures.push('the CSS min-width floor is no longer clamped inline (it outranks max-width and can overflow)')
  }
  return failures
}

/** The two private clamps #240 removed must not come back. */
function privateClampGuardFailures(text) {
  const failures = []
  if (text.includes('window.innerWidth - 240')) {
    failures.push('the flat `innerWidth - 240` model-menu floor is back')
  }
  if (text.includes('Math.min(r.right - w, window.innerWidth - w - 8)')) {
    failures.push('the level menu went back to its own `r.right - w` clamp')
  }
  // the private model-menu clamp used to be `Math.max(8, Math.min(r.left, innerWidth - …))`
  if (text.includes('Math.min(r.left, window.innerWidth')) {
    failures.push('the model menu went back to clamping against its own left edge only')
  }
  return failures
}

/** Both pickers keep their anchor preference: the list left, the level menu right. */
function anchorGuardFailures(text) {
  const failures = []
  if (!/align: '(left|right)'/.test(text)) {
    failures.push('the popup no longer declares which trigger edge it anchors to')
  }
  return failures
}

/** The model list must anchor LEFT, the level menu must anchor RIGHT. */
function modelAnchorFailures(text) {
  return anchorGuardFailures(text).concat(
    text.includes("align: 'left'") ? [] : ['the model list no longer anchors to the trigger left edge'],
  )
}
function levelAnchorFailures(text) {
  return anchorGuardFailures(text).concat(
    text.includes("align: 'right'") ? [] : ['the level menu no longer anchors to the button right edge'],
  )
}

const GUARD_CASES = [
  ['the model list uses the shared helper', modelPicker, sharedHelperGuardFailures],
  ['the level menu uses the shared helper', picker, sharedHelperGuardFailures],
  ['the model list applies the clamp', modelPicker, styleBoundGuardFailures],
  ['the level menu applies the clamp', picker, styleBoundGuardFailures],
  ['no private clamp in the model list', modelPicker, privateClampGuardFailures],
  ['no private clamp in the level menu', picker, privateClampGuardFailures],
  ['the model list anchors left', modelPicker, modelAnchorFailures],
  ['the level menu anchors right', picker, levelAnchorFailures],
]
for (const [label, source, guard] of GUARD_CASES) expectGreen(label, source, guard)

/* ── 3. mutations ──────────────────────────────────────────────────────────── */

expectRed(
  'the model list stops using the shared helper',
  modelPicker,
  HELPER_CALL,
  'privateClamp({',
  sharedHelperGuardFailures,
)
expectRed(
  'the level menu stops using the shared helper',
  picker,
  HELPER_CALL,
  'privateClamp({',
  sharedHelperGuardFailures,
)
expectRed(
  'the helper import dropped from the model list',
  modelPicker,
  HELPER_IMPORT,
  "from './somewhereElse'",
  sharedHelperGuardFailures,
)
expectRed(
  'the helper import dropped from the level menu',
  picker,
  HELPER_IMPORT,
  "from './somewhereElse'",
  sharedHelperGuardFailures,
)
expectRed(
  'the helper never sees the real viewport',
  modelPicker,
  'viewportWidth: window.innerWidth',
  'viewportWidth: 1200',
  sharedHelperGuardFailures,
)
expectRed(
  'the helper stops measuring the popup',
  picker,
  'width: menu?.offsetWidth || 0',
  'width: 96',
  sharedHelperGuardFailures,
)
expectRed(
  'the model list drops its maxWidth clamp',
  modelPicker,
  'maxWidth: `${width}px`,',
  '',
  styleBoundGuardFailures,
)
expectRed(
  'the level menu drops its maxWidth clamp',
  picker,
  'maxWidth: `${width}px`,',
  '',
  styleBoundGuardFailures,
)
expectRed(
  'the model list paints a hard-coded left again',
  modelPicker,
  'left: `${left}px`,',
  'left: 8,',
  styleBoundGuardFailures,
)
expectRed(
  'the flat innerWidth - 240 floor comes back',
  modelPicker,
  'left: `${left}px`,',
  'left: Math.max(8, Math.min(r.left, window.innerWidth - 240)),',
  privateClampGuardFailures,
)
expectRed(
  'the CSS min-width floor left unclamped (it outranks max-width)',
  modelPicker,
  'minWidth: `${minWidth}px`,',
  '',
  styleBoundGuardFailures,
)
expectRed(
  'the level menu clamps against its own right edge again',
  picker,
  'left: `${left}px`,',
  'left: Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)),',
  privateClampGuardFailures,
)
expectRed(
  'the model list loses its left anchor',
  modelPicker,
  "align: 'left',",
  "align: 'right',",
  modelAnchorFailures,
)
expectRed(
  'the level menu loses its right anchor',
  picker,
  "align: 'right',",
  "align: 'left',",
  levelAnchorFailures,
)

/* ── 4. the helper file itself ──────────────────────────────────────────────── */

const geometrySource = read('popupGeometry.ts')
const geometry = stripComments(geometrySource)

/** The clamp is what the file is FOR: a copy that lost it must fail the sweep. */
function geometryGuardFailures(text) {
  const failures = []
  if (!text.includes('export function placePopupHorizontally')) {
    failures.push('placePopupHorizontally is gone')
  }
  if (!text.includes('POPUP_VIEWPORT_MARGIN = 8')) {
    failures.push('the safe margin was loosened')
  }
  if (!text.includes('return { left, width, minWidth: Math.min(minWidth, width) }')) {
    failures.push('the helper no longer hands back the clamped left/width/minWidth triple')
  }
  if (/\bdocument\.|\bwindow\./.test(text)) {
    failures.push('the geometry helper reads the DOM (it must stay pure numbers)')
  }
  return failures
}

expectGreen('the geometry helper is pure and keeps its margin', geometry, geometryGuardFailures)
expectRed(
  'the safe margin widened to 0',
  geometry,
  'POPUP_VIEWPORT_MARGIN = 8',
  'POPUP_VIEWPORT_MARGIN = 0',
  geometryGuardFailures,
)
expectRed(
  'the helper reaches for window.innerWidth itself',
  geometry,
  'const viewportWidth = Math.max(0, Math.floor(finiteOr(input.viewportWidth, 0)))',
  'const viewportWidth = Math.max(0, Math.floor(finiteOr(input.viewportWidth, window.innerWidth)))',
  geometryGuardFailures,
)

check('the clamp returns to the same place for the same input (fixed point)',
  (() => {
    const h = place({})
    return h.left === place({}).left
  })())

/* ── 5. runtime mutations: the sweep must SEE a broken clamp ────────────────── */

const sweepOverflows = (placePopup) => {
  for (const viewportWidth of [320, 480, 640, 800, 1000, 1440, 2560]) {
    for (const width of [0, 84, 96, 120, 224, 240, 320, 384, 600]) {
      for (let triggerLeft = -200; triggerLeft <= viewportWidth + 200; triggerLeft += 40) {
        for (const align of ['left', 'right']) {
          const h = placePopup({ triggerLeft, triggerRight: triggerLeft + 80, width, viewportWidth, align })
          if (!inside(h, viewportWidth)) return true
        }
      }
    }
  }
  return false
}

check('green at runtime: the shipped helper survives the sweep', !sweepOverflows(placePopupHorizontally))

/**
 * Load a copy of the helper with ONE clamp removed and prove the sweep notices.
 * The copies live in a `fatiao-`-prefixed mkdtemp directory (the runner's contract)
 * and the whole directory is removed when the checks are done.
 */
const scratchDir = mkdtempSync(join(tmpdir(), 'fatiao-popupGeometry-'))
let scratchCount = 0
async function importMutatedHelper(label, needle, replacement) {
  const broken = mutate(geometrySource, needle, replacement)
  assert.notStrictEqual(broken, geometrySource, `mutate changed nothing: ${label}`)
  const file = join(scratchDir, `popupGeometry.mut-${scratchCount++}.ts`)
  await writeFile(file, broken, 'utf8')
  const mod = await import(pathToFileURL(file).href)
  assert.equal(typeof mod.placePopupHorizontally, 'function', `the mutated copy has no placement function: ${label}`)
  return mod.placePopupHorizontally
}

const LEFT_CLAMP = 'const left = Math.min(Math.max(Math.floor(preferred), margin), maxLeft)'
const WIDTH_CLAMP = 'const width = Math.min(measured > 0 ? measured : fallbackWidth, room)'
const HELPER_MUTATIONS = [
  ['the right-edge ceiling dropped (the #240 overflow)', LEFT_CLAMP, 'const left = Math.max(Math.floor(preferred), margin)'],
  ['the left-edge floor dropped', LEFT_CLAMP, 'const left = Math.min(Math.floor(preferred), maxLeft)'],
  ['the box width never shrunk to the room available', WIDTH_CLAMP, 'const width = measured > 0 ? measured : fallbackWidth'],
  [
    'the flat `innerWidth - 240` model-menu floor back (the #240 bug verbatim)',
    LEFT_CLAMP,
    'const left = Math.max(8, Math.min(input.triggerLeft ?? margin, viewportWidth - 240))',
  ],
  ['the anchor ignored and the trigger used verbatim', LEFT_CLAMP, 'const left = input.triggerLeft ?? margin'],
]
for (const [label, needle, replacement] of HELPER_MUTATIONS) {
  const mutated = await importMutatedHelper(label, needle, replacement)
  check(`red at runtime: ${label}`, sweepOverflows(mutated))
}
rmSync(scratchDir, { recursive: true, force: true })
check('the runtime-mutation scratch directory was cleaned up', !existsSync(scratchDir))

console.log(`\npopupGeometry selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
