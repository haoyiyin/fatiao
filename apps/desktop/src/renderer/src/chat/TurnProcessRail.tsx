import { memo, useRef, useState, useEffect, useMemo } from 'react'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { TurnProcessGroup } from './turnProcessRailModel'
import { formatRailDuration, shouldCollapseRailOnFinish } from './turnProcessRailModel'
import { ToolCallRow } from './StreamRows'

interface TurnProcessRailProps {
  group: TurnProcessGroup
}

/** #318 — the rail moves from `trailingActiveRail` (a sibling of the message
 * list) to `railByAssistantId` (inside the final bubble) on the first assistant
 * token. That is a different React position, so the component REMOUNTS and its
 * local `expanded`/`userInteractedRef` reset — a user who had collapsed the rail
 * saw it pop open again. The memory is keyed by the model's stable `turnKey`
 * (not the id-derived `key`), bounded so long sessions don't grow forever. */
type RailUiMemory = { expanded: boolean | null; userInteracted: boolean }
const railUiMemory = new Map<string, RailUiMemory>()
const RAIL_UI_MEMORY_MAX = 100
function memoryKeyOf(group: TurnProcessGroup): string {
  return group.turnKey || group.key
}
function rememberRailUi(key: string, next: RailUiMemory): void {
  railUiMemory.delete(key)
  railUiMemory.set(key, next)
  while (railUiMemory.size > RAIL_UI_MEMORY_MAX) {
    const oldest = railUiMemory.keys().next()
    if (oldest.done) break
    railUiMemory.delete(oldest.value)
  }
}

function TurnProcessRailInner({ group }: TurnProcessRailProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const memoryKey = memoryKeyOf(group)
  const saved = railUiMemory.get(memoryKey)
  const [expanded, setExpanded] = useState(saved?.expanded ?? group.isActive)
  const wasActiveRef = useRef(group.isActive)
  const userInteractedRef = useRef(saved?.userInteracted ?? false)
  const [liveMs, setLiveMs] = useState<number | null>(null)
  const activeStartRef = useRef<number | null>(null)
  // U5 — derive the live elapsed base from the FIRST step's real wall-clock
  // start. A thinking step used to hard-code `undefined` here, so the timer fell
  // back to `Date.now()` on every mount/handoff and reset the run to 0ms.
  const elapsedBaseTime = useMemo(() => {
    if (!group.isActive) return null
    const firstStep = group.steps[0]
    let createdAt: number | undefined
    if (firstStep?.kind === 'thinking') {
      createdAt = firstStep.startedAt
    } else if (firstStep?.kind === 'tool') {
      createdAt = firstStep.message.createdAt ?? undefined
    }
    return createdAt ?? (activeStartRef.current ?? Date.now())
  }, [group.steps, group.isActive])

  useEffect(() => {
    if (!group.isActive) {
      activeStartRef.current = null
      setLiveMs(null)
      return
    }
    // Use elapsedBaseTime for stable timer across mount handoff
    if (activeStartRef.current == null && elapsedBaseTime != null) {
      activeStartRef.current = elapsedBaseTime
    } else if (activeStartRef.current == null) {
      activeStartRef.current = Date.now()
    }
    // U5 — seed the elapsed value immediately: the rail used to render no
    // duration for the first 200ms tick (blank flash on mount/handoff).
    setLiveMs(Math.max(0, Date.now() - (activeStartRef.current ?? Date.now())))
    const interval = setInterval(() => setLiveMs(Date.now() - (activeStartRef.current ?? Date.now())), 200)
    return () => clearInterval(interval)
  }, [group.isActive, elapsedBaseTime])

  // Auto-collapse when active -> inactive transition and user didn't interact
  useEffect(() => {
    if (shouldCollapseRailOnFinish(wasActiveRef.current, group.isActive, userInteractedRef.current)) {
      setExpanded(false)
      rememberRailUi(memoryKey, { expanded: false, userInteracted: userInteractedRef.current })
    }
    wasActiveRef.current = group.isActive
  }, [group.isActive, memoryKey])

  const toggleExpand = (): void => {
    userInteractedRef.current = true
    const next = !expanded
    setExpanded(next)
    rememberRailUi(memoryKey, { expanded: next, userInteracted: true })
  }

  const handleStepClick = (): void => {
    userInteractedRef.current = true
    rememberRailUi(memoryKey, { expanded, userInteracted: true })
  }

  const summaryText = t(locale, 'chat.rail.summaryNoDuration', { count: group.stepCount })

  return (
    <div className="ft-turn-rail" data-step-count={group.stepCount} data-active={group.isActive || undefined}>
      <button
        type="button"
        className="ft-turn-rail-toggle"
        onClick={toggleExpand}
        aria-expanded={expanded}
        aria-label={summaryText}
        title={summaryText}
      >
        {group.isActive && <span className="ft-thinking-live-dot" aria-hidden="true" />}
        <span className="ft-turn-rail-chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        <span className="ft-turn-rail-summary">{summaryText}</span>
        {group.failedCount > 0 && (
          <span className="ft-turn-rail-failed-badge">{t(locale, 'chat.rail.failedBadge', { count: group.failedCount })}</span>
        )}
        {group.isActive && liveMs != null ? (
          <span className="ft-turn-rail-meta">{formatRailDuration(liveMs)}</span>
        ) : group.totalDurationMs != null ? (
          <span className="ft-turn-rail-meta">{formatRailDuration(group.totalDurationMs)}</span>
        ) : null}
      </button>
      {expanded && (
        <div className="ft-turn-rail-body">
          {group.steps.map((step, idx) => (
            <div
              key={`${step.kind}-${idx}`}
              className={`ft-turn-rail-step ft-turn-rail-step-${step.kind}`}
              data-step-status={step.kind === 'tool' ? (step.message.toolRunning ? 'running' : step.message.toolOk ? 'ok' : 'fail') : (step.streaming ? 'running' : 'ok')}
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
            <div className="ft-turn-rail-step ft-turn-rail-step-phase" data-step-status="running">
              <div className="ft-phase-hint">
                <span className="ft-run-spinner" aria-hidden />
                <span>{t(locale, 'chat.phase.synthesizing')}</span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ThinkingStep({ step, locale }: { step: NonNullable<TurnProcessGroup['steps'][number]> & { kind: 'thinking' }; locale: string }): JSX.Element {
  const [collapsed, setCollapsed] = useState(!step.streaming)
  const firstLine = step.text.split('\n').find((l) => l.trim().length > 0) ?? ''
  const snippet = firstLine.length > 0 ? firstLine.slice(0, 80) : t(locale, 'chat.rail.thinkingStep')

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
        <span className="ft-thinking-step-snippet">{snippet}</span>
        {step.durationMs != null && (
          <span className="ft-thinking-step-duration">{formatRailDuration(step.durationMs)}</span>
        )}
      </button>
      {!collapsed && (
        <div className="ft-thinking-step-content">
          <div className="ft-thinking-step-body">{step.text}</div>
        </div>
      )}
    </div>
  )
}

export const TurnProcessRail = memo(TurnProcessRailInner)
