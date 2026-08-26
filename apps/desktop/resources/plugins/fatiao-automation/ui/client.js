// Seed disk pack for the fatiao-automation capability (schedule). This slice is
// the SKELETON only: manifest + locales + this client half with seat occupants
// and a ConfigPage STUB. Full config-page CRUD UI (job read/update/delete over
// the capabilities.schedule IPC) is the NEXT slice (S6) — S6 replaces only the
// ConfigPage stub body below.
//
// No import/require — runs as a dynamic client half. React + antd arrive as
// closure symbols; everything else comes through ctx. antd icons are NOT
// exported into this injected closure, so we hand-roll inline SVG.
return (ctx) => {
  const { slots, t, chrome, assets } = ctx

  const chromeGate = (seat) =>
    chrome ? chrome.get('fatiao-automation', seat) : true

  // shell.nav.item occupant (owner props passed by LeftSidebar HostSlotOutlet).
  // Hand-rolled inline SVG clock icon — antd icons are undefined in this scope.
  const AutomationNavItem = (props) => {
    const { mainView, onMainViewChange, collapsed, preventSidebarFocus } = props
    const fullLabel = t('plugin.fatiao-automation.nav.label') || 'Automation'
    const active = mainView === 'automation'
    const clockIcon = React.createElement(
      'svg',
      { viewBox: '0 0 1024 1024', width: 16, height: 16, fill: 'currentColor' },
      React.createElement('path', {
        d: 'M512 64C264.6 64 64 264.6 64 512s200.6 448 448 448 448-200.6 448-448S759.4 64 512 64zm0 820c-205.4 0-372-166.6-372-372S306.6 140 512 140s372 166.6 372 372-166.6 372-372 372z',
      }),
      React.createElement('path', {
        d: 'M686.7 638.6L544 504.8V288c0-4.4-3.6-8-8-8H488c-4.4 0-8 3.6-8 8v248.3c0 2.8 1.5 5.4 3.9 6.8l149.4 96.4c3.1 2 7.2 1.3 9.4-1.7l28.6-42.4c2.2-3.3 1.4-7.7-1.6-9.8z',
      }),
    )

    if (collapsed) {
      return React.createElement(
        'div',
        { style: { marginTop: 4 } },
        React.createElement(
          antd.Button,
          {
            type: 'text',
            icon: clockIcon,
            onMouseDown: preventSidebarFocus,
            onClick: () => onMainViewChange('automation'),
            style: active ? { color: 'var(--ft-accent)' } : undefined,
            title: fullLabel,
            'aria-label': fullLabel,
          },
        ),
      )
    }

    return React.createElement(
      'div',
      {
        className: 'ft-nav-item' + (active ? ' active' : ''),
        onMouseDown: preventSidebarFocus,
        onClick: () => onMainViewChange('automation'),
      },
      React.createElement(
        'span',
        { className: 'ft-nav-icon', style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
        clockIcon,
        React.createElement('span', null, fullLabel),
      ),
    )
  }

  // plugin.config occupant (config-page seat). UNGATED — always available while
  // the plugin is enabled, regardless of chrome pin state (mirrors fatiao-
  // knowledge). id MUST equal the slug so the PluginConfigPage filters it.
  // ConfigPage is the S6 stub: S6 fleshes out the CRUD body.
  const api = (typeof window !== 'undefined' && window.api) || {}
  const cache = assets || { readCache: () => Promise.resolve({ ok: false }), writeCache: () => Promise.resolve({ ok: false }) }
  const message = antd.message
  const utf8enc = (s) => new TextEncoder().encode(s)
  const utf8dec = (b) => (b ? new TextDecoder('utf-8').decode(b) : '')

  const fmtDateTime = (iso) => {
    if (!iso) return ''
    const d = new Date(iso)
    if (isNaN(d.getTime())) return String(iso)
    return d.toLocaleString()
  }
  const toLocalInput = (iso) => {
    if (!iso) return ''
    const d = new Date(iso)
    if (isNaN(d.getTime())) return ''
    const p = (n) => String(n).padStart(2, '0')
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes())
  }
  const fromLocalInput = (s) => {
    if (!s) return new Date().toISOString()
    const d = new Date(s)
    return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString()
  }
  const parseSkills = (res) => {
    const arr = Array.isArray(res) ? res : (res && Array.isArray(res.value) ? res.value : null)
    return Array.isArray(arr) ? arr : []
  }
  const skillOptions = (skills) => skills.map((s) => ({ value: s.slug, label: (s.name || s.slug) + ' (' + s.slug + ')' }))
  const schedSummary = (s) => {
    if (!s || !s.kind) return '—'
    if (s.kind === 'once') return t('plugin.fatiao-automation.row.scheduleOnce') + (s.at ? ' ' + fmtDateTime(s.at) : '')
    if (s.kind === 'interval') return t('plugin.fatiao-automation.row.scheduleInterval') + ' ' + Math.max(1, Math.round((s.intervalMs || 60000) / 60000)) + 'm'
    if (s.kind === 'daily') return t('plugin.fatiao-automation.row.scheduleDaily') + ' ' + (s.dailyAt || '')
    if (s.kind === 'weekly') return t('plugin.fatiao-automation.row.scheduleWeekly') + ' ' + (s.days || []).join(',') + ' ' + (s.at || '')
    return s.kind
  }

  const WeekdayOptions = [
    { value: 0, label: 'Sun' }, { value: 1, label: 'Mon' }, { value: 2, label: 'Tue' },
    { value: 3, label: 'Wed' }, { value: 4, label: 'Thu' }, { value: 5, label: 'Fri' }, { value: 6, label: 'Sat' },
  ]

  // Job create/edit modal. Plain antd Form (no JSX). Conditional schedule
  // fields render only for the active scheduleType; unmounted fields drop
  // their validators, so validateFields() validates just the active branch.
  const ModalForm = ({ open, initial, skills, onCancel, onSaved }) => {
    const [form] = antd.Form.useForm()
    const schedType = antd.Form.useWatch('scheduleType', form)
    const [saving, setSaving] = React.useState(false)

    React.useEffect(() => {
      if (!open) return
      const s = initial && initial.schedule ? initial.schedule : { kind: 'interval', intervalMs: 60 * 60000 }
      form.setFieldsValue({
        name: initial && initial.name ? initial.name : '',
        goal: initial && initial.goal ? initial.goal : '',
        scheduleType: s.kind,
        schedOnceAt: s.kind === 'once' ? toLocalInput(s.at) : '',
        schedIntervalMin: s.kind === 'interval' ? Math.max(1, Math.round((s.intervalMs || 60000) / 60000)) : 1,
        schedDailyAt: s.kind === 'daily' ? (s.dailyAt || '09:00') : '09:00',
        schedWeeklyDays: s.kind === 'weekly' ? (s.days || []) : [],
        schedWeeklyAt: s.kind === 'weekly' ? (s.at || '09:00') : '09:00',
        enabled: initial ? initial.enabled !== false : true,
      })
    }, [open, initial, form])

    const handleOk = () => {
      form.validateFields().then((vals) => {
        let schedule
        if (vals.scheduleType === 'once') schedule = { kind: 'once', at: fromLocalInput(vals.schedOnceAt) }
        else if (vals.scheduleType === 'interval') schedule = { kind: 'interval', intervalMs: Math.max(1, Number(vals.schedIntervalMin) || 1) * 60000 }
        else if (vals.scheduleType === 'daily') schedule = { kind: 'daily', dailyAt: vals.schedDailyAt || '09:00' }
        else schedule = { kind: 'weekly', days: Array.isArray(vals.schedWeeklyDays) ? vals.schedWeeklyDays : [], at: vals.schedWeeklyAt || '09:00' }
        const payload = {
          kind: 'agent',
          id: initial ? initial.id : undefined,
          name: vals.name ? vals.name.trim() : undefined,
          goal: vals.goal.trim(),
          schedule,
          enabled: vals.enabled !== false,
        }
        setSaving(true)
        Promise.resolve(api.pluginsJobUpsert({ pluginSlug: 'fatiao-automation', ...payload }))
          .then((res) => {
            setSaving(false)
            if (!res || !res.ok) {
              if (res && res.fatiaoCode === 'E_SCHEDULE_DENIED') message.error(t('plugin.fatiao-automation.errors.denied'))
              else message.error(t('plugin.fatiao-automation.errors.save'))
              return
            }
            onSaved()
          })
          .catch(() => { setSaving(false); message.error(t('plugin.fatiao-automation.errors.save')) })
      }).catch(() => {})
    }

    const item = (props, child) => React.createElement(antd.Form.Item, props, child)
    const schedFields = []
    if (schedType === 'once') {
      schedFields.push(item({ name: 'schedOnceAt', label: t('plugin.fatiao-automation.row.scheduleOnce'), rules: [{ required: true, message: t('plugin.fatiao-automation.row.scheduleOnce') }] },
        React.createElement(antd.Input, { type: 'datetime-local' })))
    } else if (schedType === 'interval') {
      schedFields.push(item({ name: 'schedIntervalMin', label: t('plugin.fatiao-automation.row.scheduleInterval'), rules: [{ required: true }], extra: t('plugin.fatiao-automation.hint.intervalFloor') },
        React.createElement(antd.InputNumber, { min: 1, style: { width: '100%' } })))
    } else if (schedType === 'daily') {
      schedFields.push(item({ name: 'schedDailyAt', label: t('plugin.fatiao-automation.row.scheduleDaily'), rules: [{ required: true }] },
        React.createElement(antd.Input, { type: 'time' })))
    } else if (schedType === 'weekly') {
      schedFields.push(item({ name: 'schedWeeklyDays', label: t('plugin.fatiao-automation.row.scheduleWeekly'), rules: [{ required: true, type: 'array', min: 1, message: t('plugin.fatiao-automation.row.scheduleWeekly') }] },
        React.createElement(antd.Checkbox.Group, { options: WeekdayOptions })))
      schedFields.push(item({ name: 'schedWeeklyAt', label: 'HH:MM', rules: [{ required: true }] },
        React.createElement(antd.Input, { type: 'time' })))
    }

    return React.createElement(antd.Modal, {
      open,
      title: t('plugin.fatiao-automation.config.title'),
      onOk: handleOk,
      onCancel,
      confirmLoading: saving,
      okText: t('plugin.fatiao-automation.btn.save'),
      cancelText: t('plugin.fatiao-automation.btn.cancel'),
      destroyOnClose: true,
      maskClosable: false,
    },
      React.createElement(antd.Form, { form, layout: 'vertical' },
        item({ name: 'name', label: t('plugin.fatiao-automation.row.name') },
          React.createElement(antd.Input, { placeholder: t('plugin.fatiao-automation.row.name'), maxLength: 200 })),
        item({ name: 'goal', label: t('plugin.fatiao-automation.row.goal'), rules: [{ required: true, message: t('plugin.fatiao-automation.row.goal') }, { max: 8000, message: '≤8000' }] },
          React.createElement(antd.Input.TextArea, { rows: 3, maxLength: 8000, showCount: true })),
        item({ name: 'scheduleType', label: t('plugin.fatiao-automation.row.schedule'), rules: [{ required: true }] },
          React.createElement(antd.Select, { options: [
            { value: 'once', label: t('plugin.fatiao-automation.row.scheduleOnce') },
            { value: 'interval', label: t('plugin.fatiao-automation.row.scheduleInterval') },
            { value: 'daily', label: t('plugin.fatiao-automation.row.scheduleDaily') },
            { value: 'weekly', label: t('plugin.fatiao-automation.row.scheduleWeekly') },
          ] })),
        ...schedFields,
        item({ name: 'enabled', label: t('plugin.fatiao-automation.row.enabled'), valuePropName: 'checked' },
          React.createElement(antd.Switch, {})),
      ),
    )
  }

  // plugin.config seat body — full CRUD over the capabilities.schedule IPC.
  // Host is the SoR; rows.json cache mirrors display order only.
  const ConfigPage = () => {
    const [jobs, setJobs] = React.useState([])
    const [loading, setLoading] = React.useState(true)
    const [error, setError] = React.useState(null)
    const [skills, setSkills] = React.useState([])
    const [modalOpen, setModalOpen] = React.useState(false)
    const [editing, setEditing] = React.useState(null)

    const persistOrder = React.useCallback((list) => {
      try {
        const bytes = utf8enc(JSON.stringify(list.map((j) => j.id)))
        Promise.resolve(cache.writeCache('rows.json', bytes)).catch(() => {})
      } catch (e) { /* best-effort */ }
    }, [])

    const load = React.useCallback(() => {
      setLoading(true)
      setError(null)
      Promise.resolve(api.pluginsJobList({ pluginSlug: 'fatiao-automation' }))
        .then((res) => {
          if (!res || !res.ok) {
            setError((res && res.message) || t('plugin.fatiao-automation.errors.load'))
            setJobs([])
            return
          }
          const list = Array.isArray(res.value) ? res.value : []
          Promise.resolve(cache.readCache('rows.json'))
            .then((cres) => {
              let order = []
              try { if (cres && cres.ok && cres.value) order = JSON.parse(utf8dec(cres.value)) } catch (e) {}
              let sorted = list
              if (Array.isArray(order) && order.length) {
                sorted = list.slice().sort((a, b) => {
                  const ia = order.indexOf(a.id); const ib = order.indexOf(b.id)
                  return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib)
                })
              }
              setJobs(sorted)
            })
            .catch(() => setJobs(list))
        })
        .catch(() => setError(t('plugin.fatiao-automation.errors.load')))
        .finally(() => setLoading(false))
    }, [])

    React.useEffect(() => {
      load()
      Promise.resolve(typeof api.skillsList === 'function' ? api.skillsList() : Promise.resolve([]))
        .then((r) => setSkills(parseSkills(r)))
        .catch(() => setSkills([]))
    }, [load])

    const openAdd = () => { setEditing(null); setModalOpen(true) }
    const openEdit = (job) => { setEditing(job); setModalOpen(true) }
    const onSaved = () => { setModalOpen(false); setEditing(null); load() }

    const handleEnabled = (job, checked) => {
      Promise.resolve(api.pluginsJobSetEnabled({ id: job.id, pluginSlug: 'fatiao-automation', enabled: checked }))
        .then((res) => {
          if (!res || !res.ok) { message.error(t('plugin.fatiao-automation.errors.save')); return }
          const next = jobs.map((j) => (j.id === job.id ? Object.assign({}, j, { enabled: checked }) : j))
          setJobs(next); persistOrder(next)
        })
        .catch(() => message.error(t('plugin.fatiao-automation.errors.save')))
    }
    const handleDelete = (job) => {
      Promise.resolve(api.pluginsJobRemove({ id: job.id, pluginSlug: 'fatiao-automation' }))
        .then((res) => {
          if (!res || !res.ok) { message.error(t('plugin.fatiao-automation.errors.save')); return }
          const next = jobs.filter((j) => j.id !== job.id)
          setJobs(next); persistOrder(next)
        })
        .catch(() => message.error(t('plugin.fatiao-automation.errors.save')))
    }

    const statusTag = (status) => {
      if (status === 'ok') return React.createElement(antd.Tag, { color: 'success' }, t('plugin.fatiao-automation.row.statusOk'))
      if (status === 'fail') return React.createElement(antd.Tag, { color: 'error' }, t('plugin.fatiao-automation.row.statusFail'))
      if (status === 'running') return React.createElement(antd.Tag, { color: 'processing' }, t('plugin.fatiao-automation.row.statusRunning'))
      if (status === 'skipped') return React.createElement(antd.Tag, null, t('plugin.fatiao-automation.row.statusSkipped'))
      return null
    }
    const lastRunRender = (job) => {
      const full = job.lastRunAt ? fmtDateTime(job.lastRunAt) : t('plugin.fatiao-automation.row.never')
      return React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
        statusTag(job.lastStatus),
        React.createElement(antd.Typography.Text, { ellipsis: { tooltip: full }, style: { maxWidth: '100%' } }, full),
      )
    }
    const columns = [
      { title: t('plugin.fatiao-automation.row.name'), dataIndex: 'name', key: 'name', render: (v, job) => React.createElement(antd.Button, { type: 'link', style: { padding: 0 }, onClick: () => openEdit(job) }, v || '—') },
      { title: t('plugin.fatiao-automation.row.goal'), dataIndex: 'goal', key: 'goal', ellipsis: true, render: (v) => React.createElement('span', { title: v }, v || '—') },
      { title: t('plugin.fatiao-automation.row.schedule'), key: 'schedule', render: (_, job) => schedSummary(job.schedule) },
      { title: t('plugin.fatiao-automation.row.lastRun'), key: 'lastRun', render: (_, job) => lastRunRender(job) },
      { title: t('plugin.fatiao-automation.row.enabled'), key: 'enabled', width: 80, render: (_, job) => React.createElement(antd.Switch, { checked: job.enabled !== false, onChange: (c) => handleEnabled(job, c) }) },
      { title: '', key: 'actions', width: 80, render: (_, job) => React.createElement(antd.Popconfirm, { title: t('plugin.fatiao-automation.btn.delete'), okText: t('plugin.fatiao-automation.btn.delete'), okButtonProps: { danger: true }, onConfirm: () => handleDelete(job) },
        React.createElement(antd.Button, { type: 'text', danger: true }, t('plugin.fatiao-automation.btn.delete'))) },
    ]

    const children = []
    children.push(React.createElement('div', { key: 'toolbar', style: { display: 'flex', justifyContent: 'flex-end', marginBottom: 8 } },
      React.createElement(antd.Button, { type: 'primary', onClick: openAdd }, t('plugin.fatiao-automation.btn.add'))))
    if (loading) {
      children.push(React.createElement(antd.Spin, { key: 'spin' }))
    } else if (error) {
      children.push(React.createElement(antd.Alert, { key: 'err', type: 'error', showIcon: true, message: error }))
    } else if (jobs.length === 0) {
      children.push(React.createElement('div', { key: 'empty', style: { textAlign: 'center', padding: '24px 0' } },
        React.createElement(antd.Empty, { description: t('plugin.fatiao-automation.empty') }),
        React.createElement(antd.Button, { type: 'primary', onClick: openAdd, style: { marginTop: 12 } }, t('plugin.fatiao-automation.btn.add'))))
    } else {
      children.push(React.createElement(antd.Table, { key: 'table', rowKey: 'id', dataSource: jobs, columns, pagination: false, style: { marginTop: 4 } }))
    }
    children.push(React.createElement(ModalForm, { key: 'modal', open: modalOpen, initial: editing, skills, onCancel: () => setModalOpen(false), onSaved }))
    return React.createElement(React.Fragment, null, children)
  }

  // plugin.config occupant (config-page seat). UNGATED — always available while
  // the plugin is enabled, regardless of chrome pin state (mirrors fatiao-
  // knowledge). id MUST equal the slug so the PluginConfigPage filters it.
  const AutomationConfig = () => {
    return React.createElement(
      'div',
      { className: 'ft-automation-config', style: { padding: 24 } },
      React.createElement(antd.Typography.Title, { level: 5, key: 'title' },
        t('plugin.fatiao-automation.config.title') || 'Automation tasks'),
      React.createElement(ConfigPage, { key: 'page' }),
    )
  }

  const disposers = []
  // UNGATED config-page seat — id === slug selects it on the PluginConfigPage.
  disposers.push(
    slots.register(
      {
        name: 'plugin.config',
        id: 'fatiao-automation',
        order: 10,
        registrant: 'fatiao-automation',
        priority: 50,
      },
      AutomationConfig,
    ),
  )
  // UNGATED main-area seat — id === slug selects it for shell.main.automation.
  disposers.push(
    slots.register(
      {
        name: 'shell.main.automation',
        id: 'fatiao-automation',
        order: 10,
        registrant: 'fatiao-automation',
        priority: 50,
      },
      AutomationConfig,
    ),
  )
  // GATED nav occupant — only renders when the chrome pin is enabled
  // (pin default false in plugin.json; user toggles it on).
  if (chromeGate('shell.nav.item')) {
    disposers.push(
      slots.register(
        {
          name: 'shell.nav.item',
          id: 'fatiao-automation',
          order: 10,
          registrant: 'fatiao-automation',
          priority: 50,
        },
        AutomationNavItem,
      ),
    )
  }

  return () => {
    for (const d of disposers) d()
  }
}
