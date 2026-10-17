import { isBackgroundSessionId } from '../state/sessionCap'

/** One candidate task: a session with its first-message time (falls back to createdAt). */
export interface HeatmapEntry {
  sessionId: string
  firstMessageAt?: number
  createdAt?: number
}

export interface HeatmapDay {
  /** LOCAL calendar date, 'YYYY-MM-DD'. */
  date: string
  /** Local midnight of `date`, ms. */
  ts: number
  count: number
  level: 0 | 1 | 2 | 3 | 4
}

export interface HeatmapGrid {
  /** === input weeks (clamped). */
  weeks: number
  /** oldest→newest, length === weeks*7, gaps included with count 0. */
  days: HeatmapDay[]
  /** columns[w][weekday 0..6], Sunday = 0 — the same objects as `days`. */
  columns: HeatmapDay[][]
  total: number
  activeDays: number
  maxCount: number
  bestDay: { date: string; count: number } | null
  /** Consecutive active days ending today (or yesterday when today is empty). */
  currentStreak: number
  longestStreak: number
  /** Week index of every column containing the 1st of a month. */
  monthMarks: { week: number; month: number }[]
}

const DEFAULT_WEEKS = 53
const MIN_WEEKS = 1
const MAX_WEEKS = 200

/**
 * Column for every month label, anti-collided. `labelWidth(label)` is the label
 * width in COLUMNS. A label starts on the column holding day 1, but when that
 * column is still too close to the previous label the label is nudged right
 * while the following column belongs to the same month — Nov right after the
 * forced Oct of week 0 must be nudged, not dropped. Returns columns ascending.
 */
export function monthLabelColumns(
  monthMarks: readonly { week: number; month: number }[],
  days: readonly { ts: number }[],
  weeks: number,
  labelWidth: (month: number) => number,
): { week: number; month: number }[] {
  const out: { week: number; month: number }[] = []
  let lastRight = -99
  for (const mark of monthMarks) {
    const need = Math.max(1, Math.ceil(labelWidth(mark.month)))
    let week = mark.week
    while (week < weeks - 1 && week - lastRight < need) {
      const next = days[week * 7 + 7]
      if (!next || new Date(next.ts).getMonth() + 1 !== mark.month) break
      week++
    }
    if (week - lastRight < need) continue
    out.push({ week, month: mark.month })
    lastRight = week
  }
  return out
}

/**
 * LOCAL calendar date key. NOT `toISOString().slice(0, 10)` — that slices UTC
 * and shifts the day across local midnight.
 */
function localDateKey(ts: number): string {
  const d = new Date(ts)
  const m = d.getMonth() + 1
  const day = d.getDate()
  return `${d.getFullYear()}-${m < 10 ? '0' : ''}${m}-${day < 10 ? '0' : ''}${day}`
}

function localMidnight(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function normalizeWeeks(weeks: number | undefined): number {
  if (weeks === undefined || !Number.isFinite(weeks)) return DEFAULT_WEEKS
  return Math.min(MAX_WEEKS, Math.max(MIN_WEEKS, Math.floor(weeks)))
}

/**
 * Quartile thresholds over the NONZERO day counts (GitHub's bucketing): a single
 * 12-task day must not flatten a year of 1-task days onto the lightest swatch.
 * `null` when every active day has the same count — then every active day is
 * level 4, which keeps "the busiest day is the darkest" true in that case.
 */
export function heatmapThresholds(counts: readonly number[]): [number, number, number] | null {
  const sorted = counts.filter((c) => Number.isFinite(c) && c > 0).sort((a, b) => a - b)
  if (sorted.length === 0) return null
  if (sorted[0] === sorted[sorted.length - 1]) return null
  const at = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]
  return [at(0.25), at(0.5), at(0.75)]
}

/**
 * 0 for no tasks; otherwise the quartile tier 1..4. `null` thresholds (or the
 * busiest day itself) ⇒ 4, so the darkest swatch always marks the peak day even
 * when the top quartile's boundary equals the max.
 */
export function heatmapLevel(
  count: number,
  thresholds: readonly [number, number, number] | null,
  maxCount = Number.POSITIVE_INFINITY,
): 0 | 1 | 2 | 3 | 4 {
  if (!Number.isFinite(count) || count <= 0) return 0
  if (!thresholds || count >= maxCount) return 4
  if (count <= thresholds[0]) return 1
  if (count <= thresholds[1]) return 2
  if (count <= thresholds[2]) return 3
  return 4
}

function entryTs(entry: HeatmapEntry): number | null {
  const first = entry?.firstMessageAt
  if (typeof first === 'number' && Number.isFinite(first)) return first
  const created = entry?.createdAt
  if (typeof created === 'number' && Number.isFinite(created)) return created
  return null
}

/**
 * Build the 53-column activity heatmap.
 *
 * One cell = one task (session), bucketed by the LOCAL calendar day of
 * `firstMessageAt ?? createdAt`. Background sessions (automation/plugin runs)
 * are not tasks and are skipped via `isBackgroundSessionId`. Unknown days are
 * gaps with `count: 0`; entries outside the window are ignored, never crash.
 *
 * Window: `weeks` full Sunday-start columns ending with the current week (the
 * last column is the week containing `nowMs`; days after today stay at 0).
 */
export function buildHeatmap(
  entries: readonly HeatmapEntry[],
  nowMs: number,
  opts: { weeks?: number } = {},
): HeatmapGrid {
  const weeks = normalizeWeeks(opts.weeks)
  const len = weeks * 7
  const base = Number.isFinite(nowMs) ? nowMs : Date.now()

  const currentSunday = new Date(localMidnight(base))
  currentSunday.setDate(currentSunday.getDate() - currentSunday.getDay())
  const start = new Date(currentSunday)
  // `setDate` walks the LOCAL calendar, so DST days stay aligned to midnight.
  start.setDate(start.getDate() - (weeks - 1) * 7)

  const days: HeatmapDay[] = []
  const byDate = new Map<string, HeatmapDay>()
  for (let i = 0; i < len; i++) {
    const d = new Date(start)
    d.setDate(start.getDate() + i)
    d.setHours(0, 0, 0, 0)
    const ts = d.getTime()
    const date = localDateKey(ts)
    const day: HeatmapDay = { date, ts, count: 0, level: 0 }
    days.push(day)
    byDate.set(date, day)
  }

  const seen = new Set<string>()
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      const sessionId = entry?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (isBackgroundSessionId(sessionId)) continue
      if (seen.has(sessionId)) continue
      const ts = entryTs(entry)
      if (ts === null) continue
      const day = byDate.get(localDateKey(ts))
      if (!day) continue
      seen.add(sessionId)
      day.count++
    }
  }

  let total = 0
  let activeDays = 0
  let maxCount = 0
  let bestDay: { date: string; count: number } | null = null
  let longestStreak = 0
  let run = 0
  for (const day of days) {
    if (day.count <= 0) {
      run = 0
      continue
    }
    total += day.count
    activeDays++
    run++
    if (run > longestStreak) longestStreak = run
    if (day.count > maxCount) {
      maxCount = day.count
      bestDay = { date: day.date, count: day.count }
    }
  }
  const thresholds = heatmapThresholds(days.map((d) => d.count))
  for (const day of days) day.level = heatmapLevel(day.count, thresholds, maxCount)
  // Walk back from TODAY (not from the last cell — the current week's tail may
  // be in the future). Today empty ⇒ the run may still end yesterday.
  const todayIdx = days.findIndex((d) => d.date === localDateKey(localMidnight(base)))
  let i = todayIdx
  if (i >= 0 && days[i].count === 0) i--
  let currentStreak = 0
  while (i >= 0 && days[i].count > 0) {
    currentStreak++
    i--
  }

  const columns: HeatmapDay[][] = []
  for (let w = 0; w < weeks; w++) columns.push(days.slice(w * 7, w * 7 + 7))

  const monthMarks: { week: number; month: number }[] = []
  for (let w = 0; w < weeks; w++) {
    let month = 0
    for (let wd = 0; wd < 7; wd++) {
      const d = new Date(days[w * 7 + wd].ts)
      if (d.getDate() === 1) {
        month = d.getMonth() + 1
        break
      }
    }
    if (w === 0) month = new Date(days[0].ts).getMonth() + 1 // always label the first column
    if (month > 0) monthMarks.push({ week: w, month })
  }

  return {
    weeks,
    days,
    columns,
    total,
    activeDays,
    maxCount,
    bestDay,
    currentStreak,
    longestStreak,
    monthMarks,
  }
}
