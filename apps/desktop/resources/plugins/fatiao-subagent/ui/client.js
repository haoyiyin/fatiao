// fatiao-subagent client half. Pure ES2020 — no import/require/JSX/
// top-level-await. React + antd arrive as closure symbols; everything else via
// ctx. Two occupants:
//   1. conversation.input.dock — SubagentDockRow (status-only mirror of the host
//      SubagentPanel; KEEP WORKING, do not regress).
//   2. plugin.config — ConfigPage: create/edit/delete custom subagent presets.
return (ctx) => {
  const { slots, t } = ctx
  const api = (typeof window !== 'undefined' && window.api) || {}
  const message = (typeof antd !== 'undefined' && antd.message) || null

  // ---- occupant 1: conversation.input.dock -------------------------------
  const statusColor = (status) => {
    if (status === 'running' || status === 'queued') return 'processing'
    if (status === 'completed') return 'success'
    if (status === 'failed') return 'error'
    return 'default'
  }
  const statusText = (status) => {
    if (status === 'running') return t('plugin.fatiao-subagent.status.running') || 'Running'
    if (status === 'queued') return t('plugin.fatiao-subagent.status.queued') || 'Queued'
    if (status === 'completed') return t('plugin.fatiao-subagent.status.completed') || 'Done'
    if (status === 'failed') return t('plugin.fatiao-subagent.status.failed') || 'Failed'
    if (status === 'cancelled') return t('plugin.fatiao-subagent.status.cancelled') || 'Cancelled'
    return String(status || '')
  }

  // module-level store of agents per session (keyed by ev.sessionId)
  const agentsBySession = new Map()
  let lastAgents = []

  const activityText = (a) => {
    if (a && a.activity) return a.activity
    if (a && a.activeTool) return '⏳ ' + a.activeTool
    if (a && a.text) return a.text.slice(-80)
    return ''
  }

  // single-line activity, in-place text swap (no animation — felt janky).
  const ActivityLine = ({ text }) => {
    return React.createElement(
      'div',
      {
        style: {
          height: 16,
          flex: 1,
          minWidth: 0,
          overflow: 'hidden',
          whiteSpace: 'nowrap',
          textOverflow: 'ellipsis',
        },
      },
      text || '',
    )
  }

  const SubagentDockRow = (props) => {
    const sessionId = props && props.sessionId ? props.sessionId : null
    const [tick, setTick] = React.useState(0)
    const [collapsed, setCollapsed] = React.useState(false)

    React.useEffect(() => {
      if (!sessionId) return undefined
      if (typeof api.onAgentLog !== 'function') return undefined
      const unsub = api.onAgentLog((payload) => {
        if (!payload || payload.kind !== 'subagent') return
        if (!Array.isArray(payload.agents)) return
        const sid = payload.sessionId || null
        agentsBySession.set(sid, payload.agents)
        lastAgents = payload.agents
        setTick((n) => n + 1)
      })
      return () => {
        if (typeof unsub === 'function') unsub()
      }
    }, [sessionId])

    const view = sessionId ? (agentsBySession.get(sessionId) || []) : []

    if (!view || view.length === 0) return null

    const running = view.filter(
      (a) => a.status === 'running' || a.status === 'queued',
    ).length
    const total = view.length

    const chevron = collapsed ? '▸' : '▾'
    const header = React.createElement(
      'div',
      {
        key: 'header',
        onClick: () => setCollapsed((c) => !c),
        title: t('plugin.fatiao-subagent.title') || 'Subagents',
        style: {
          color: 'var(--ft-text-muted, #888)',
          fontSize: 12,
          fontWeight: 600,
          cursor: 'pointer',
          userSelect: 'none',
        },
      },
      React.createElement('span', { style: { display: 'inline-block', width: 12, textAlign: 'center', marginRight: 4 } }, chevron),
      (t('plugin.fatiao-subagent.title') || 'Subagents') + ' ' + running + '/' + total,
    )

    const children = [header]
    if (!collapsed) {
      children.push(
        React.createElement(
          'div',
          {
            key: 'agents',
            className: 'ft-subagent-dock-agents',
            style: { maxHeight: 160, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4, color: 'var(--ft-text-primary, inherit)' },
          },
          view.map((a) =>
            React.createElement(
              'div',
              {
                key: 'a-' + (a.id || a.name),
                style: { display: 'flex', alignItems: 'center', gap: 4 },
              },
              React.createElement('span', { style: { flex: '0 0 120px', width: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 } }, a.name || ''),
              React.createElement(
                antd.Tag,
                { color: statusColor(a.status), style: { marginRight: 0 } },
                statusText(a.status),
              ),
              React.createElement(ActivityLine, { key: 'act', text: activityText(a) }),
            ),
          ),
        ),
      )
    }
    return React.createElement(
      'div',
      {
        className: 'ft-subagent-dock',
        style: {
          background: 'var(--ft-bg-elevated, rgba(128,128,128,0.06))',
          border: '1px solid var(--ft-border-color, rgba(128,128,128,0.25))',
          borderRadius: 8,
          padding: '8px 10px',
          fontSize: 12,
          marginTop: 4,
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
        },
      },
      children,
    )
  }

  // ---- occupant 2: plugin.config (preset CRUD) ---------------------------
  // config.presets is a JSON STRING option like
  // '[{"name":"reviewer","prompt":"...","maxTurns":8,"timeoutMs":60000}]'.
  // timeoutMs is stored in ms; the form/table speak seconds.
  const loadPresets = (res) => {
    const d = res && res.ok && res.value ? res.value : null
    let arr = []
    if (d && d.config && typeof d.config.presets === 'string') {
      try {
        arr = JSON.parse(d.config.presets)
      } catch (e) {
        arr = []
      }
    }
    return Array.isArray(arr) ? arr : []
  }

  const SubagentModal = ({ open, editing, onCancel, onOk }) => {
    const [form] = antd.Form.useForm()
    const [confirming, setConfirming] = React.useState(false)

    React.useEffect(() => {
      if (!open) return
      if (!editing) {
        form.setFieldsValue({ name: '', prompt: '', description: '', maxTurns: 15, timeoutMs: 300 })
      } else {
        form.setFieldsValue({
          name: editing.name || '',
          prompt: editing.prompt || '',
          description: editing.description || '',
          maxTurns: editing.maxTurns || 15,
          timeoutMs: Math.max(1, Math.round((editing.timeoutMs || 300000) / 1000)),
        })
      }
    }, [open, editing, form])

    const handleOk = () => {
      form.validateFields().then((vals) => {
        setConfirming(true)
        const payload = {
          name: (vals.name || '').trim(),
          prompt: (vals.prompt || '').trim(),
          description: (vals.description || '').trim(),
          maxTurns: Number(vals.maxTurns) || 15,
          timeoutMs: Math.max(1, Number(vals.timeoutMs) || 300) * 1000,
        }
        Promise.resolve(onOk(payload)).then((ok) => {
          setConfirming(false)
          if (ok) onCancel()
        })
      }).catch(() => {})
    }

    const item = (props, child) => React.createElement(antd.Form.Item, props, child)
    return React.createElement(
      antd.Modal,
      {
        open,
        title: editing
          ? (t('plugin.fatiao-subagent.modalEdit') || 'Edit preset')
          : (t('plugin.fatiao-subagent.modalCreate') || 'New preset'),
        onOk: handleOk,
        onCancel,
        confirmLoading: confirming,
        okText: t('plugin.fatiao-subagent.btnSave') || 'Save',
        cancelText: t('plugin.fatiao-subagent.btnCancel') || 'Cancel',
        destroyOnClose: true,
        maskClosable: false,
      },
      React.createElement(
        antd.Form,
        { form, layout: 'vertical' },
        item(
          { name: 'name', label: t('plugin.fatiao-subagent.colName'), rules: [{ required: true, message: t('plugin.fatiao-subagent.reqName') || 'Required' }, { max: 80, message: '≤80' }] },
          React.createElement(antd.Input, { maxLength: 80, placeholder: t('plugin.fatiao-subagent.colName') }),
        ),
        item(
          { name: 'prompt', label: t('plugin.fatiao-subagent.colPrompt'), rules: [{ required: true, message: t('plugin.fatiao-subagent.reqPrompt') || 'Required' }, { max: 4000, message: '≤4000' }] },
          React.createElement(antd.Input.TextArea, { rows: 6, maxLength: 4000, showCount: true }),
        ),
        item(
          { name: 'description', label: t('plugin.fatiao-subagent.lblDescription'), rules: [{ max: 2000, message: '≤2000' }] },
          React.createElement(antd.Input.TextArea, { rows: 2, maxLength: 2000, placeholder: t('plugin.fatiao-subagent.phDescription') || '' }),
        ),
        item(
          { name: 'maxTurns', label: t('plugin.fatiao-subagent.colMaxTurns'), rules: [{ required: true }] },
          React.createElement(antd.InputNumber, { min: 1, max: 100, style: { width: '100%' } }),
        ),
        item(
          { name: 'timeoutMs', label: t('plugin.fatiao-subagent.colTimeout'), rules: [{ required: true }], extra: t('plugin.fatiao-subagent.unitSeconds') || 'seconds' },
          React.createElement(antd.InputNumber, { min: 1, max: 3600, style: { width: '100%' } }),
        ),
      ),
    )
  }

  const ConfigPage = () => {
    const [list, setList] = React.useState([])
    const [maxConcurrent, setMaxConcurrent] = React.useState(10)
    const [loading, setLoading] = React.useState(true)
    const [modalOpen, setModalOpen] = React.useState(false)
    const [editingIndex, setEditingIndex] = React.useState(null)

    const persist = React.useCallback((next, mc) => {
      const v = (typeof mc === 'number' && !Number.isNaN(mc)) ? mc : 10
      return Promise.resolve(
        api.pluginsSetConfig({
          pluginId: 'fatiao-subagent',
          config: { 'max-concurrent': v, presets: JSON.stringify(next) },
        }),
      )
        .then((res) => {
          if (res && res.ok) {
            setList(next)
            setMaxConcurrent(v)
            if (message) message.success(t('plugin.fatiao-subagent.msgSaved') || 'Saved')
            return true
          }
          if (message) message.error((res && res.message) || (t('plugin.fatiao-subagent.msgFailed') || 'Save failed'))
          return false
        })
        .catch(() => {
          if (message) message.error(t('plugin.fatiao-subagent.msgFailed') || 'Save failed')
          return false
        })
    }, [])

    const load = React.useCallback(() => {
      setLoading(true)
      Promise.resolve(api.pluginsGet({ pluginId: 'fatiao-subagent' }))
        .then((res) => {
          setList(loadPresets(res))
          const d = res && res.ok && res.value ? res.value : null
          let mc = 10
          if (d && d.config && typeof d.config['max-concurrent'] === 'number') {
            mc = Math.min(10, Math.max(1, d.config['max-concurrent']))
          } else if (d && d.config && typeof d.config['max-concurrent'] === 'string') {
            const n = Number(d.config['max-concurrent'])
            if (!Number.isNaN(n)) mc = Math.min(10, Math.max(1, n))
          }
          setMaxConcurrent(mc)
        })
        .catch(() => setList([]))
        .finally(() => setLoading(false))
    }, [])

    React.useEffect(() => { load() }, [load])

    const openAdd = () => { setEditingIndex(null); setModalOpen(true) }
    const openEdit = (idx) => { setEditingIndex(idx); setModalOpen(true) }
    const onOk = (payload) => {
      const next = list.slice()
      if (editingIndex == null) next.push(payload)
      else next[editingIndex] = payload
      return persist(next, maxConcurrent)
    }
    const onDelete = (idx) => {
      const next = list.slice()
      next.splice(idx, 1)
      persist(next, maxConcurrent)
    }
    const onMaxConcurrent = (val) => {
      const v = (typeof val === 'number' && !Number.isNaN(val)) ? val : 10
      setMaxConcurrent(v)
      persist(list, v)
    }

    const columns = [
      {
        title: t('plugin.fatiao-subagent.colName'),
        dataIndex: 'name',
        key: 'name',
        render: (v, record) => React.createElement(
          'div',
          null,
          React.createElement('div', { style: { fontWeight: 500 } }, v || '—'),
          (record && record.description)
            ? React.createElement('div', { style: { fontSize: 12, color: 'rgba(0,0,0,0.45)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, record.description)
            : null,
        ),
      },
      {
        title: t('plugin.fatiao-subagent.colPrompt'),
        dataIndex: 'prompt',
        key: 'prompt',
        ellipsis: true,
        render: (v) => React.createElement('span', { title: v }, v || '—'),
      },
      { title: t('plugin.fatiao-subagent.colMaxTurns'), dataIndex: 'maxTurns', key: 'maxTurns', width: 90, render: (v) => v || 0 },
      {
        title: t('plugin.fatiao-subagent.colTimeout'),
        dataIndex: 'timeoutMs',
        key: 'timeoutMs',
        width: 110,
        render: (v) => Math.max(0, Math.round((Number(v) || 0) / 1000)) + 's',
      },
      {
        title: t('plugin.fatiao-subagent.colActions'),
        key: 'actions',
        width: 120,
        render: (_, record, idx) => React.createElement(
          'span',
          null,
          React.createElement(antd.Button, { type: 'link', style: { padding: 0 }, onClick: () => openEdit(idx) }, t('plugin.fatiao-subagent.actEdit') || 'Edit'),
          React.createElement(antd.Popconfirm, {
            title: t('plugin.fatiao-subagent.confirmDelete') || 'Delete this preset?',
            okText: t('plugin.fatiao-subagent.actDelete') || 'Delete',
            okButtonProps: { danger: true },
            onConfirm: () => onDelete(idx),
          }, React.createElement(antd.Button, { type: 'link', danger: true, style: { padding: 0, marginLeft: 8 } }, t('plugin.fatiao-subagent.actDelete') || 'Delete')),
        ),
      },
    ]

    const children = []
    children.push(
      React.createElement('div', { key: 'toolbar', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
        React.createElement(antd.Typography.Title, { level: 5, style: { margin: 0 } }, t('plugin.fatiao-subagent.title') || 'Subagents'),
        React.createElement(antd.Button, { type: 'primary', onClick: openAdd }, t('plugin.fatiao-subagent.btnCreate') || 'New preset'),
      ),
    )
    children.push(
      React.createElement('div', { key: 'maxc', style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' } },
        React.createElement(antd.Typography.Text, { strong: true }, t('plugin.fatiao-subagent.maxcLabel') || '每次会话最大并发'),
        React.createElement(antd.InputNumber, {
          min: 1,
          max: 10,
          value: maxConcurrent,
          onChange: onMaxConcurrent,
          style: { width: 120 },
        }),
        React.createElement(antd.Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.fatiao-subagent.maxcHint') || '1-10，宿主取声明者最小值'),
      ),
    )
    if (loading) {
      children.push(React.createElement(antd.Spin, { key: 'spin' }))
    } else if (list.length === 0) {
      children.push(
        React.createElement('div', { key: 'empty', style: { textAlign: 'center', padding: '24px 0' } },
          React.createElement(antd.Empty, { description: t('plugin.fatiao-subagent.empty') || 'No presets yet' }),
          React.createElement(antd.Button, { type: 'primary', onClick: openAdd, style: { marginTop: 12 } }, t('plugin.fatiao-subagent.btnCreate') || 'New preset'),
        ),
      )
    } else {
      children.push(
        React.createElement(antd.Table, {
          key: 'table',
          rowKey: (_, i) => String(i),
          dataSource: list,
          columns,
          size: 'small',
          pagination: false,
          style: { marginTop: 4 },
        }),
      )
    }
    children.push(
      React.createElement(SubagentModal, {
        key: 'modal',
        open: modalOpen,
        editing: editingIndex == null ? null : list[editingIndex],
        onCancel: () => setModalOpen(false),
        onOk,
      }),
    )
    return React.createElement(React.Fragment, null, children)
  }

  const disposers = []
  // One occupant at the dock seat (one row). Status-only mirror of the host
  // SubagentPanel; the host panel exposed no per-agent cancel, so none here.
  disposers.push(
    slots.register(
      {
        name: 'conversation.input.dock',
        id: 'fatiao-subagent',
        order: 10,
        registrant: 'fatiao-subagent',
        priority: 50,
      },
      SubagentDockRow,
    ),
  )
  // plugin.config seat — id === slug selects it on the PluginConfigPage. Keeps
  // the generic options form (maxConcurrent, etc.) rendered by the host; this
  // occupant only owns the presets CRUD table + modal.
  disposers.push(
    slots.register(
      {
        name: 'plugin.config',
        id: 'fatiao-subagent',
        order: 10,
        registrant: 'fatiao-subagent',
        priority: 50,
      },
      ConfigPage,
    ),
  )

  return () => {
    for (const d of disposers) d()
  }
}
