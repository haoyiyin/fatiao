#!/usr/bin/env node
/**
 * Selfcheck for heatmapPin.ts — the scroller-position math behind the New-Task
 * heatmap's "open on the newest week" behaviour.
 *
 * Both directions are pinned here because the real bug was direction-blind in a
 * way that survived a first "fix": Chromium's RTL scroller starts at
 * `scrollLeft === 0`, which is the RIGHTMOST (newest) edge, and runs DOWN to
 * `-max` at the leftmost (oldest) edge. The second cut assumed the opposite —
 * "RTL newest = -max" — so it actively scrolled Arabic users to the OLDEST
 * months (Dec..Jul) and hid today. This file pins the measured geometry:
 * newest = `max` in LTR, newest = `0` in RTL, oldest = `-max` in RTL.
 */
import assert from 'node:assert/strict'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'
installTsHooks()

const { maxScrollWidth, newestScrollLeft, isAtNewest, scrollLeftAfterResize, scrollFades } = await import('./heatmapPin.ts')

let failures = 0
let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log('PASS ' + name)
  } catch (e) {
    failures++
    console.error('FAIL ' + name + ': ' + (e.stack || e.message))
  }
}

// Measured values from the real app: 900px window → 1086px content, 564px view.
const MAX_900 = maxScrollWidth(1086, 564)
const MAX_WIDE = maxScrollWidth(1114, 1114)

check('maxScrollWidth: the measured 900px window', () => assert.equal(MAX_900, 522))
check('maxScrollWidth: a wide window that fits does not scroll', () => assert.equal(MAX_WIDE, 0))
check('maxScrollWidth: content narrower than the view clamps to 0', () => assert.equal(maxScrollWidth(400, 900), 0))
check('maxScrollWidth: NaN / Infinity are treated as 0, never NaN', () => {
  assert.equal(maxScrollWidth(Number.NaN, 500), 0)
  assert.equal(maxScrollWidth(500, Number.POSITIVE_INFINITY), 0)
  assert.equal(maxScrollWidth(Number.NaN, Number.NaN), 0)
})

check('newestScrollLeft: LTR is the positive extreme (right edge)', () =>
  assert.equal(newestScrollLeft(MAX_900, false), 522))
check('newestScrollLeft: RTL is 0 — Chromium starts at the RIGHTMOST edge', () =>
  assert.equal(newestScrollLeft(MAX_900, true), 0))
check('newestScrollLeft: no overflow → 0 in both directions', () => {
  assert.equal(newestScrollLeft(0, false), 0)
  assert.equal(newestScrollLeft(0, true), 0)
})

check('isAtNewest: LTR pinned right', () => assert.equal(isAtNewest(522, MAX_900, false), true))
check('isAtNewest: LTR sitting on the oldest week is NOT newest', () =>
  assert.equal(isAtNewest(0, MAX_900, false), false))
check('isAtNewest: RTL at scrollLeft 0 IS the newest week', () =>
  assert.equal(isAtNewest(0, MAX_900, true), true))
check('isAtNewest: RTL at -max is the OLDEST week (the shipped regression)', () =>
  assert.equal(isAtNewest(-522, MAX_900, true), false))
check('isAtNewest: sub-pixel rounding within tolerance still counts', () => {
  assert.equal(isAtNewest(521.4, MAX_900, false), true)
  assert.equal(isAtNewest(-0.6, MAX_900, true), true)
})
check('isAtNewest: beyond tolerance does not count', () => {
  assert.equal(isAtNewest(519, MAX_900, false), false)
  assert.equal(isAtNewest(-3, MAX_900, true), false)
})
check('isAtNewest: an unscrollable grid counts as newest', () => {
  assert.equal(isAtNewest(0, MAX_WIDE, false), true)
  assert.equal(isAtNewest(0, MAX_WIDE, true), true)
})

check('resize while pinned follows the new extreme', () => {
  assert.equal(scrollLeftAfterResize(522, 312, false, true), 312)
  assert.equal(scrollLeftAfterResize(-522, 312, true, true), 0)
})
check('resize after the user scrolled away leaves their offset alone', () => {
  assert.equal(scrollLeftAfterResize(0, 312, false, false), 0)
  assert.equal(scrollLeftAfterResize(-120, 312, true, false), -120)
})
check('resize on an unscrollable grid is a no-op', () => {
  assert.equal(scrollLeftAfterResize(0, 0, false, true), 0)
  assert.equal(scrollLeftAfterResize(0, 0, true, true), 0)
})

// ── scrollFades: the soft edge mask must follow the real coordinate ranges ──
check('scrollFades: LTR at the newest (max) hides content on the LEFT only', () => {
  assert.deepEqual(scrollFades(522, MAX_900, false), { left: true, right: false })
})
check('scrollFades: LTR at the oldest (0) hides content on the RIGHT only', () => {
  assert.deepEqual(scrollFades(0, MAX_900, false), { left: false, right: true })
})
check('scrollFades: LTR in the middle hides on BOTH edges', () => {
  assert.deepEqual(scrollFades(260, MAX_900, false), { left: true, right: true })
})
check('scrollFades: RTL at the newest (0) hides content on the LEFT only', () => {
  assert.deepEqual(scrollFades(0, MAX_900, true), { left: true, right: false })
})
check('scrollFades: RTL at the oldest (-max) hides content on the RIGHT only', () => {
  assert.deepEqual(scrollFades(-522, MAX_900, true), { left: false, right: true })
})
check('scrollFades: RTL in the middle hides on BOTH edges', () => {
  assert.deepEqual(scrollFades(-260, MAX_900, true), { left: true, right: true })
})
check('scrollFades: an unscrollable grid fades nothing', () => {
  assert.deepEqual(scrollFades(0, MAX_WIDE, false), { left: false, right: false })
  assert.deepEqual(scrollFades(0, MAX_WIDE, true), { left: false, right: false })
})
check('scrollFades: sub-pixel rounding at a flush edge does not fade', () => {
  assert.deepEqual(scrollFades(521.6, MAX_900, false), { left: true, right: false })
  assert.deepEqual(scrollFades(0.4, MAX_900, false), { left: false, right: true })
  assert.deepEqual(scrollFades(-521.6, MAX_900, true), { left: false, right: true })
  assert.deepEqual(scrollFades(-0.4, MAX_900, true), { left: true, right: false })
})
check('scrollFades: NaN never invents a fade on a clean scroller', () => {
  assert.deepEqual(scrollFades(Number.NaN, 0, true), { left: false, right: false })
})

// Regression guard: the shipped `rtl ? -m : m` form must stay gone.
check('NEG: the shipped `rtl ? -max : max` target lands on the OLDEST months', () => {
  const shipped = (max, rtl) => (rtl ? -max : max)
  assert.equal(shipped(MAX_900, true), -522)
  assert.equal(isAtNewest(-522, MAX_900, true), false)
  // ...and the true newest position is no longer "not newest":
  assert.equal(shipped(MAX_900, true) === newestScrollLeft(MAX_900, true), false)
  assert.equal(newestScrollLeft(MAX_900, true), 0)
})
check('NEG: a direction-blind isAtNewest would mis-read the RTL scroller', () => {
  const ltrOnly = (sl, max) => Math.abs(sl - max) <= 2
  assert.equal(ltrOnly(0, MAX_900), false)
  assert.equal(isAtNewest(0, MAX_900, true), true)
  assert.equal(ltrOnly(-522, MAX_900), false)
  assert.equal(isAtNewest(-522, MAX_900, true), false)
})

console.log(`\n${passed} passed / ${failures} failed`)
process.exit(failures ? 1 : 0)
