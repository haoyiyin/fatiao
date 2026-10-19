#!/usr/bin/env node
/**
 * Selfcheck for heatmapPin.ts — the scroller-position math behind the New-Task
 * heatmap's "open on the newest week" behaviour.
 *
 * Both directions are pinned here because the real bug was direction-blind:
 * the first cut treated `scrollLeft === 0` as "at the newest" and shipped an
 * RTL path that never pinned (Chromium's RTL scroller puts the newest week at
 * the NEGATIVE extreme, not at 0).
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL || ''
    if (
      /\.ts$/.test(parent) &&
      !parent.includes('node_modules') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { maxScrollWidth, newestScrollLeft, isAtNewest, scrollLeftAfterResize } = await import('./heatmapPin.ts')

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

check('newestScrollLeft: LTR is the positive extreme', () => assert.equal(newestScrollLeft(MAX_900, false), 522))
check('newestScrollLeft: RTL is the NEGATIVE extreme (Chromium convention)', () =>
  assert.equal(newestScrollLeft(MAX_900, true), -522))
check('newestScrollLeft: no overflow → 0 in both directions', () => {
  assert.equal(newestScrollLeft(0, false), 0)
  assert.equal(newestScrollLeft(0, true), -0)
})

check('isAtNewest: LTR pinned right', () => assert.equal(isAtNewest(522, MAX_900, false), true))
check('isAtNewest: LTR sitting on the oldest week is NOT newest', () =>
  assert.equal(isAtNewest(0, MAX_900, false), false))
check('isAtNewest: RTL pinned right', () => assert.equal(isAtNewest(-522, MAX_900, true), true))
check('isAtNewest: RTL at scrollLeft 0 is the OLDEST week (the shipped bug)', () =>
  assert.equal(isAtNewest(0, MAX_900, true), false))
check('isAtNewest: sub-pixel rounding within tolerance still counts', () => {
  assert.equal(isAtNewest(521.4, MAX_900, false), true)
  assert.equal(isAtNewest(-521.4, MAX_900, true), true)
})
check('isAtNewest: beyond tolerance does not count', () => {
  assert.equal(isAtNewest(519, MAX_900, false), false)
  assert.equal(isAtNewest(-519, MAX_900, true), false)
})
check('isAtNewest: an unscrollable grid counts as newest', () => {
  assert.equal(isAtNewest(0, MAX_WIDE, false), true)
  assert.equal(isAtNewest(0, MAX_WIDE, true), true)
})

check('resize while pinned follows the new extreme', () => {
  assert.equal(scrollLeftAfterResize(522, 312, false, true), 312)
  assert.equal(scrollLeftAfterResize(-522, 312, true, true), -312)
})
check('resize after the user scrolled away leaves their offset alone', () => {
  assert.equal(scrollLeftAfterResize(0, 312, false, false), 0)
  assert.equal(scrollLeftAfterResize(-120, 312, true, false), -120)
})
check('resize on an unscrollable grid is a no-op', () => {
  assert.equal(scrollLeftAfterResize(0, 0, false, true), 0)
  assert.equal(scrollLeftAfterResize(0, 0, true, true), -0)
})

// Regression guard: the direction-blind form of isAtNewest must stay gone.
check('NEG: the LTR-only check would have pinned RTL at 0', () => {
  const ltrOnly = (sl, max) => Math.abs(sl - max) <= 2
  assert.equal(ltrOnly(0, MAX_900), false)
  assert.equal(isAtNewest(0, MAX_900, true), false)
  // ... and would have called the RTL newest position "not newest":
  assert.equal(ltrOnly(-522, MAX_900), false)
  assert.equal(isAtNewest(-522, MAX_900, true), true)
})

console.log(`\n${passed} passed / ${failures} failed`)
process.exit(failures ? 1 : 0)
