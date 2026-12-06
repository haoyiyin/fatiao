import { useRef, useState, useEffect } from 'react'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { TurnProcessGroup } from './turnProcessRail'
import { formatRailDuration, shouldCollapseRailOnFinish } from './turnProcessRail'
import { ToolCallRow } from './StreamRows'

interface TurnProcessRailProps {
  group: TurnProcessGroup
}

export function TurnProcessRail({ group }: TurnProcessRailProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [expanded, setExpanded] = useState(group.isActive)
  const wasActiveRef = useRef(group.isActive)
  const userInteractedRef = useRef(false)

  // Auto-collapse when active -> inactive transition and user didn't interact
  useEffect(() => {
    if (wasActiveRef.current && !group.isActive && !userInteractedRef.current) {
      setExpanded(false)
    }
    wasActiveRef.current = group.isActive
  }, [group.isActive])

  const toggleExpand = (): void => {
    userInteractedRef.current = true
    setExpanded((v) => !v)
  }

  const handleStepClick = (): void => {
    userInteractedRef.current = true
  }

  const summaryText = (() => {
    if (group.failedCount > 0) {
      return t(locale, 'chat.rail.summaryWithFailure', {
        count: group.stepCount,
        failed: group.failedCount,
        duration: formatRailDuration(group.totalDurationMs),
      })
    }
    if (group.totalDurationMs != null) {
      return t(locale, 'chat.rail.summary', {
        count: group.stepCount,
        duration: formatRailDuration(group.totalDurationMs),
      })
    }
    return t(locale, 'chat.rail.summaryNoDuration', {
      count: group.stepCount,
    })
  })()

  const ariaExpanded = expanded || group.isActive

  return (
    <div className="ft-turn-rail" data-step-count={group.stepCount}>
      <button
        type="button"
        className="ft-turn-rail-toggle"
        onClick={toggleExpand}
        aria-expanded={ariaExpanded}
        aria-label={summaryText}
        title={summaryText}
      >
        <span className="ft-turn-rail-summary">{summaryText}</span>
        {group.failedCount > 0 && (
          <span className="ft-turn-rail-failed-badge">· {t(locale, 'chat.rail.failedBadge', { count: group.failedCount })}</span>
        )}
        <span className="ft-turn-rail-chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      </button>
      {expanded && (
        <div className="ft-turn-rail-body">
          {group.steps.map((step, idx) => (
            <div
              key={`${step.kind}-${idx}`}
              className={`ft-turn-rail-step ft-turn-rail-step-${step.kind}`}
              onClick={handleStepClick}
            >
              {step.kind === 'thinking' ? (
                <ThinkingStep step={step} locale={locale} />
              ) : (
                <ToolCallRow message={step.message} />
              )}
            </div>
          ))}
          {group.postToolWaiting && (
            <div className="ft-phase-hint">
              <span className="ft-run-spinner" aria-hidden />
              <span>{t(locale, 'chat.phase.synthesizing')}</span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ThinkingStep({ step, locale }: { step: NonNullable<TurnProcessGroup['steps'][number]> & { kind: 'thinking' }; locale: string }): JSX.Element {
  const [collapsed, setCollapsed] = useState(true)

  return (
    <div className="ft-thinking-step">
      <button
        type="button"
        className="ft-thinking-step-toggle"
        onClick={() => setCollapsed((v) => !v)}
        aria-expanded={!collapsed}
        aria-label={collapsed ? t(locale, 'chat.thinking.expand') : t(locale, 'chat.thinking.collapse')}
      >
        <span className="ft-thinking-step-chevron">{collapsed ? '▸' : '▾'}</span>
        <span>{t(locale, 'chat.rail.thinkingStep')}</span>
        {step.durationMs != null && (
          <span className="ft-thinking-step-duration">{formatRailDuration(step.durationMs)}</span>
        )}
      </button>
      {!collapsed && (
        <div className="ft-thinking-step-content">
          <pre>{step.text}</pre>
        </div>
      )}
    </div>
  )
}
