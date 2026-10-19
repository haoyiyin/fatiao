import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { t } from '../i18n/i18n'
import { buildHeatmap, monthLabelColumns } from './heatmapModel'
import { heatmapWeekdayTicks } from './heatmapWeekdays'
import { isAtNewest, maxScrollWidth, newestScrollLeft } from './heatmapPin'
import type { HeatmapEntry } from './heatmapModel'

/** Module-scope cache: remounting the hero renders immediately, no refetch. */
let cachedEntries: HeatmapEntry[] | null = null

/** Cell pitch in px — MUST match .ft-heatmap-cell width + .ft-heatmap-columns gap. */
const PITCH = 20
/** Cell box in px — MUST match .ft-heatmap-cell width. */
const CELL = 16

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** Localised full date for the tooltip (`2026年10月17日` in zh). */
function dateLabel(ts: number, locale: string): string {
  const d = new Date(ts)
  if (locale === 'zh') return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
  try {
    return d.toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' })
  } catch {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  }
}

function monthLabel(month: number, locale: string): string {
  if (locale === 'zh') return `${month}月`
  try {
    return new Date(2000, month - 1, 1).toLocaleDateString(locale, { month: 'short' })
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
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (cachedEntries !== null) return
    let alive = true
    void (async () => {
      let next: HeatmapEntry[] = []
      try {
        const api = (window as any).api
        const r = await api?.sessionListIndex?.()
        const raw = r?.ok === true && Array.isArray(r.value?.entries) ? r.value.entries : []
        next = raw.filter((e: any) => e && typeof e.sessionId === 'string')
      } catch {
        next = []
      }
      cachedEntries = next
      if (alive) setEntries(next)
    })()
    return () => {
      alive = false
    }
  }, [])

  const grid = useMemo(() => buildHeatmap(entries, Date.now()), [entries])

  // The newest week is what the page is opened for. Wide windows show all 53
  // columns, but below ~1415px the grid overflows and the scroller's default
  // scrollLeft of 0 parked the viewport on the OLDEST week — the current month
  // sat off-screen with nothing pointing at it. Pin to the right end on mount
  // and keep following it through resizes; a deliberate scroll left opts out so
  // a later resize cannot yank the user back.
  const scrollRef = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const rtl = (): boolean => document.documentElement.dir === 'rtl'
    const pin = (): void => {
      el.scrollLeft = newestScrollLeft(maxScrollWidth(el.scrollWidth, el.clientWidth), rtl())
    }
    let pinned = true
    pin()
    const onScroll = (): void => {
      pinned = isAtNewest(el.scrollLeft, maxScrollWidth(el.scrollWidth, el.clientWidth), rtl())
    }
    const onResize = (): void => {
      if (pinned) pin()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onResize)
    ro?.observe(el)
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro?.disconnect()
    }
  }, [entries])

  const summary =
    grid.total === 0
      ? t(locale, 'hero.heatmap.empty')
      : t(locale, 'hero.heatmap.summary', {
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
      <div className="ft-heatmap-scroll" ref={scrollRef} role="img" aria-label={summary} onMouseLeave={() => setHovered(null)}>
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
          <div className="ft-heatmap-weekdays" aria-hidden="true">
            {weekdays.map((label, i) => (
              <span key={i}>{label}</span>
            ))}
          </div>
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
