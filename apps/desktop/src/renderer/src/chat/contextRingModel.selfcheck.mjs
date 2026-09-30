/**
 * Self-check for the composer gauge math (thresholds, denominators, empty states).
 * Run: node apps/desktop/src/renderer/src/chat/contextRingModel.selfcheck.mjs
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contextRingView, ringVisible, compactTokenCount, RING_CIRCUMFERENCE } from './contextRingModel.ts'
// The pack's documented default window: the regression lock for "custom model
// row saved in default mode → ring missing".
import { DEFAULT_CONTEXT_WINDOW } from '../../../../resources/plugins/models/backend.js'

let checks = 0
let failed = 0
function check(name, fn) {
  checks++
  try {
    fn()
  } catch (e) {
    failed++
    console.error(`FAIL  ${name}: ${e.message}`)
  }
}

const usage = (tokens, contextWindow) => ({ tokens, contextWindow, percent: null })

check('no window anywhere → no ring', () => {
  const v = contextRingView(null)
  assert.equal(v.window, 0)
  assert.equal(v.dash, 0)
  assert.equal(v.level, 'idle')
})

check('backfilled usage carries no window — the selected model supplies it', () => {
  const v = contextRingView(usage(50_000, 0), 200_000)
  assert.equal(v.window, 200_000)
  assert.equal(Math.round(v.percent), 25)
  assert.equal(v.level, 'ok')
})

check('selected model window wins over the recorded one (pending switch)', () => {
  const v = contextRingView(
    { tokens: 50_000, contextWindow: 200_000, percent: 25 },
    65_536,
  )
  assert.equal(v.window, 65_536)
  assert.equal(v.level, 'warn', '76% of the smaller window must warn')
})

check('thresholds: <70 ok, [70,90) warn, >=90 over', () => {
  assert.equal(contextRingView(usage(69, 100), 100).level, 'ok')
  assert.equal(contextRingView(usage(70, 100), 100).level, 'warn')
  assert.equal(contextRingView(usage(89, 100), 100).level, 'warn')
  assert.equal(contextRingView(usage(90, 100), 100).level, 'over')
  assert.equal(contextRingView(usage(150, 100), 100).level, 'over')
})

check('arc clamps at a full circle but percent keeps growing', () => {
  const full = contextRingView(usage(100, 100), 100)
  assert.ok(Math.abs(full.dash - RING_CIRCUMFERENCE) < 1e-9)
  const over = contextRingView(usage(200_000, 100_000), 100_000)
  assert.equal(over.dash, RING_CIRCUMFERENCE, 'overflow must not wrap the arc')
  assert.equal(Math.round(over.percent), 200)
})

check('unknown tokens → idle empty arc, still a ring when the window is known', () => {
  const v = contextRingView({ tokens: null, contextWindow: 100_000, percent: null }, 100_000)
  assert.equal(v.level, 'idle')
  assert.equal(v.dash, 0)
  assert.equal(v.tokens, null)
})

check('junk tokens (NaN / Infinity) treated as unknown', () => {
  assert.equal(contextRingView(usage(Number.NaN, 100), 100).tokens, null)
  assert.equal(contextRingView(usage(Number.POSITIVE_INFINITY, 100), 100).tokens, null)
})

check('selectedWindow junk falls back to the recorded window', () => {
  assert.equal(contextRingView(usage(10, 1_000), 0).window, 1_000)
  assert.equal(contextRingView(usage(10, 1_000), Number.NaN).window, 1_000)
})

check('compactTokenCount', () => {
  assert.equal(compactTokenCount(999), '999')
  assert.equal(compactTokenCount(1_500), '1.5k')
  assert.equal(compactTokenCount(65_536), '65.5k')
  assert.equal(compactTokenCount(2_000_000), '2.0M')
})

check('custom model with the pack default window → selectedWindow>0 and the ring renders', () => {
  // Exactly what the picker feeds the gauge for a row saved in "default" mode.
  const view = contextRingView(null, DEFAULT_CONTEXT_WINDOW)
  assert.ok(view.window > 0, 'selectedWindow must be > 0')
  assert.equal(ringVisible(view), true, 'ring must not be null')
})

check('still no window → no ring (guards against a tautological predicate)', () => {
  assert.equal(ringVisible(contextRingView(null)), false)
  assert.equal(ringVisible(contextRingView(null, 0)), false)
})

check('ContextUsageRing renders through ringVisible (no inline window<=0)', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ContextUsageRing.tsx'), 'utf8')
  assert.ok(src.includes('ringVisible'), 'component must use the locked predicate')
  assert.ok(!/view\.window\s*<=\s*0/.test(src), 'inline null-check must be gone')
})

check('ContextUsageRing keeps the over-window tip branch live (reworded key)', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ContextUsageRing.tsx'), 'utf8')
  assert.ok(
    src.includes('composer.context.over'),
    'the reworded over-window tip must stay wired to the ring',
  )
  assert.ok(src.includes('warnLine'), 'the warning branch must stay live (no dead variable)')
  assert.ok(
    src.includes('composer.context.usage') && src.includes('composer.context.compacting'),
    'the surviving tip lines (usage + compacting) must stay',
  )
})

console.log(`${checks - failed}/${checks} passed`)
if (failed > 0) process.exit(1)
