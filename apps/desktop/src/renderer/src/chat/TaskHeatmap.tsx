import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { localeToLangTag, t } from '../i18n/i18n'
import { buildHeatmap, monthLabelColumns } from './heatmapModel'
import { heatmapWeekdayTicks } from './heatmapWeekdays'
import { isAtNewest, maxScrollWidth, newestScrollLeft, scrollFades } from './heatmapPin'
import type { HeatmapEntry } from './heatmapModel'

/** Module-scope cache: remounting the hero renders immediately, no refetch. */
let cachedEntries: HeatmapEntry[] | null = null

/** Cell pitch in px — MUST match .ft-heatmap-cell width + .ft-heatmap-columns gap. */
const PITCH = 20
/** Cell box in px — MUST match .ft-heatmap-cell width. */
const CELL = 16
/** Weekday-gutter width in px — MUST match `.ft-heatmap-weekdays` (22px) + its 8px gap,
 *  i.e. the width of `.ft-heatmap-gutter` in App.css. */
export const GUTTER = 22 + 8

/**
 * Where the weekday gutter lives relative to `.ft-heatmap-scroll`.
 *
 * `inside-scroller` is the layout that shipped and broke: the gutter column was the
 * first child of `.ft-heatmap-body`, so it travelled with the grid. Because the
 * scroller mounts pinned to the newest week (`newestScrollLeft`, 1086px of content in
 * a 446..926px viewport) the gutter's left edge landed at x=-343/-233/-109 and the
 * whole axis sat outside the panel at 800x560 / 900x670 / 1024x640.
 */
export type GutterNesting = 'inside-scroller' | 'sibling-of-scroller'

export interface HeatmapGutterInput {
  /** `.ft-heatmap` border-box left edge, window coordinates. */
  cardX: number
  /** `.ft-heatmap` padding-left. */
  paddingLeft: number
  /** Weekday gutter width (`GUTTER`). */
  gutterWidth: number
  /** `.ft-heatmap-months` margin-left as it is APPLIED inside the scroller. */
  monthMarginLeft: number
  /** `.ft-heatmap-scroll` scrollLeft (negative under RTL). */
  scrollLeft: number
  nesting: GutterNesting
}

export interface HeatmapGutterPlacement {
  /** `.ft-heatmap-scroll` border-box left edge. */
  scrollBoxX: number
  /** Weekday gutter left edge. */
  gutterX: number
  /** Weekday gutter right edge — the scroller starts here when it is a sibling. */
  gutterRight: number
  /** x of the month label anchored on week 0. */
  monthLabelX: number
  /** x of the first week column. */
  firstColumnX: number
  /** `monthLabelX - firstColumnX` — pin it below 1px or the strip lies about the grid. */
  monthColumnDelta: number
}

/**
 * Pure placement model for the two heatmap gutters (weekday axis + month strip).
 *
 * It exists because the acceptance criterion for QA-1026 §2 is a bounding-rect
 * measurement that plain-node assertions cannot take: this function reproduces the
 * measured -343/-233/-109 for the shipped `inside-scroller` nesting and returns the
 * scroll-independent placement for the `sibling-of-scroller` structure that fixes it.
 * App.css carries the matching boxes (see `.ft-heatmap-tracks` / `.ft-heatmap-gutter`).
 */
export function heatmapGutterPlacement(i: HeatmapGutterInput): HeatmapGutterPlacement {
  const contentX = i.cardX + i.paddingLeft
  if (i.nesting === 'inside-scroller') {
    // Legacy: gutter is `.ft-heatmap-body`'s first child, i.e. scrolling content.
    const gutterX = contentX - i.scrollLeft
    return {
      scrollBoxX: contentX,
      gutterX,
      gutterRight: gutterX + i.gutterWidth,
      monthLabelX: contentX + i.monthMarginLeft - i.scrollLeft,
      firstColumnX: contentX + i.gutterWidth - i.scrollLeft,
      monthColumnDelta: i.monthMarginLeft - i.gutterWidth,
    }
  }
  // Fixed: gutter is a sibling of the scroller, so it only depends on the card box.
  const gutterX = contentX
  const scrollBoxX = gutterX + i.gutterWidth
  return {
    scrollBoxX,
    gutterX,
    gutterRight: gutterX + i.gutterWidth,
    monthLabelX: scrollBoxX + i.monthMarginLeft - i.scrollLeft,
    firstColumnX: scrollBoxX - i.scrollLeft,
    monthColumnDelta: i.monthMarginLeft,
  }
}

/**
 * Which summary sentence to render. `total === 1` takes the singular variant, but only
 * when the locale actually defines it: the key is owned by i18n.ts (lane-D) and `t()`
 * returns the raw key when a dictionary has not shipped it yet, which would put
 * `hero.heatmap.summaryOne` on screen. n=0/2+ always take the plural key.
 */
export function heatmapSummaryKey(total: number, hasSingular: boolean): string {
  return total === 1 && hasSingular ? 'hero.heatmap.summaryOne' : 'hero.heatmap.summary'
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** Localised full date for the tooltip (`2026年10月17日` in zh).
 *
 *  The `Intl` path goes through `localeToLangTag`, never the raw settings code, so
 *  every shipped locale (`zh-hant`, `ja`, `ko`, `ru`, `vi`, `ar`, `es`) and any
 *  region-tagged caller (`zh-TW`, `ar-EG`) resolves to one BCP-47 tag instead of
 *  leaning on ICU's case-folding or inheriting a region's digit system. */
function dateLabel(ts: number, locale: string): string {
  const d = new Date(ts)
  if (locale.toLowerCase().startsWith('zh')) return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
  try {
    return d.toLocaleDateString(localeToLangTag(locale), { year: 'numeric', month: 'short', day: 'numeric' })
  } catch {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  }
}

function monthLabel(month: number, locale: string): string {
  if (locale.toLowerCase().startsWith('zh')) return `${month}月`
  try {
    return new Date(2000, month - 1, 1).toLocaleDateString(localeToLangTag(locale), { month: 'short' })
  } catch {
    return String(month)
  }
}

interface Hovered {
  ts: number
  count: number
  /** Cell centre in `.ft-heatmap` coordinates — the tooltip anchors here. */
  x: number
  y: number
  /** Grid content width, so the bubble can be clamped inside the panel. */
  width: number
  /** Weekday row 0..6 — the top two rows flip the bubble below the cell so it
   *  never covers the month labels. */
  row: number
}

/**
 * GitHub-style usage heatmap for the New-Task hero: 53 weeks of task counts.
 *
 * The tooltip is one hand-positioned node, not antd's per-cell Tooltip: 371 antd
 * popups is absurd, and a single shared Tooltip anchors to the grid box instead
 * of the hovered cell (which put the bubble under the wrong column).
 */
export function TaskHeatmap({ locale }: { locale: string }): JSX.Element {
  const [entries, setEntries] = useState<HeatmapEntry[]>(() => cachedEntries ?? [])
  const [hovered, setHovered] = useState<Hovered | null>(null)
  // Which physical edges currently hide content. Drives the soft mask in App.css:
  // a hard-clipped month label read as `ay` and a sliced cell column looked broken.
  const [fades, setFades] = useState<{ left: boolean; right: boolean }>({ left: false, right: false })
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let alive = true
    let inflight = false
    const load = async (force: boolean): Promise<void> => {
      if (!force && cachedEntries !== null) return
      if (inflight) return
      inflight = true
      try {
        const api = (window as any).api
        const r = await api?.sessionListIndex?.()
        const ok = r?.ok === true && Array.isArray(r.value?.entries)
        if (!ok) {
          // Never cache [] permanently on a failed fetch: the next
          // sessions-changed / remount retries.
          if (alive) setEntries(cachedEntries ?? [])
          return
        }
        const next = (r.value.entries as any[]).filter((e: any) => e && typeof e.sessionId === 'string')
        cachedEntries = next
        if (alive) setEntries(next)
      } catch {
        if (alive) setEntries(cachedEntries ?? [])
      } finally {
        inflight = false
      }
    }
    void load(false)
    const api: any = (window as any).api
    const off =
      typeof api?.onSessionsChanged === 'function'
        ? api.onSessionsChanged(() => {
            cachedEntries = null
            void load(true)
          })
        : undefined
    return () => {
      alive = false
      if (typeof off === 'function') off()
    }
  }, [])

  const grid = useMemo(() => buildHeatmap(entries, Date.now()), [entries])

  // The newest week is what the page is opened for. Wide windows show all 53
  // columns, but below ~1415px the grid overflows. LTR: the default scrollLeft
  // of 0 parks the viewport on the OLDEST week, so pin to `max`. RTL: Chromium's
  // scroller starts at 0, which IS the newest week (`-max` is the oldest one).
  // `newestScrollLeft` owns both targets. Keep following it through resizes; a
  // deliberate scroll away opts out so a later resize cannot yank the user back.
  const scrollRef = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const rtl = (): boolean => document.documentElement.dir === 'rtl'
    const pin = (): void => {
      el.scrollLeft = newestScrollLeft(maxScrollWidth(el.scrollWidth, el.clientWidth), rtl())
    }
    // The mask state is derived, never latched: it must reflect the real
    // scrollLeft in BOTH coordinate ranges (`[0..max]` LTR, `[-max..0]` RTL).
    const syncFades = (): void => {
      const next = scrollFades(el.scrollLeft, maxScrollWidth(el.scrollWidth, el.clientWidth), rtl())
      setFades((prev) => (prev.left === next.left && prev.right === next.right ? prev : next))
    }
    let pinned = true
    pin()
    syncFades()
    const onScroll = (): void => {
      pinned = isAtNewest(el.scrollLeft, maxScrollWidth(el.scrollWidth, el.clientWidth), rtl())
      syncFades()
    }
    const onResize = (): void => {
      if (pinned) pin()
      syncFades()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onResize)
    ro?.observe(el)
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro?.disconnect()
    }
  }, [entries])

  // QA-1026 §5 — "1 tasks · 1 active days": fix the plural at the call site (n===1 takes
  // the singular key) instead of teaching `t()` a plural engine. `summaryOne` is
  // resolved first so a dictionary that has not shipped the key cannot leak it.
  const summaryOne = t(locale, 'hero.heatmap.summaryOne')
  const summary =
    grid.total === 0
      ? t(locale, 'hero.heatmap.empty')
      : t(locale, heatmapSummaryKey(grid.total, summaryOne !== 'hero.heatmap.summaryOne'), {
          weeks: grid.weeks,
          total: grid.total,
          active: grid.activeDays,
          longest: grid.longestStreak,
        })

  const tipText = hovered
    ? hovered.count === 0
      ? t(locale, 'hero.heatmap.none')
      : hovered.count === 1
        ? t(locale, 'hero.heatmap.dayOne', { date: dateLabel(hovered.ts, locale) })
        : t(locale, 'hero.heatmap.day', { date: dateLabel(hovered.ts, locale), n: hovered.count })
    : ''

  const weekdays = heatmapWeekdayTicks(locale)

  const stats = [
    { label: t(locale, 'hero.heatmap.stat.total'), value: grid.total },
    { label: t(locale, 'hero.heatmap.stat.active'), value: grid.activeDays },
    { label: t(locale, 'hero.heatmap.stat.streak'), value: grid.currentStreak },
    { label: t(locale, 'hero.heatmap.stat.longest'), value: grid.longestStreak },
  ]

  // Month labels sit over the column holding day 1 and are nudged right (never
  // dropped) when a short month would collide with the previous label.
  const monthLabels = useMemo(
    () => monthLabelColumns(grid.monthMarks, grid.days, grid.weeks, (m) => (monthLabel(m, locale).length * 6.2 + 3) / PITCH),
    [grid.monthMarks, grid.days, grid.weeks, locale],
  )

  const onCellEnter = (day: { ts: number; count: number }, el: HTMLElement, row: number): void => {
    const root = rootRef.current
    if (!root) return
    const cell = el.getBoundingClientRect()
    const box = root.getBoundingClientRect()
    setHovered({
      ts: day.ts,
      count: day.count,
      x: cell.left - box.left + cell.width / 2,
      y: cell.top - box.top,
      width: box.width,
      row,
    })
  }

  return (
    <div className="ft-heatmap" ref={rootRef}>
      <div className="ft-heatmap-stats">
        {stats.map((s) => (
          <div className="ft-heatmap-stat" key={s.label}>
            <span className="ft-heatmap-stat-value">{s.value}</span>
            <span className="ft-heatmap-stat-label">{s.label}</span>
          </div>
        ))}
      </div>
      {/* QA-1026 §2 — the weekday gutter is a SIBLING of the horizontal scroller and
          never a descendant of it. `.ft-heatmap-scroll` mounts pinned to the newest week,
          so anything inside it slides left: keeping the axis in there put it at x=-313 on
          an 800px window. Out here it cannot scroll, and the scroller keeps the
          newestScrollLeft behaviour untouched. */}
      <div className="ft-heatmap-tracks">
        <div className="ft-heatmap-gutter" aria-hidden="true">
          {/* Matches .ft-heatmap-months' height so weekday row 0 lines up with cell row 0. */}
          <span className="ft-heatmap-gutter-spacer" />
          <div className="ft-heatmap-weekdays">
            {weekdays.map((label, i) => (
              <span key={i}>{label}</span>
            ))}
          </div>
        </div>
        <div
          className="ft-heatmap-scroll"
          ref={scrollRef}
          role="img"
          aria-label={summary}
          data-fade-left={fades.left ? '1' : undefined}
          data-fade-right={fades.right ? '1' : undefined}
          onMouseLeave={() => setHovered(null)}
        >
          <div
            className="ft-heatmap-months"
            aria-hidden="true"
            style={{ width: grid.weeks * PITCH - (PITCH - CELL) } as CSSProperties}
          >
            <span className="ft-heatmap-month-spacer" />
            {monthLabels.map((mark) => (
              <span
                key={`${mark.week}-${mark.month}`}
                className="ft-heatmap-month"
                style={{ '--wk': mark.week } as CSSProperties}
              >
                {monthLabel(mark.month, locale)}
              </span>
            ))}
          </div>
          <div className="ft-heatmap-body">
            <div className="ft-heatmap-columns">
              {grid.columns.map((column, w) => (
                <div className="ft-heatmap-column" key={w}>
                  {column.map((day, row) => (
                    <span
                      key={day.date}
                      className="ft-heatmap-cell"
                      data-level={day.level}
                      data-date={day.date}
                      data-count={day.count}
                      onMouseEnter={(e) => onCellEnter(day, e.currentTarget, row)}
                    />
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
      {hovered !== null && (() => {
        // Clamp the bubble's centre so a cell near the panel edge doesn't push
        // the label past the window. Rows 0-1 sit under the month labels, so
        // their bubble flips below the cell instead of covering the labels.
        const left = Math.min(Math.max(hovered.x, 80), Math.max(80, hovered.width - 80))
        const flip = hovered.row < 2
        return (
          <div
            className={flip ? 'ft-heatmap-tip ft-heatmap-tip-below' : 'ft-heatmap-tip'}
            style={{ left, top: flip ? hovered.y + 18 : hovered.y } as CSSProperties}
            role="tooltip"
          >
            {tipText}
          </div>
        )
      })()}
      <div className="ft-heatmap-foot">
        <div className="ft-heatmap-summary">{summary}</div>
        <div className="ft-heatmap-legend" aria-hidden="true">
          <span className="ft-heatmap-legend-label">{t(locale, 'hero.heatmap.less')}</span>
          {([0, 1, 2, 3, 4] as const).map((level) => (
            <span key={level} className="ft-heatmap-cell" data-level={level} />
          ))}
          <span className="ft-heatmap-legend-label">{t(locale, 'hero.heatmap.more')}</span>
        </div>
      </div>
    </div>
  )
}
