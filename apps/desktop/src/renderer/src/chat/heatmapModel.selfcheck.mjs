#!/usr/bin/env node
/**
 * Selfcheck for heatmapModel.ts. Runs the REAL model (pure TS, no React) with
 * an ESM resolve hook that maps extensionless relative imports to `.ts`.
 *
 * Every `now` is built from `new Date(y, m, d, ...)` so nothing depends on the
 * machine clock. Deliberate deviation from the spec: the window is `weeks` FULL
 * Sunday-start columns ending with the CURRENT week, so the last cell is the
 * Saturday of the current week and days after today stay at 0.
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

const { buildHeatmap, heatmapLevel, heatmapThresholds, monthLabelColumns } = await import('./heatmapModel.ts')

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

/** Local ms from a 0-based month. */
const at = (y, m, d, h = 12, mi = 0) => new Date(y, m, d, h, mi).getTime()
/** Independent local date key (never toISOString). */
const key = (ts) => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const cell = (grid, ts) => grid.days.find((d) => d.date === key(ts))
const sum = (grid) => grid.days.reduce((n, d) => n + d.count, 0)

// 2026-10-17 is a Saturday (local).
const NOW = at(2026, 9, 17, 12)
const TODAY = key(NOW)
const ago = (n) => at(2026, 9, 17 - n, 12)

// 1. empty history => empty grid, 53*7 = 371 cells
check('empty: counts/streaks zero, 371 cells', () => {
  const g = buildHeatmap([], NOW)
  assert.equal(g.weeks, 53)
  assert.equal(g.days.length, 371)
  assert.equal(g.total, 0)
  assert.equal(g.activeDays, 0)
  assert.equal(g.maxCount, 0)
  assert.equal(g.bestDay, null)
  assert.equal(g.currentStreak, 0)
  assert.equal(g.longestStreak, 0)
  assert.equal(g.columns.length, 53)
  assert.ok(g.columns.every((c) => c.length === 7))
  assert.ok(g.days.every((d) => d.count === 0 && d.level === 0))
})

// 2. one task today => count 1, busiest day is level 4
check('one task today: count 1, level 4, streak 1', () => {
  const g = buildHeatmap([{ sessionId: 's1', firstMessageAt: at(2026, 9, 17, 9) }], NOW)
  const c = cell(g, NOW)
  assert.equal(c.count, 1)
  assert.equal(c.level, 4)
  assert.equal(g.total, 1)
  assert.equal(g.activeDays, 1)
  assert.equal(g.maxCount, 1)
  assert.deepEqual(g.bestDay, { date: TODAY, count: 1 })
  assert.equal(g.currentStreak, 1)
  assert.equal(g.longestStreak, 1)
})

// 2b. createdAt is the fallback when firstMessageAt is absent
check('createdAt fallback counts; neither timestamp ignored', () => {
  const g = buildHeatmap(
    [
      { sessionId: 'a', createdAt: at(2026, 9, 17, 8) },
      { sessionId: 'b' },
      { sessionId: 'c', firstMessageAt: Number.NaN, createdAt: at(2026, 9, 17, 8) },
    ],
    NOW,
  )
  // b has neither timestamp; c's NaN firstMessageAt falls back to createdAt.
  assert.equal(g.total, 2)
  assert.equal(cell(g, NOW).count, 2)
})

// 3. duplicate sessionId counts once (first occurrence wins)
check('duplicate sessionId counts once', () => {
  const g = buildHeatmap(
    [
      { sessionId: 'dup', firstMessageAt: at(2026, 9, 17, 9) },
      { sessionId: 'dup', firstMessageAt: at(2026, 9, 17, 18) },
    ],
    NOW,
  )
  assert.equal(g.total, 1)
  assert.equal(cell(g, NOW).count, 1)

  const two = buildHeatmap(
    [
      { sessionId: 'dup', firstMessageAt: ago(1) },
      { sessionId: 'dup', firstMessageAt: ago(2) },
    ],
    NOW,
  )
  assert.equal(two.total, 1)
  assert.equal(cell(two, ago(1)).count, 1)
  assert.equal(cell(two, ago(2)).count, 0)
})

// 4. background sessions are not tasks
check('auto_sess_/plugin_sess_ ignored', () => {
  const g = buildHeatmap(
    [
      { sessionId: 'auto_sess_x', firstMessageAt: at(2026, 9, 17, 9) },
      { sessionId: 'plugin_sess_x', firstMessageAt: at(2026, 9, 17, 9) },
      { sessionId: 'user_sess', firstMessageAt: at(2026, 9, 17, 9) },
    ],
    NOW,
  )
  assert.equal(g.total, 1)
  assert.equal(g.activeDays, 1)
  assert.equal(cell(g, NOW).count, 1)
})

// 5. levels are relative to the busiest day
check('levels relative to max: 3 vs 1 => 4 and 1', () => {
  const g = buildHeatmap(
    [
      { sessionId: 'a', firstMessageAt: ago(0) },
      { sessionId: 'b', firstMessageAt: ago(0) },
      { sessionId: 'c', firstMessageAt: ago(0) },
      { sessionId: 'd', firstMessageAt: ago(1) },
    ],
    NOW,
  )
  assert.equal(g.maxCount, 3)
  assert.equal(cell(g, ago(0)).level, 4)
  // Only two distinct counts exist (3 and 1), so the quartile tiers collapse to
  // the same bucket and the quieter day lands on 1 via the <= first threshold
  // rule — assert the ORDER, which is what the colour ramp must convey.
  assert.equal(cell(g, ago(1)).level, 1)
  assert.equal(g.total, 4)
  assert.equal(g.activeDays, 2)
})

check('uniform 1/day => every active day level 4', () => {
  const g = buildHeatmap(
    [
      { sessionId: 'a', firstMessageAt: ago(0) },
      { sessionId: 'b', firstMessageAt: ago(1) },
      { sessionId: 'c', firstMessageAt: ago(2) },
    ],
    NOW,
  )
  assert.equal(g.days.filter((d) => d.count > 0).every((d) => d.level === 4), true)
})

check('heatmapLevel: 0 for no tasks, 4 when the tier set is degenerate', () => {
  assert.equal(heatmapLevel(0, [1, 2, 3]), 0)
  assert.equal(heatmapLevel(0, null), 0)
  assert.equal(heatmapLevel(-1, [1, 2, 3]), 0)
  assert.equal(heatmapLevel(5, null), 4)
})

check('heatmapLevel: quartile tiers, ties collapse to the busiest bucket', () => {
  const t = [1, 3, 6]
  assert.equal(heatmapLevel(1, t), 1)
  assert.equal(heatmapLevel(2, t), 2)
  assert.equal(heatmapLevel(3, t), 2)
  assert.equal(heatmapLevel(4, t), 3)
  assert.equal(heatmapLevel(6, t), 3)
  assert.equal(heatmapLevel(7, t), 4)
})

check('heatmapThresholds: uniform history is degenerate (null), empty is null', () => {
  assert.deepEqual(heatmapThresholds([2, 2, 2, 2]), null)
  assert.deepEqual(heatmapThresholds([]), null)
  assert.deepEqual(heatmapThresholds([0, 0]), null)
  assert.deepEqual(heatmapThresholds([1, 2, 3, 4, 5, 6, 7, 8]), [3, 5, 7])
})

check('quartiles: 12-task day vs 1-task days => 1s stay 1, spike is 4', () => {
  const many = []
  for (let d = 0; d < 20; d++) many.push({ sessionId: `one-${d}`, firstMessageAt: ago(d + 1) })
  for (let k = 0; k < 12; k++) many.push({ sessionId: `spike-${k}`, firstMessageAt: ago(0) })
  const g = buildHeatmap(many, NOW)
  assert.equal(cell(g, ago(0)).count, 12)
  assert.equal(cell(g, ago(0)).level, 4)
  assert.equal(cell(g, ago(1)).count, 1)
  assert.equal(cell(g, ago(1)).level, 1)
  assert.equal(g.days.filter((d) => d.count === 1).every((d) => d.level === 1), true)
})

// 6. day bucketing is LOCAL, not UTC
check('local bucketing: 00:30 now vs 23:30 task = same day', () => {
  const now = new Date(2026, 9, 17, 0, 30).getTime()
  const g = buildHeatmap([{ sessionId: 'late', firstMessageAt: new Date(2026, 9, 17, 23, 30).getTime() }], now)
  assert.equal(g.total, 1)
  assert.equal(g.days.filter((d) => d.date === '2026-10-17')[0].count, 1)
  assert.equal(g.maxCount, 1)
})

check('local bucketing: 23:30 task is NOT the UTC-shifted day', () => {
  const now = new Date(2026, 9, 17, 0, 30).getTime()
  const g = buildHeatmap([{ sessionId: 'prev', firstMessageAt: new Date(2026, 9, 16, 23, 30).getTime() }], now)
  assert.equal(cell(g, new Date(2026, 9, 16, 23, 30).getTime()).count, 1)
  assert.equal(cell(g, new Date(2026, 9, 17, 0, 30).getTime()).count, 0)
  const todayCell = g.days.find((d) => d.date === '2026-10-17')
  assert.equal(todayCell.count, 0)
})

// 7. currentStreak
check('currentStreak: active 3 days ending today => 3', () => {
  const g = buildHeatmap(
    [0, 1, 2].map((n) => ({ sessionId: 's' + n, firstMessageAt: ago(n) })),
    NOW,
  )
  assert.equal(g.currentStreak, 3)
  assert.equal(g.longestStreak, 3)
})

check('currentStreak: today empty, yesterday+day-before active => 2', () => {
  const g = buildHeatmap(
    [1, 2].map((n) => ({ sessionId: 's' + n, firstMessageAt: ago(n) })),
    NOW,
  )
  assert.equal(cell(g, NOW).count, 0)
  assert.equal(g.currentStreak, 2)
})

check('currentStreak: gap resets to 1; older gap => 0', () => {
  const gapped = buildHeatmap(
    [{ sessionId: 'a', firstMessageAt: ago(0) }, { sessionId: 'b', firstMessageAt: ago(2) }],
    NOW,
  )
  assert.equal(gapped.currentStreak, 1)

  const stale = buildHeatmap([{ sessionId: 'a', firstMessageAt: ago(2) }], NOW)
  assert.equal(stale.currentStreak, 0)
})

// 8. longestStreak is independent of today
check('longestStreak: 4-day run a month ago, nothing recent => 4 / current 0', () => {
  const g = buildHeatmap(
    [0, 1, 2, 3].map((n) => ({ sessionId: 'old' + n, firstMessageAt: at(2026, 8, 10 - n, 12) })),
    NOW,
  )
  assert.equal(g.longestStreak, 4)
  assert.equal(g.currentStreak, 0)
})

// 9. window bounds
check('window: weeks*7 days, days[0] Sunday local midnight', () => {
  const g = buildHeatmap([], NOW)
  assert.equal(g.days.length, 371)
  const first = new Date(g.days[0].ts)
  assert.equal(first.getDay(), 0)
  assert.equal(first.getHours(), 0)
  assert.equal(first.getMinutes(), 0)
  assert.equal(first.getSeconds(), 0)
  assert.equal(first.getMilliseconds(), 0)
  assert.equal(g.days[0].date, key(g.days[0].ts))
  assert.ok(g.days.every((d) => {
    const x = new Date(d.ts)
    return x.getDay() === new Date(d.date + 'T00:00:00').getDay() &&
      x.getHours() === 0 && x.getMinutes() === 0 && x.getSeconds() === 0 && x.getMilliseconds() === 0
  }))
  for (let i = 1; i < g.days.length; i++) assert.ok(g.days[i].ts > g.days[i - 1].ts)
})

check('window: last cell is Saturday of the current week (Sat now)', () => {
  const g = buildHeatmap([], NOW)
  const last = g.days[g.days.length - 1]
  assert.equal(last.date, TODAY)
  assert.equal(new Date(last.ts).getDay(), 6)
})

check('window: mid-week now => last cell Sat, future days stay 0', () => {
  const wed = at(2026, 9, 14, 12) // Wednesday
  const g = buildHeatmap([{ sessionId: 'a', firstMessageAt: at(2026, 9, 14, 9) }], wed)
  assert.equal(g.days.length, 371)
  const last = g.days[g.days.length - 1]
  assert.equal(new Date(last.ts).getDay(), 6)
  assert.equal(last.date, '2026-10-17')
  for (const d of ['2026-10-15', '2026-10-16', '2026-10-17']) {
    assert.equal(g.days.find((x) => x.date === d).count, 0)
  }
  assert.equal(g.total, 1)
})

check('window: task 400 days ago is out of range', () => {
  const g = buildHeatmap([{ sessionId: 'old', firstMessageAt: at(2026, 9, 17, 12) - 400 * 86400000 }], NOW)
  assert.equal(g.total, 0)
  assert.equal(g.activeDays, 0)
  assert.equal(g.maxCount, 0)
  assert.equal(g.bestDay, null)
})

check('columns mirror days (same objects, Sun..Sat)', () => {
  const g = buildHeatmap([], NOW)
  for (let w = 0; w < g.weeks; w++) {
    for (let wd = 0; wd < 7; wd++) {
      assert.equal(g.columns[w][wd], g.days[w * 7 + wd])
      assert.equal(new Date(g.columns[w][wd].ts).getDay(), wd)
    }
  }
  assert.equal(sum(g), g.total)
})

// 10. monthMarks
check('monthMarks: starts at week 0, all weeks in range, months 1..12', () => {
  const g = buildHeatmap([], NOW)
  assert.ok(g.monthMarks.length > 0)
  assert.deepEqual(g.monthMarks[0], { week: 0, month: new Date(g.days[0].ts).getMonth() + 1 })
  const seen = new Set()
  for (const m of g.monthMarks) {
    assert.ok(Number.isInteger(m.week) && m.week >= 0 && m.week < g.weeks)
    assert.ok(Number.isInteger(m.month) && m.month >= 1 && m.month <= 12)
    assert.equal(seen.has(m.week), false)
    seen.add(m.week)
  }
  assert.ok(g.monthMarks.length >= 12 && g.monthMarks.length <= 14)
})

check('monthMarks: every non-zero mark column really contains a 1st', () => {
  const g = buildHeatmap([], NOW)
  for (const m of g.monthMarks) {
    const col = g.columns[m.week]
    const firsts = col.filter((d) => new Date(d.ts).getDate() === 1)
    if (m.week === 0) continue
    assert.equal(firsts.length > 0, true)
    assert.equal(new Date(firsts[0].ts).getMonth() + 1, m.month)
  }
})

// 11. weeks option: default, clamp, non-finite
check('weeks: default 53, clamp [1,200], non-finite => 53', () => {
  assert.equal(buildHeatmap([], NOW).weeks, 53)
  assert.equal(buildHeatmap([], NOW, {}).weeks, 53)
  assert.equal(buildHeatmap([], NOW, { weeks: 10 }).days.length, 70)
  assert.equal(buildHeatmap([], NOW, { weeks: 0 }).weeks, 1)
  assert.equal(buildHeatmap([], NOW, { weeks: 0 }).days.length, 7)
  assert.equal(buildHeatmap([], NOW, { weeks: 500 }).weeks, 200)
  assert.equal(buildHeatmap([], NOW, { weeks: 500 }).days.length, 1400)
  assert.equal(buildHeatmap([], NOW, { weeks: Number.NaN }).weeks, 53)
})

// 12. garbage input never crashes
check('garbage entries do not crash', () => {
  assert.equal(buildHeatmap([], NOW).total, 0)
  assert.equal(buildHeatmap([{ sessionId: '' }], NOW).total, 0)
  assert.equal(buildHeatmap([{ sessionId: 'x', firstMessageAt: 0 }], NOW).total, 0)
  assert.equal(buildHeatmap([null, undefined], NOW).total, 0)
})

// 13. monthLabelColumns — never drop, never overlap
check('monthLabels: every month survives, none overlap, columns ascending', () => {
  for (const weeks of [53, 26, 12]) {
    const g = buildHeatmap([], NOW, { weeks })
    const labels = monthLabelColumns(g.monthMarks, g.days, g.weeks, () => 1)
    assert.equal(labels.length, g.monthMarks.length)
    // labels are sorted and at least 1 column apart
    for (let i = 1; i < labels.length; i++) {
      assert.ok(labels[i].week > labels[i - 1].week)
    }
    // every label sits on a column of its own month
    for (const l of labels) {
      const months = new Set(g.columns[l.week].map((d) => new Date(d.ts).getMonth() + 1))
      assert.ok(months.has(l.month), `label ${l.month} on week ${l.week} is not that month`)
    }
  }
})

check('monthLabels: 53 weeks keeps Nov (the label right after the forced first one)', () => {
  const g = buildHeatmap([], NOW)
  const labels = monthLabelColumns(g.monthMarks, g.days, g.weeks, () => 1)
  assert.deepEqual(
    labels.map((l) => l.month),
    g.monthMarks.map((m) => m.month),
  )
})

check('monthLabels: a wide label pushes a narrow neighbour, still no overlap', () => {
  const g = buildHeatmap([], NOW)
  const labels = monthLabelColumns(g.monthMarks, g.days, g.weeks, (m) => (m === 10 ? 4 : 2))
  for (let i = 1; i < labels.length; i++) assert.ok(labels[i].week - labels[i - 1].week >= 2)
})

console.log(`\n${passed} passed / ${failures} failed`)
process.exit(failures ? 1 : 0)
