// fatiao-todo UI occupant — replaces the host TodoPanel with a plugin dock
// occupant at `conversation.input.dock`. Pure ES2020, no import/require/JSX/
// top-level-await. React + antd arrive as closure symbols (see
// fatiao-automation/ui/client.js). No host code changes.
return (ctx) => {
  const { slots, t } = ctx
  const api = (typeof window !== 'undefined' && window.api) || {}

  const STATUS_COLOR = {
    pending: 'default',
    in_progress: 'processing',
    completed: 'success',
    deleted: 'error',
  }
  const statusLabel = (s) =>
    s === 'in_progress'
      ? t('plugin.fatiao-todo.statusInProgress')
      : s === 'completed'
        ? t('plugin.fatiao-todo.statusCompleted')
        : s === 'deleted'
          ? t('plugin.fatiao-todo.statusDeleted')
          : t('plugin.fatiao-todo.statusPending')

  // dock occupant — one compact row, header + inner-scroll list.
  // `sessionId` arrives via occupant props (host passes owner.sessionId); strict
  // session semantics — no session means no list, no plugin calls, no subscribe.
  const TodoDock = (props) => {
    const sessionId = props && props.sessionId ? props.sessionId : null
    const [tasks, setTasks] = React.useState([])
    const [collapsed, setCollapsed] = React.useState(false)

    const refresh = React.useCallback(() => {
      if (!sessionId) return
      Promise.resolve(api.pluginTodoList({ sessionId }))
        .then((res) => {
          if (res && res.ok && res.value && Array.isArray(res.value.tasks)) {
            setTasks(res.value.tasks)
          }
        })
        .catch(() => {})
    }, [sessionId])

    // bootstrap + live refresh on every agent todo event; unsubscribe on dispose.
    React.useEffect(() => {
      if (!sessionId) return undefined
      refresh()
      const unsub =
        typeof api.onAgentLog === 'function'
          ? api.onAgentLog((payload) => {
              const ev = payload || {}
              if (
                ev.kind === 'todo' &&
                Array.isArray(ev.tasks) &&
                ev.sessionId === sessionId
              ) {
                setTasks(ev.tasks)
              }
            })
          : null
      return () => {
        if (typeof unsub === 'function') unsub()
      }
    }, [refresh])

    if (!sessionId) return null

    if (!tasks || tasks.length === 0) return null

    const total = tasks.length
    const done = tasks.filter((x) => x.status === 'completed').length

    const cycle = (task) => {
      const next =
        task.status === 'pending'
          ? 'in_progress'
          : task.status === 'in_progress'
            ? 'completed'
            : 'pending'
      Promise.resolve(
        api.pluginTodoUpdate({ ...(sessionId ? { sessionId } : {}), id: task.id, status: next }),
      )
        .then(() => refresh())
        .catch(() => {})
    }
    const remove = (task, e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
      Promise.resolve(
        api.pluginTodoRemove({ ...(sessionId ? { sessionId } : {}), id: task.id }),
      )
        .then(() => refresh())
        .catch(() => {})
    }

    const rows = tasks.map((task) => {
      const blocked =
        Array.isArray(task.blockedBy) && task.blockedBy.length > 0
          ? React.createElement(
              'span',
              { style: { color: 'var(--ft-text-muted, #888)', fontSize: 12 } },
              ' ' + task.blockedBy.map((id) => '#' + id).join(','),
            )
          : null
      const active =
        task.status === 'in_progress' && task.activeForm
          ? React.createElement(
              'span',
              { style: { color: 'var(--ft-text-muted, #888)', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 } },
              React.createElement(antd.Spin, { size: 'small' }),
              ' ' + task.activeForm,
            )
          : null
      return React.createElement(
        'div',
        {
          key: task.id,
          className: 'ft-todo-dock-row',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '2px 0',
            color: 'var(--ft-text-primary, inherit)',
            opacity: task.status === 'completed' ? 0.55 : 1,
          },
        },
        React.createElement(
          antd.Tag,
          { color: STATUS_COLOR[task.status] || 'default', size: 'small', style: { marginRight: 0 } },
          statusLabel(task.status),
        ),
        React.createElement(
          'span',
          {
            className: 'ft-todo-dock-subject',
            onClick: () => cycle(task),
            title: t('plugin.fatiao-todo.cycleHint'),
            style: {
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              cursor: 'pointer',
              color: 'var(--ft-text)',
            },
          },
          task.subject || '',
          active,
          blocked,
        ),
        React.createElement(
          'span',
          {
            onClick: (e) => remove(task, e),
            title: t('plugin.fatiao-todo.deleteHint'),
            style: {
              cursor: 'pointer',
              color: 'var(--ft-text-muted)',
              fontWeight: 700,
              lineHeight: 1,
              padding: '0 4px',
            },
          },
          '×',
        ),
      )
    })

    return React.createElement(
      'div',
      {
        className: 'ft-todo-dock',
        style: {
          background: 'var(--ft-bg-elevated, rgba(128,128,128,0.06))',
          border: '1px solid var(--ft-border-color, rgba(128,128,128,0.25))',
          borderRadius: 8,
          padding: '8px 10px',
          fontSize: 12,
          marginTop: 4,
        },
      },
      React.createElement(
        'div',
        {
          className: 'ft-todo-dock-header',
          onClick: () => setCollapsed((c) => !c),
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            color: 'var(--ft-text-muted, #888)',
            fontSize: 12,
            fontWeight: 600,
            marginBottom: 2,
            cursor: 'pointer',
            userSelect: 'none',
          },
        },
        React.createElement('span', { style: { fontWeight: 600 } }, t('plugin.fatiao-todo.title')),
        React.createElement('span', null, '(' + done + '/' + total + ')'),
        React.createElement('span', null, collapsed ? ' ▸' : ' ▾'),
      ),
      collapsed
        ? null
        : React.createElement(
            'div',
            {
              className: 'ft-todo-dock-list',
              style: { maxHeight: 168, overflowY: 'auto' },
            },
            rows,
          ),
    )
  }

  const disposer = slots.register(
    {
      name: 'conversation.input.dock',
      id: 'fatiao-todo',
      order: 10,
      registrant: 'fatiao-todo',
      priority: 50,
    },
    TodoDock,
  )

  return () => {
    if (typeof disposer === 'function') disposer()
  }
}
