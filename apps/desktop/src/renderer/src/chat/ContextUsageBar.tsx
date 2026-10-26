import { Tooltip } from 'antd'
import { t } from '../i18n/i18n'
import type { ContextUsage } from '../types/session'
import { contextRingView, ringVisible, compactTokenCount } from './contextRingModel'

/**
 * Composer context gauge — a LINEAR bar under the card (it used to be an SVG ring
 * left of the model picker; only the pure percent/level/token math is reused from
 * `contextRingModel.ts`, no SVG geometry at all).
 *
 * Shows how much of the *selected* model's context window the conversation already
 * occupies. The window comes from the selected model's metadata (aggregated providers
 * such as freeai declare the lower bound of their pool), falling back to the window
 * recorded when the usage was measured. Switching to a smaller-window model therefore
 * re-scales the bar immediately, before the run starts.
 *
 * Palette stays monochrome (spec §2): ok = --ft-text-secondary, warn = --ft-text,
 * over = --ft-text + a 1px --ft-border-strong outline around the label. No red/green.
 * The colours/track size are App.css's job (wave 2); this file emits the class hooks
 * and the inline fill width only.
 */
export function ContextUsageBar({
  usage,
  selectedWindow,
  locale,
}: {
  usage?: ContextUsage | null
  selectedWindow?: number
  locale: string
}) {
  const view = contextRingView(usage, selectedWindow)
  // No window (model metadata missing) → no gauge at all; a window with no usage
  // yet still renders an empty bar so the affordance does not pop in mid-run.
  if (!ringVisible(view)) return null

  const usageLine =
    view.tokens === null
      ? t(locale, 'composer.context.unknown')
      : `${usage?.estimated ? '≈' : ''}${t(locale, 'composer.context.usage', {
          used: compactTokenCount(view.tokens),
          window: compactTokenCount(view.window),
          percent: String(Math.round(view.percent)),
        })}`
  const warnLine = view.tokens !== null && view.tokens > view.window ? t(locale, 'composer.context.over') : ''
  const compactingLine = usage?.compacting ? t(locale, 'composer.context.compacting') : ''
  const title = (
    <div className="ft-context-bar-tip">
      <div>{usageLine}</div>
      {warnLine && <div className="ft-context-bar-tip-warn">{warnLine}</div>}
      {compactingLine && <div>{compactingLine}</div>}
    </div>
  )
  // 0..100 for the filled portion; the number itself may exceed 100 (a just-switched
  // smaller window) and keeps growing in the label, exactly like the old arc clamped.
  const fillPct = Math.max(0, Math.min(100, view.percent))
  const percentKey = t(locale, 'composer.context.percent', {
    percent: String(Math.round(view.percent)),
  })
  // A locale pack without `composer.context.percent` must not leak the raw key into
  // the label — the numeric form is the spec's own copy (`Math.round(percent)%`).
  const percentLabel = percentKey === 'composer.context.percent' ? `${Math.round(view.percent)}%` : percentKey

  return (
    <Tooltip title={title} placement="top">
      <span
        className={`ft-context-bar ft-context-bar-${view.level}${usage?.compacting ? ' ft-context-bar-busy' : ''}`}
        role="img"
        aria-label={[usageLine, warnLine, compactingLine].filter(Boolean).join(' · ')}
        tabIndex={-1}
      >
        <span className="ft-context-bar-track" aria-hidden="true">
          <span className="ft-context-bar-fill" style={{ width: `${fillPct}%` }} />
        </span>
        <span className="ft-context-bar-label">{percentLabel}</span>
      </span>
    </Tooltip>
  )
}
