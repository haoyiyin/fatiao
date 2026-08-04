import { useState, useEffect } from 'react'
import { DownOutlined, UpOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

export type TodoSnapshot = {
  tasks: Array<{
    id: number
    subject: string
    status: 'pending' | 'in_progress' | 'completed'
    activeForm?: string
    blockedBy?: number[]
  }>
  nextId: number
  ts?: number
}

const collapseMap = new Map<string, boolean>()

/** GC collapse entries for removed sessions (called from useAgentBridge). */
export function gcTodoCollapseMap(liveIds: Set<string>): void {
  for (const k of [...collapseMap.keys()]) {
    if (!liveIds.has(k)) collapseMap.delete(k)
  }
  for (const k of [...prevLenBySession.keys()]) {
    if (!liveIds.has(k)) prevLenBySession.delete(k)
  }
}

const prevLenBySession = new Map<string, number>()

export default function TodoPanel({
  snapshot,
  sessionId,
}: {
  snapshot: TodoSnapshot | null
  sessionId?: string
}): JSX.Element | null {
  const { settings } = useSettings()
  const locale = settings.locale

  const storedCollapsed = sessionId ? (collapseMap.get(sessionId) ?? false) : false
  const [collapsedState, setCollapsed] = useState(storedCollapsed)

  // resync collapsed on sessionId change
  useEffect(() => {
    setCollapsed(sessionId ? (collapseMap.get(sessionId) ?? false) : false)
  }, [sessionId])

  useEffect(() => {
    if (!sessionId) return
    const len = snapshot?.tasks.length ?? 0
    const prev = prevLenBySession.get(sessionId) ?? 0
    if (len > 0 && prev === 0) {
      collapseMap.set(sessionId, false)
      setCollapsed(false)
    }
    prevLenBySession.set(sessionId, len)
  }, [snapshot?.tasks.length, sessionId])

  if (!snapshot || snapshot.tasks.length === 0) return null

  const toggle = () => {
    const next = !collapsedState
    setCollapsed(next)
    if (sessionId) collapseMap.set(sessionId, next)
  }

  const done = snapshot.tasks.filter((t) => t.status === 'completed').length
  const total = snapshot.tasks.length
  const visible = collapsedState ? [] : snapshot.tasks.slice(0, 10)
  const overflow = collapsedState ? 0 : Math.max(0, snapshot.tasks.length - 10)

  return (
    <div className="ft-todo-panel">
      <div
        className="ft-todo-header"
        onClick={toggle}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') toggle() }}
        aria-label={collapsedState ? t(locale, 'todo.expand') : t(locale, 'todo.collapse')}
        title={collapsedState ? t(locale, 'todo.expand') : t(locale, 'todo.collapse')}
      >
        <span>
          {t(locale, 'todo.heading')} ({done}/{total})
        </span>
        {collapsedState ? <UpOutlined /> : <DownOutlined />}
      </div>
      {!collapsedState && (
        <div className="ft-todo-list">
          {visible.map((task) => (
            <div
              key={task.id}
              className={`ft-todo-row${task.status === 'completed' ? ' is-completed' : ''}${task.status === 'in_progress' ? ' is-progress' : ''}`}
            >
              <span className="ft-todo-status">
                {task.status === 'completed' ? '✓' : task.status === 'in_progress' ? '◐' : '○'}
              </span>
              <span className="ft-todo-subject">{task.subject}</span>
              {task.status === 'in_progress' && task.activeForm && (
                <span className="ft-todo-active"> {task.activeForm}</span>
              )}
              {task.blockedBy && task.blockedBy.length > 0 && (
                <span className="ft-todo-blocked">
                  {' '}
                  ⛓ {task.blockedBy.map((id) => `#${id}`).join(',')}
                </span>
              )}
            </div>
          ))}
          {overflow > 0 && (
            <div className="ft-todo-more">{t(locale, 'todo.more', { n: overflow })}</div>
          )}
        </div>
      )}
    </div>
  )
}
