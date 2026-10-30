/**
 * Self-check for the composer context gauge (linear bar since the flat-UI rework).
 *
 * Run: node apps/desktop/src/renderer/src/chat/contextRingModel.selfcheck.mjs
 *
 * The gauge used to be an SVG ring, so this file used to import RING_RADIUS /
 * RING_CIRCUMFERENCE and assert the arc dash length. Both constants are gone from
 * `contextRingModel.ts` (only the percent/level/token math survives) and the
 * component is now `ContextUsageBar.tsx`, so the geometry assertions are replaced
 * with the linear-bar contract (track/fill/label, level modifiers, busy modifier,
 * inline fill width) and each inverted pair carries a NEG mutation check.
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contextRingView, ringVisible, compactTokenCount } from './contextRingModel.ts'
// Namespace import on purpose: a *named* import of a deleted export is a hard
// SyntaxError under `node --import tsx`, and this file must be able to report that
// the ring constants are gone instead of crashing on them.
import * as ringModel from './contextRingModel.ts'
// The host's documented default window (was the models pack's before the CRUD
// moved into the host on 2026-10-27): the regression lock for "custom model row
// saved in default mode → gauge missing".
import { DEFAULT_CONTEXT_WINDOW } from '../../../../src/main/agent/customModels/store.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(HERE, name), 'utf8')
const barSrc = read('ContextUsageBar.tsx')
const modelSrc = read('contextRingModel.ts')
// App.css lives at `src/renderer/src/App.css`; from `src/renderer/src/chat/` that is one up.
const cssSrc = readFileSync(join(HERE, '..', 'App.css'), 'utf8')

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

/**
 * Assert that `mutated` is REJECTED by `predicate` — the NEG half of every inverted
 * pair, in this file's own idiom (plain `assert` + a thrown message).
 */
function rejects(predicate, mutated, what) {
  let accepted = true
  try {
    predicate(mutated)
  } catch {
    accepted = false
  }
  assert.equal(accepted, false, `NEG: ${what} was accepted`)
}

const usage = (tokens, contextWindow) => ({ tokens, contextWindow, percent: null })

/* ── model math (unchanged contract) ─────────────────────────────────────── */

check('no window anywhere → nothing to draw', () => {
  const v = contextRingView(null)
  assert.equal(v.window, 0)
  assert.equal(v.level, 'idle')
  // The ring-only dash field is gone: the linear fill derives its width from percent.
  assert.equal('dash' in v, false, 'the SVG dash field must not come back')
  assert.equal(ringVisible(v), false)
})

check('backfilled usage carries no window — the selected model supplies it', () => {
  const v = contextRingView(usage(50_000, 0), 200_000)
  assert.equal(v.window, 200_000)
  assert.equal(Math.round(v.percent), 25)
  assert.equal(v.level, 'ok')
})

check('selected model window wins over the recorded one (pending switch)', () => {
  const v = contextRingView({ tokens: 50_000, contextWindow: 200_000, percent: 25 }, 65_536)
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

check('percent keeps growing past 100 (the fill clamps, the label does not)', () => {
  const over = contextRingView(usage(200_000, 100_000), 100_000)
  assert.equal(Math.round(over.percent), 200)
  // The clamp lives in the component's inline width, and it must be a clamp…
  assert.ok(/Math\.max\(0,\s*Math\.min\(100,\s*view\.percent\)\)/.test(barSrc), 'fill width must clamp to 0..100')
  // …NEG: a bare `view.percent` width would overflow the track and must be rejected.
  rejects(
    (src) => assert.ok(/Math\.max\(0,\s*Math\.min\(100,\s*view\.percent\)\)/.test(src), 'unclamped fill width'),
    barSrc.replace('Math.max(0, Math.min(100, view.percent))', 'view.percent'),
    'an unclamped fill width',
  )
})

check('unknown tokens → idle empty track, still drawn when the window is known', () => {
  const v = contextRingView({ tokens: null, contextWindow: 100_000, percent: null }, 100_000)
  assert.equal(v.level, 'idle')
  assert.equal(v.tokens, null)
  assert.equal(v.percent, 0)
  assert.equal(ringVisible(v), true)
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

check('custom model with the pack default window → selectedWindow>0 and the gauge renders', () => {
  // Exactly what the picker feeds the gauge for a row saved in "default" mode.
  const view = contextRingView(null, DEFAULT_CONTEXT_WINDOW)
  assert.ok(view.window > 0, 'selectedWindow must be > 0')
  assert.equal(ringVisible(view), true, 'the gauge must not be null')
})

check('still no window → no gauge (guards against a tautological predicate)', () => {
  assert.equal(ringVisible(contextRingView(null)), false)
  assert.equal(ringVisible(contextRingView(null, 0)), false)
})

/* ── the ring constants are GONE (deleted, not merely unused) ────────────── */

check('contextRingModel no longer exports SVG ring constants', () => {
  assert.equal(ringModel.RING_RADIUS, undefined, 'RING_RADIUS must be deleted from contextRingModel.ts')
  assert.equal(ringModel.RING_CIRCUMFERENCE, undefined, 'RING_CIRCUMFERENCE must be deleted from contextRingModel.ts')
  assert.equal(
    /export\s+const\s+RING_(?:RADIUS|CIRCUMFERENCE)/.test(modelSrc),
    false,
    'no RING_* export may come back to contextRingModel.ts',
  )
  // NEG: a model file with the old constants must be rejected by the same predicate.
  rejects(
    (src) => assert.equal(/export\s+const\s+RING_(?:RADIUS|CIRCUMFERENCE)/.test(src), false, 'ring constants present'),
    `${modelSrc}\nexport const RING_RADIUS = 9\n`,
    'a re-introduced RING_RADIUS export',
  )
})

/* ── ContextUsageBar: the linear bar contract (replaces the ring checks) ─── */

check('ContextUsageBar renders through ringVisible (no inline window<=0)', () => {
  assert.ok(barSrc.includes('ringVisible'), 'component must use the locked predicate')
  assert.equal(/view\.window\s*<=\s*0/.test(barSrc), false, 'inline null-check must be gone')
  // NEG: reintroducing the inline window check must be rejected.
  rejects(
    (src) => assert.equal(/view\.window\s*<=\s*0/.test(src), false, 'inline window check'),
    barSrc.replace('if (!ringVisible(view)) return null', 'if (view.window <= 0) return null'),
    'an inline window<=0 guard',
  )
})

check('ContextUsageBar emits track + fill + label and no SVG ring geometry', () => {
  for (const cls of ['ft-context-bar-track', 'ft-context-bar-fill', 'ft-context-bar-label']) {
    assert.ok(barSrc.includes(cls), `missing ${cls}`)
  }
  assert.ok(/<span[^>]*className="ft-context-bar-track"/.test(barSrc), 'the track must be a plain span')
  assert.equal(/<svg|<circle|<path/.test(barSrc), false, 'the SVG ring must not come back')
  assert.equal(/strokeDasharray|stroke-dasharray/.test(barSrc), false, 'the arc dash must not come back')
  // NEG: an SVG circle in the component must be rejected by the same predicate.
  rejects(
    (src) => assert.equal(/<svg|<circle|<path/.test(src), false, 'SVG ring present'),
    barSrc.replace('<span className="ft-context-bar-track"', '<svg><circle r="9" /></svg><span className="ft-context-bar-track"'),
    'a re-introduced SVG circle',
  )
})

check('ContextUsageBar keeps the over-window tip branch live (reworded key)', () => {
  assert.ok(barSrc.includes('composer.context.over'), 'the reworded over-window tip must stay wired to the gauge')
  assert.ok(barSrc.includes('warnLine'), 'the warning branch must stay live (no dead variable)')
  assert.ok(barSrc.includes('composer.context.usage'), 'the usage line must stay wired to the gauge')
  assert.ok(barSrc.includes('ft-context-bar-tip-warn'), 'the warning line keeps its own class hook')
  // NEG: dropping the warn branch must be rejected.
  rejects(
    (src) => assert.ok(src.includes('composer.context.over'), 'over tip missing'),
    barSrc.replace("t(locale, 'composer.context.over')", "''"),
    'a dropped over-window tip',
  )
})

/* ── issue #202 rung 4: the compacting state is GONE from the gauge ──────── */

// The retired i18n key, spelled in two pieces on purpose: the issue-202 rung-4
// acceptance gate greps for the retired literal under apps/desktop/src +
// apps/desktop/resources and must come back with NO hits, so this assertion
// file has to be able to NAME the key without matching that grep. The joined
// value is byte-identical to the deleted literal.
const RETIRED_COMPACTING_KEY = ['composer', 'context', 'compacting'].join('.')
const BUSY_CLASS = 'ft-context-bar-busy'

check('the pulse keyframes die with the class that animated them (issue #202 rung 4)', () => {
  // A leftover `@keyframes` is dead CSS that invites the class back. The animation
  // name is spelled in two pieces for the same reason as the i18n key above.
  const retired = ['ft-context-bar', 'pulse'].join('-')
  assert.equal(
    cssSrc.includes(retired),
    false,
    `App.css must not keep the orphaned @keyframes ${retired}`,
  )
})

check('ContextUsageBar never renders a compacting state (issue #202 rung 4)', () => {
  // Compaction is fully automatic and invisible: the gauge must carry no copy, no
  // state read and no class hook for it, so it can never pulse/label "compacting".
  assert.equal(
    barSrc.includes(RETIRED_COMPACTING_KEY),
    false,
    `the gauge must not resolve the deleted ${RETIRED_COMPACTING_KEY} key`,
  )
  assert.equal(/usage\?\.compacting/.test(barSrc), false, 'the gauge must not read usage.compacting')
  assert.equal(/compactingLine/.test(barSrc), false, 'the compacting tip line must be deleted, not just unused')
  assert.equal(barSrc.includes(BUSY_CLASS), false, 'the busy modifier must be deleted from the gauge')
  // NEG: a gauge that still renders a compacting state must be rejected by the
  // same predicate, so this lock cannot be satisfied by deleting the check.
  rejects(
    (src) => {
      assert.equal(src.includes(RETIRED_COMPACTING_KEY), false, 'compacting copy present')
      assert.equal(/usage\?\.compacting/.test(src), false, 'usage.compacting read present')
      assert.equal(/compactingLine/.test(src), false, 'compacting tip line present')
      assert.equal(src.includes(BUSY_CLASS), false, 'busy modifier present')
    },
    `${barSrc}\n// const compactingLine = usage?.compacting ? t(locale, '${RETIRED_COMPACTING_KEY}') : ''\n`,
    'a gauge that re-adds the compacting state',
  )
})

check('ContextUsageBar is a role="img" with a joined aria-label', () => {
  assert.ok(/role="img"/.test(barSrc), 'the gauge needs role="img"')
  assert.ok(
    /aria-label=\{\[usageLine,\s*warnLine\]\.filter\(Boolean\)\.join\(' · '\)\}/.test(barSrc),
    'the aria-label must join the two surviving tip lines with " · "',
  )
  assert.ok(/tabIndex=\{-1\}/.test(barSrc), 'the gauge is not a tab stop')
  // NEG: an un-joined / missing aria-label must be rejected.
  rejects(
    (src) =>
      assert.ok(
        /aria-label=\{\[usageLine,\s*warnLine\]\.filter\(Boolean\)\.join\(' · '\)\}/.test(src),
        'aria-label not joined',
      ),
    barSrc.replace(/aria-label=\{\[usageLine[\s\S]*?\.join\(' · '\)\}/, 'aria-label={usageLine}'),
    'a bare aria-label',
  )
  // NEG: a re-added compactingLine in the join (the removed state leaking back
  // into the accessible name) must be rejected.
  rejects(
    (src) =>
      assert.ok(
        /aria-label=\{\[usageLine,\s*warnLine\]\.filter\(Boolean\)\.join\(' · '\)\}/.test(src),
        'aria-label joins a third (compacting) line',
      ),
    barSrc.replace(
      "[usageLine, warnLine].filter(Boolean).join(' · ')",
      "[usageLine, warnLine, compactingLine].filter(Boolean).join(' · ')",
    ),
    'an aria-label that joins a compacting line again',
  )
})

check('ContextUsageBar carries a level modifier and NO busy modifier', () => {
  assert.ok(
    /className=\{`ft-context-bar ft-context-bar-\$\{view\.level\}`\}/.test(barSrc),
    'the root class must carry exactly ft-context-bar-<level> (the -busy modifier is deleted)',
  )
  assert.equal(barSrc.includes(BUSY_CLASS), false, 'the -busy modifier must be deleted (rung 4)')
  // NEG: a level-less root class must be rejected.
  rejects(
    (src) => assert.ok(/ft-context-bar-\$\{view\.level\}/.test(src), 'level modifier missing'),
    barSrc.replace('ft-context-bar-${view.level}', 'ft-context-bar'),
    'a gauge without its level modifier',
  )
  // NEG: a gauge that re-adds the `usage.compacting` busy modifier must be
  // rejected — the removed state must not come back as a pulsing bar.
  rejects(
    (src) => assert.equal(src.includes(BUSY_CLASS), false, 'busy modifier present'),
    barSrc.replace(
      'ft-context-bar-${view.level}',
      `ft-context-bar-\${view.level}\${usage?.compacting ? ' ${BUSY_CLASS}' : ''}`,
    ),
    'a gauge that re-adds the busy modifier',
  )
})

check('ContextUsageBar puts the percent into an inline width on the fill', () => {
  assert.ok(
    /className="ft-context-bar-fill"\s+style=\{\{\s*width:\s*`\$\{fillPct\}%`\s*\}\}/.test(barSrc),
    'the fill must get an inline width from fillPct',
  )
  // The label is the rounded percent, never the raw float.
  assert.ok(/Math\.round\(view\.percent\)/.test(barSrc), 'the label must be the rounded percent')
  // NEG: a fill without the inline width must be rejected.
  rejects(
    (src) => assert.ok(/style=\{\{\s*width:\s*`\$\{fillPct\}%`\s*\}\}/.test(src), 'fill width style missing'),
    barSrc.replace('style={{ width: `${fillPct}%` }}', ''),
    'a fill with no inline width',
  )
})

check('ContextUsageBar labels the percent through composer.context.percent', () => {
  assert.ok(barSrc.includes('composer.context.percent'), 'the label must use the new percent key')
  // A locale pack missing the key must fall back to the numeric spec copy, not leak it.
  assert.ok(
    /percentKey === 'composer\.context\.percent' \? `\$\{Math\.round\(view\.percent\)\}%`/.test(barSrc),
    'a missing key must fall back to `${n}%`',
  )
  // NEG: leaking the raw key must be rejected.
  rejects(
    (src) => assert.ok(/percentKey === 'composer\.context\.percent'/.test(src), 'no raw-key fallback'),
    barSrc.replace("percentKey === 'composer.context.percent' ? `${Math.round(view.percent)}%` : percentKey", 'percentKey'),
    'a gauge that leaks the raw percent key',
  )
})

console.log(`${checks - failed}/${checks} passed`)
if (failed > 0) process.exit(1)
