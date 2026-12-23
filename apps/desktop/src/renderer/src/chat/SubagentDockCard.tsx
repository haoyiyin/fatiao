import { useEffect, useState } from 'react'
import { Tag } from 'antd'
import { t, type AppLocale, type MessageKey } from '../i18n/i18n'

export interface SubagentAgentView {
  id?: string
  name?: string
  status?: string
  activity?: string
  activeTool?: string
  text?: string
}

const SUBAGENT_STATUS_KEYS: Record<string, MessageKey> = {
  running: 'subagent.status.running' as MessageKey,
  queued: 'subagent.status.queued' as MessageKey,
  completed: 'subagent.status.completed' as MessageKey,
  failed: 'subagent.status.failed' as MessageKey,
  cancelled: 'subagent.status.cancelled' as MessageKey,
}

export function normalizeSubagentAgents(raw: unknown): SubagentAgentView[] {
  if (!Array.isArray(raw)) return []
  const out: SubagentAgentView[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const agent: SubagentAgentView = {}
    if (typeof rec.id === 'string') agent.id = rec.id
    if (typeof rec.name === 'string') agent.name = rec.name
    if (typeof rec.status === 'string') agent.status = rec.status
    if (typeof rec.activity === 'string') agent.activity = rec.activity
    if (typeof rec.activeTool === 'string') agent.activeTool = rec.activeTool
    if (typeof rec.text === 'string') agent.text = rec.text
    out.push(agent)
  }
  return out
}

export function subagentStatusColor(status: string | undefined): string {
  if (status === 'running' || status === 'queued') return 'processing'
  if (status === 'completed') return 'success'
  if (status === 'failed') return 'error'
  return 'default'
}

export function subagentStatusText(status: string | undefined, locale: AppLocale): string {
  if (!status) return ''
  const key = SUBAGENT_STATUS_KEYS[status]
  return key ? t(locale, key) : String(status)
}

/** Live single-line activity: explicit activity → active tool → tail of text. */
export function subagentActivityText(agent: SubagentAgentView, locale: AppLocale): string {
  if (agent.activity) return agent.activity
  if (agent.activeTool) {
    return t(locale, 'subagent.activeTool' as MessageKey, { tool: agent.activeTool })
  }
  if (agent.text) return agent.text.slice(-80)
  return ''
}

export function countActiveSubagents(agents: readonly SubagentAgentView[]): number {
  return agents.filter((a) => a.status === 'running' || a.status === 'queued').length
}

export function isSubagentEvent(payload: unknown): payload is {
  kind: 'subagent'
  sessionId?: unknown
  agents: unknown[]
} {
  if (!payload || typeof payload !== 'object') return false
  const p = payload as Record<string, unknown>
  return p.kind === 'subagent' && Array.isArray(p.agents)
}

const agentsBySession = new Map<string, SubagentAgentView[]>()
const subagentListeners = new Set<() => void>()
let subagentUnsubscribe: (() => void) | null = null

function notifySubagentListeners(): void {
  for (const fn of subagentListeners) {
    try {
      fn()
    } catch {
      /* ignore listener failures */
    }
  }
}

function ensureSubagentSubscription(): void {
  if (subagentUnsubscribe) return
  const api = typeof window !== 'undefined' ? window.api : undefined
  if (typeof api?.onAgentLog !== 'function') return
  subagentUnsubscribe = api.onAgentLog((payload: unknown) => {
    if (!isSubagentEvent(payload)) return
    if (payload.sessionId == null) return
    const sid = String(payload.sessionId)
    if (!sid) return
    agentsBySession.set(sid, normalizeSubagentAgents(payload.agents))
    notifySubagentListeners()
  })
}

function releaseSubagentSubscription(): void {
  if (subagentListeners.size > 0 || !subagentUnsubscribe) return
  try {
    subagentUnsubscribe()
  } catch {
    /* ignore unsubscribe failures */
  }
  subagentUnsubscribe = null
}

export function getSubagentAgents(sessionId: string): SubagentAgentView[] {
  return agentsBySession.get(sessionId) ?? []
}

export function SubagentDockCard({
  sessionId,
  locale,
}: {
  sessionId: string | null | undefined
  locale: AppLocale
}): JSX.Element | null {
  const sid = sessionId ? String(sessionId) : ''
  const [tick, setTick] = useState(0)
  const [collapsed, setCollapsed] = useState(false)

  useEffect(() => {
    if (!sid) return undefined
    ensureSubagentSubscription()
    const listener = (): void => setTick((n) => (n + 1) % 1_000_000_000)
    subagentListeners.add(listener)
    listener()
    return () => {
      subagentListeners.delete(listener)
      releaseSubagentSubscription()
    }
  }, [sid])

  // `tick` is read so the module-store subscription always re-renders this card.
  void tick

  if (!sid) return null

  const agents = getSubagentAgents(sid)
  if (agents.length === 0) return null

  const active = countActiveSubagents(agents)
  const total = agents.length

  return (
    <div className="ft-subagent-dock">
      <div
        className="ft-subagent-dock-header"
        role="button"
        tabIndex={0}
        aria-expanded={!collapsed}
        title={t(locale, 'subagent.title' as MessageKey)}
        onClick={() => setCollapsed((c) => !c)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setCollapsed((c) => !c)
          }
        }}
      >
        <span className="ft-subagent-dock-chevron">{collapsed ? '▸' : '▾'}</span>
        <span className="ft-subagent-dock-title">{t(locale, 'subagent.title' as MessageKey)}</span>
        <span className="ft-subagent-dock-count">{`${active}/${total}`}</span>
      </div>
      {!collapsed && (
        <div className="ft-subagent-dock-agents">
          {agents.map((agent, index) => (
            <div key={agent.id || agent.name || `agent-${index}`} className="ft-subagent-dock-row">
              <span className="ft-subagent-dock-name">{agent.name || ''}</span>
              <Tag color={subagentStatusColor(agent.status)} className="ft-subagent-dock-status">
                {subagentStatusText(agent.status, locale)}
              </Tag>
              <span className="ft-subagent-dock-activity">
                {subagentActivityText(agent, locale)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
