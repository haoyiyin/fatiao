import { useCallback, useEffect, useState } from 'react'
import { Button, Checkbox, Tag } from 'antd'
import { t, type AppLocale, type MessageKey } from '../i18n/i18n'

export type TodoTaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'

export interface TodoTaskView {
  id: number
  subject: string
  description?: string
  status: TodoTaskStatus
  activeForm?: string
  blockedBy?: number[]
  owner?: string
}

const TODO_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'in_progress',
  'completed',
  'deleted',
])

export function normalizeTodoTasks(raw: unknown): TodoTaskView[] {
  if (!Array.isArray(raw)) return []
  const out: TodoTaskView[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    if (typeof rec.id !== 'number' || !Number.isFinite(rec.id)) continue
    const status: TodoTaskStatus =
      typeof rec.status === 'string' && TODO_STATUSES.has(rec.status)
        ? (rec.status as TodoTaskStatus)
        : 'pending'
    const task: TodoTaskView = {
      id: rec.id,
      subject: typeof rec.subject === 'string' ? rec.subject : '',
      status,
    }
    if (typeof rec.description === 'string') task.description = rec.description
    if (typeof rec.activeForm === 'string') task.activeForm = rec.activeForm
    if (typeof rec.owner === 'string') task.owner = rec.owner
    if (Array.isArray(rec.blockedBy)) {
      const blocked = rec.blockedBy.filter((x): x is number => typeof x === 'number')
      if (blocked.length > 0) task.blockedBy = blocked
    }
    out.push(task)
  }
  return out
}

export function visibleTodoTasks(tasks: readonly TodoTaskView[]): TodoTaskView[] {
  return tasks.filter((task) => task && task.status !== 'deleted')
}

export function nextTodoStatus(status: TodoTaskStatus): TodoTaskStatus {
  if (status === 'pending') return 'in_progress'
  if (status === 'in_progress') return 'completed'
  return 'pending'
}

export function todoStatusKey(status: TodoTaskStatus): MessageKey {
  if (status === 'in_progress') return 'todo.statusInProgress' as MessageKey
  if (status === 'completed') return 'todo.statusCompleted' as MessageKey
  if (status === 'deleted') return 'todo.statusDeleted' as MessageKey
  return 'todo.statusPending' as MessageKey
}

export function todoStatusColor(status: TodoTaskStatus): string {
  if (status === 'in_progress') return 'processing'
  if (status === 'completed') return 'success'
  if (status === 'deleted') return 'error'
  return 'default'
}

export function todoProgress(tasks: readonly TodoTaskView[]): { done: number; total: number } {
  const visible = visibleTodoTasks(tasks)
  return {
    done: visible.filter((task) => task.status === 'completed').length,
    total: visible.length,
  }
}

export function isTodoEventForSession(payload: unknown, sessionId: string): boolean {
  if (!payload || typeof payload !== 'object') return false
  const p = payload as Record<string, unknown>
  if (p.kind !== 'todo') return false
  if (!Array.isArray(p.tasks)) return false
  if (p.sessionId == null) return false
  return String(p.sessionId) === sessionId
}

export function TodoDockCard({
  sessionId,
  locale,
}: {
  sessionId: string | null | undefined
  locale: AppLocale
}): JSX.Element | null {
  const sid = sessionId ? String(sessionId) : ''
  const [tasks, setTasks] = useState<TodoTaskView[]>([])
  const [collapsed, setCollapsed] = useState(false)

  const refresh = useCallback(() => {
    if (!sid) return
    const api = typeof window !== 'undefined' ? window.api : undefined
    if (typeof api?.todoList !== 'function') return
    try {
      void Promise.resolve(api.todoList({ sessionId: sid }))
        .then((value) => {
          if (value && value.ok && Array.isArray(value.tasks)) {
            setTasks(normalizeTodoTasks(value.tasks))
          }
        })
        .catch(() => {})
    } catch {
      /* ignore bridge failures */
    }
  }, [sid])

  useEffect(() => {
    if (!sid) {
      setTasks([])
      return undefined
    }
    refresh()
    const api = typeof window !== 'undefined' ? window.api : undefined
    const unsub =
      typeof api?.onAgentLog === 'function'
        ? api.onAgentLog((payload: unknown) => {
            if (!isTodoEventForSession(payload, sid)) return
            const p = payload as Record<string, unknown>
            setTasks(normalizeTodoTasks(p.tasks))
          })
        : null
    return () => {
      if (typeof unsub === 'function') {
        try {
          unsub()
        } catch {
          /* ignore unsubscribe failures */
        }
      }
    }
  }, [sid, refresh])

  if (!sid) return null

  const visible = visibleTodoTasks(tasks)
  if (visible.length === 0) return null

  const { done, total } = todoProgress(visible)

  const toggle = (task: TodoTaskView): void => {
    const next = nextTodoStatus(task.status)
    setTasks((cur) => cur.map((x) => (x.id === task.id ? { ...x, status: next } : x)))
    const api = typeof window !== 'undefined' ? window.api : undefined
    if (typeof api?.todoUpdate !== 'function') return
    try {
      void Promise.resolve(api.todoUpdate({ sessionId: sid, id: task.id, status: next }))
        .then((res) => {
          if (!res || !res.ok) refresh()
        })
        .catch(() => refresh())
    } catch {
      refresh()
    }
  }

  const remove = (task: TodoTaskView, e?: React.MouseEvent): void => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
    setTasks((cur) => cur.filter((x) => x.id !== task.id))
    const api = typeof window !== 'undefined' ? window.api : undefined
    if (typeof api?.todoRemove !== 'function') return
    try {
      void Promise.resolve(api.todoRemove({ sessionId: sid, id: task.id }))
        .then((res) => {
          if (!res || !res.ok) refresh()
        })
        .catch(() => refresh())
    } catch {
      refresh()
    }
  }

  return (
    <div className="ft-todo-dock">
      <div
        className="ft-todo-dock-header"
        role="button"
        tabIndex={0}
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((c) => !c)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setCollapsed((c) => !c)
          }
        }}
      >
        <span className="ft-todo-dock-title">{t(locale, 'todo.title' as MessageKey)}</span>
        <span className="ft-todo-dock-count">{`(${done}/${total})`}</span>
        <span className="ft-todo-dock-chevron">{collapsed ? '▸' : '▾'}</span>
      </div>
      {!collapsed && (
        <div className="ft-todo-dock-list">
          {visible.map((task) => {
            const blocked =
              Array.isArray(task.blockedBy) && task.blockedBy.length > 0
                ? t(locale, 'todo.blockedBy' as MessageKey, {
                    ids: task.blockedBy.map((id) => `#${id}`).join(', '),
                  })
                : ''
            return (
              <div
                key={task.id}
                className={`ft-todo-dock-row${task.status === 'completed' ? ' ft-todo-dock-row--done' : ''}`}
                onClick={() => toggle(task)}
                title={t(locale, 'todo.toggleHint' as MessageKey)}
              >
                <Checkbox
                  checked={task.status === 'completed'}
                  onClick={(e) => e.stopPropagation()}
                  onChange={() => toggle(task)}
                />
                <Tag color={todoStatusColor(task.status)} className="ft-todo-dock-status">
                  {t(locale, todoStatusKey(task.status))}
                </Tag>
                <span className="ft-todo-dock-subject">
                  {task.subject || ''}
                  {task.status === 'in_progress' && task.activeForm && (
                    <span className="ft-todo-dock-active-form">{task.activeForm}</span>
                  )}
                </span>
                {blocked && <span className="ft-todo-dock-blocked">{blocked}</span>}
                <Button
                  type="text"
                  size="small"
                  className="ft-todo-dock-remove"
                  title={t(locale, 'todo.deleteHint' as MessageKey)}
                  aria-label={t(locale, 'todo.deleteHint' as MessageKey)}
                  onClick={(e) => remove(task, e)}
                >
                  ×
                </Button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
