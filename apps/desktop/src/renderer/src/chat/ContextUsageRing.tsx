import { Tooltip } from 'antd'
import { t } from '../i18n/i18n'
import type { ContextUsage } from '../types/session'
import { contextRingView, ringVisible, compactTokenCount, RING_RADIUS, RING_CIRCUMFERENCE } from './contextRingModel'

/**
 * Composer context gauge — sits left of the model picker and shows how much of
 * the *selected* model's context window the conversation already occupies.
 *
 * The window comes from the selected model's metadata (aggregated providers such
 * as freeai declare the lower bound of their pool), falling back to the window
 * recorded when the usage was measured. Switching to a smaller-window model
 * therefore re-scales the ring immediately, before the run starts.
 */
export function ContextUsageRing({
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
  // yet still renders an empty ring so the affordance does not pop in mid-run.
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
    <div className="ft-context-ring-tip">
      <div>{usageLine}</div>
      {warnLine && <div className="ft-context-ring-tip-warn">{warnLine}</div>}
      {compactingLine && <div>{compactingLine}</div>}
    </div>
  )

  return (
    <Tooltip title={title} placement="top">
      <span
        className={`ft-context-ring ft-context-ring-${view.level}${usage?.compacting ? ' ft-context-ring-busy' : ''}`}
        role="img"
        aria-label={[usageLine, warnLine, compactingLine].filter(Boolean).join(' · ')}
        tabIndex={-1}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r={RING_RADIUS} fill="none" stroke="currentColor" strokeWidth="2" opacity="0.18" />
          <circle
            cx="8"
            cy="8"
            r={RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={`${view.dash} ${RING_CIRCUMFERENCE}`}
            transform="rotate(-90 8 8)"
            className="ft-context-ring-arc"
          />
        </svg>
      </span>
    </Tooltip>
  )
}
