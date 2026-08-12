import { useEffect, useRef, useState } from 'react'
import { DownOutlined, UpOutlined, LoadingOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { AppLocale } from '../i18n/i18n'
import type { SubagentAgentView } from '../../../main/agent/types'

/** Map internal cancel codes to locale UI copy. */
function friendlyError(error: string | undefined, locale: AppLocale): string | undefined {
  if (!error) return undefined
  const key = error.trim().toLowerCase()
  if (!key) return undefined
  if (key === 'parent_abort' || key === 'cancelled' || key === 'parent_end') {
    return t(locale, 'subagent.err.stopped')
  }
  if (key === 'session_delete') return t(locale, 'subagent.err.sessionDeleted')
  if (key === 'superseded') return t(locale, 'subagent.err.superseded')
  return error
}

export type SubagentSnapshot = {
  agents: SubagentAgentView[]
  ts?: number
}

const collapseMap = new Map<string, boolean>()
const prevLenBySession = new Map<string, number>()

/** GC collapse entries for removed sessions. */
export function gcSubagentCollapseMap(liveIds: Set<string>): void {
  for (const k of [...collapseMap.keys()]) {
    if (!liveIds.has(k)) collapseMap.delete(k)
  }
  for (const k of [...prevLenBySession.keys()]) {
    if (!liveIds.has(k)) prevLenBySession.delete(k)
  }
}

function statusIcon(status: SubagentAgentView['status']): JSX.Element | string {
  if (status === 'running' || status === 'queued') return <LoadingOutlined spin />
  if (status === 'completed') return '✓'
  if (status === 'failed') return '✗'
  if (status === 'cancelled') return '■'
  return '○'
}

function AgentCard({ agent, locale }: { agent: SubagentAgentView; locale: AppLocale }): JSX.Element {
  const preRef = useRef<HTMLPreElement>(null)
  const stickRef = useRef(true)
  const errText = friendlyError(agent.error, locale)

  useEffect(() => {
    const el = preRef.current
    if (!el || !stickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [agent.text, agent.status, agent.activeTool])

  const onScroll = () => {
    const el = preRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    stickRef.current = dist < 24
  }

  return (
    <div className={`ft-subagent-card is-${agent.status}`}>
      <div className="ft-subagent-card-head">
        <span className="ft-subagent-status">{statusIcon(agent.status)}</span>
        <span className="ft-subagent-name">{agent.name}</span>
        <span className="ft-subagent-desc">{agent.description}</span>
        {agent.activeTool ? (
          <span className="ft-subagent-tool">{agent.activeTool}</span>
        ) : null}
      </div>
      {errText ? <div className="ft-subagent-error">{errText}</div> : null}
      {agent.text ? (
        <pre ref={preRef} className="ft-subagent-text" onScroll={onScroll}>
          {agent.text}
        </pre>
      ) : null}
    </div>
  )
}

export default function SubagentPanel({
  snapshot,
  sessionId,
}: {
  snapshot: SubagentSnapshot | null
  sessionId?: string
}): JSX.Element | null {
  const { settings } = useSettings()
  const locale = settings.locale

  const storedCollapsed = sessionId ? (collapseMap.get(sessionId) ?? false) : false
  const [collapsedState, setCollapsed] = useState(storedCollapsed)

  useEffect(() => {
    setCollapsed(sessionId ? (collapseMap.get(sessionId) ?? false) : false)
  }, [sessionId])

  useEffect(() => {
    if (!sessionId) return
    const len = snapshot?.agents.length ?? 0
    const prev = prevLenBySession.get(sessionId) ?? 0
    if (len > 0 && prev === 0) {
      collapseMap.set(sessionId, false)
      setCollapsed(false)
    }
    prevLenBySession.set(sessionId, len)
  }, [snapshot?.agents.length, sessionId])

  if (!snapshot || snapshot.agents.length === 0) return null

  const toggle = () => {
    const next = !collapsedState
    setCollapsed(next)
    if (sessionId) collapseMap.set(sessionId, next)
  }

  const running = snapshot.agents.filter(
    (a) => a.status === 'running' || a.status === 'queued',
  ).length
  const total = snapshot.agents.length

  return (
    <div className="ft-subagent-panel">
      <div
        className="ft-subagent-header"
        onClick={toggle}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') toggle()
        }}
        aria-label={collapsedState ? t(locale, 'subagent.expand') : t(locale, 'subagent.collapse')}
        title={collapsedState ? t(locale, 'subagent.expand') : t(locale, 'subagent.collapse')}
      >
        <span>
          {t(locale, 'subagent.heading')} ({running}/{total})
        </span>
        {collapsedState ? <UpOutlined /> : <DownOutlined />}
      </div>
      {!collapsedState && (
        <div className="ft-subagent-list">
          {snapshot.agents.map((agent) => (
            <AgentCard key={agent.id} agent={agent} locale={locale} />
          ))}
        </div>
      )}
    </div>
  )
}
