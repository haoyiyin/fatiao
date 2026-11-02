// Seed disk pack for the automation capability (schedule). This slice is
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
    chrome ? chrome.get('automation', seat) : true

  // shell.nav.item occupant (owner props passed by LeftSidebar HostSlotOutlet).
  // Hand-rolled inline SVG clock icon — antd icons are undefined in this scope.
  const AutomationNavItem = (props) => {
    const { mainView, onMainViewChange, collapsed, preventSidebarFocus } = props
    const fullLabel = t('plugin.automation.nav.label') || 'Automation'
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
        { className: 'ft-nav-icon', style: { display: 'inline-flex', alignItems: 'center' } },
        clockIcon,
      ),
      // Label outside the icon span: .ft-nav-icon forces --ft-text-secondary,
      // so nesting the label there made it look faded (tavern parity).
      React.createElement('span', { className: 'ft-nav-label' }, fullLabel),
    )
  }

  // plugin.config occupant (config-page seat). UNGATED — always available while
  // the plugin is enabled, regardless of chrome pin state (mirrors the
  // knowledge pack). id MUST equal the slug so the PluginConfigPage filters it.
  // ConfigPage is the S6 stub: S6 fleshes out the CRUD body.
  const api = (typeof window !== 'undefined' && window.api) || {}
  const cache = assets || { readCache: () => Promise.resolve({ ok: false }), writeCache: () => Promise.resolve({ ok: false }) }
  const message = antd.message
  const utf8enc = (s) => new TextEncoder().encode(s)
  const utf8dec = (b) => (b ? new TextDecoder('utf-8').decode(b) : '')

  // #198: EVERY rejection the page shows shows ITS OWN reason. The pack backend
  // (backend.js upsertJobOp → upsertPluginJob → cronErrorText) throws the precise
  // bilingual cause — e.g. 「这个智能体的定时任务已达上限（20 个），先删除一个再新建。」 —
  // so re-translating it into the generic key here flattened a real, already
  // localized message into "Save failed". A rejection with no usable message
  // (null / {} / a non-string / '') still gets the localized generic key, so the
  // toast can never read blank. ONE shape for every call site below.
  const rejectionText = (e, fallbackKey) => {
    const raw = typeof e === 'string' ? e : e && typeof e.message === 'string' ? e.message : ''
    const reason = raw.trim()
    return reason || t(fallbackKey)
  }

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
    if (s.kind === 'once') return t('plugin.automation.row.scheduleOnce') + (s.at ? ' ' + fmtDateTime(s.at) : '')
    if (s.kind === 'interval') {
      const mins = Math.max(1, Math.round((s.intervalMs || 60000) / 60000))
      const tpl = t('plugin.automation.row.everyMinutes')
      return tpl && tpl !== 'plugin.automation.row.everyMinutes' ? tpl.replace('{n}', String(mins)) : 'every ' + mins + 'm'
    }
    if (s.kind === 'daily') return t('plugin.automation.row.scheduleDaily') + ' ' + (s.dailyAt || '')
    if (s.kind === 'weekly') return t('plugin.automation.row.scheduleWeekly') + ' ' + (s.days || []).join(',') + ' ' + (s.at || '')
    return s.kind
  }

  const WeekdayOptions = [
    { value: 0, label: 'Sun' }, { value: 1, label: 'Mon' }, { value: 2, label: 'Tue' },
    { value: 3, label: 'Wed' }, { value: 4, label: 'Thu' }, { value: 5, label: 'Fri' }, { value: 6, label: 'Sat' },
  ]

  // Job create/edit FORM PAGE. Deliberately NOT a dialog: the config used to
  // open in an antd Modal, and on Windows the whole app window visibly flashed
  // (repaint/refocus around the portal + mask) the moment it opened. It now
  // lives inline in the automation main area; Cancel/back and a successful
  // save both return to the task list.
  // Plain antd Form (no JSX). Conditional schedule fields render only for the
  // active scheduleType; unmounted fields drop their validators, so
  // validateFields() validates just the active branch.
  const JobForm = ({ initial, skills, onCancel, onSaved }) => {
    const [form] = antd.Form.useForm()
    const schedType = antd.Form.useWatch('scheduleType', form)
    const [saving, setSaving] = React.useState(false)

    React.useEffect(() => {
      // B4: the schedule IS what the job does, so its type must never be
      // pre-filled invisibly on a CREATE. A create opens with an EXPLICIT EMPTY
      // scheduleType and the field keeps its `required` rule, so Save on an
      // untouched schedule is blocked with an inline error on that field instead
      // of silently creating a job with a default the user never chose.
      // An EDIT seeds the type + sub-fields the job ALREADY has, so an untouched
      // edit validates (no false block) and re-saves the same schedule.
      const s = initial && initial.schedule ? initial.schedule : null
      form.setFieldsValue({
        name: initial && initial.name ? initial.name : '',
        goal: initial && initial.goal ? initial.goal : '',
        scheduleType: s ? s.kind : '',
        schedOnceAt: s && s.kind === 'once' ? toLocalInput(s.at) : '',
        schedIntervalMin: s && s.kind === 'interval' ? Math.max(1, Math.round((s.intervalMs || 60000) / 60000)) : 1,
        schedDailyAt: s && s.kind === 'daily' ? (s.dailyAt || '09:00') : '09:00',
        schedWeeklyDays: s && s.kind === 'weekly' ? (s.days || []) : [],
        schedWeeklyAt: s && s.kind === 'weekly' ? (s.at || '09:00') : '09:00',
        enabled: initial ? initial.enabled !== false : true,
        permissionMode: initial && initial.permissionMode ? initial.permissionMode.approvals : 'skip',
      })
    }, [initial, form])

    const handleOk = () => {
      form.validateFields().then((vals) => {
        // B4: `scheduleType` is required (see the Form.Item below), so an empty
        // value never reaches here. No catch-all `else`: an unknown type must
        // not fall through to "weekly" and invent a schedule.
        let schedule
        if (vals.scheduleType === 'once') schedule = { kind: 'once', at: fromLocalInput(vals.schedOnceAt) }
        else if (vals.scheduleType === 'interval') schedule = { kind: 'interval', intervalMs: Math.max(1, Number(vals.schedIntervalMin) || 1) * 60000 }
        else if (vals.scheduleType === 'daily') schedule = { kind: 'daily', dailyAt: vals.schedDailyAt || '09:00' }
        else if (vals.scheduleType === 'weekly') schedule = { kind: 'weekly', days: Array.isArray(vals.schedWeeklyDays) ? vals.schedWeeklyDays : [], at: vals.schedWeeklyAt || '09:00' }
        // Defensive: the required rule above makes this unreachable; if it ever
        // fires, the toast still speaks the page's language, not English.
        else throw new Error(t('plugin.automation.errors.save'))
        const payload = {
          kind: 'agent',
          id: initial ? initial.id : undefined,
          name: vals.name ? vals.name.trim() : undefined,
          // #186-2: keep the localized-label key across an edit, otherwise saving
          // the guide row would drop it and the row would fall back to English.
          nameKey: initial ? initial.nameKey : undefined,
          goal: vals.goal.trim(),
          schedule,
          enabled: vals.enabled !== false,
          permissionMode: { approvals: vals.permissionMode === 'auto' ? 'auto' : 'skip' },
        }
        setSaving(true)
        // Pack-owned service (the host IPC shell is gone): resolves the saved job
        // or throws — the old { ok, message } envelope no longer applies.
        // Promise-wrapped so even a SYNCHRONOUS throw (e.g. ctx.host missing on an
        // old host) lands in .catch and clears the saving flag instead of leaving
        // the button spinning forever.
        Promise.resolve()
          .then(() => ctx.host.call('upsertJob', payload))
          .then(() => { setSaving(false); onSaved() })
          .catch((e) => { setSaving(false); message.error(rejectionText(e, 'plugin.automation.errors.save')) })
      // The validator's own rejection: antd answers a FAILED FIELD with
      // `{ errorFields }`, and those render inline next to the field — a toast
      // would only repeat them. Anything else (a validator that throws, a broken
      // form instance) is a real failure with no inline home, so it takes the
      // same one shape as every other rejection instead of vanishing.
      }).catch((e) => {
        if (e && Array.isArray(e.errorFields)) return
        setSaving(false)
        message.error(rejectionText(e, 'plugin.automation.errors.save'))
      })
    }

    const item = (props, child) => React.createElement(antd.Form.Item, props, child)
    const schedFields = []
    if (schedType === 'once') {
      schedFields.push(item({ name: 'schedOnceAt', label: t('plugin.automation.row.scheduleOnce'), rules: [{ required: true, message: t('plugin.automation.row.scheduleOnce') }] },
        React.createElement(antd.Input, { type: 'datetime-local' })))
    } else if (schedType === 'interval') {
      schedFields.push(item({ name: 'schedIntervalMin', label: t('plugin.automation.row.scheduleInterval'), rules: [{ required: true }], extra: t('plugin.automation.hint.intervalFloor') },
        React.createElement(antd.InputNumber, { min: 1, style: { width: '100%' } })))
    } else if (schedType === 'daily') {
      schedFields.push(item({ name: 'schedDailyAt', label: t('plugin.automation.row.scheduleDaily'), rules: [{ required: true }] },
        React.createElement(antd.Input, { type: 'time' })))
    } else if (schedType === 'weekly') {
      schedFields.push(item({ name: 'schedWeeklyDays', label: t('plugin.automation.row.scheduleWeekly'), rules: [{ required: true, type: 'array', min: 1, message: t('plugin.automation.row.scheduleWeekly') }] },
        React.createElement(antd.Checkbox.Group, { options: WeekdayOptions })))
      schedFields.push(item({ name: 'schedWeeklyAt', label: 'HH:MM', rules: [{ required: true }] },
        React.createElement(antd.Input, { type: 'time' })))
    }

    const title =
      (initial ? t('plugin.automation.form.titleEdit') : t('plugin.automation.form.titleCreate')) ||
      t('plugin.automation.config.title')
    return React.createElement('div', { className: 'ft-automation-form', style: { maxWidth: 720 } },
      React.createElement(antd.Typography.Title, { level: 5, style: { marginTop: 0, marginBottom: 16 } }, title),
      React.createElement(antd.Form, { form, layout: 'vertical' },
        item({ name: 'name', label: t('plugin.automation.row.name') },
          React.createElement(antd.Input, { placeholder: t('plugin.automation.row.name'), maxLength: 200 })),
        item({ name: 'goal', label: t('plugin.automation.row.goal'), rules: [{ required: true, message: t('plugin.automation.row.goal') }, { max: 8000, message: '≤8000' }] },
          React.createElement(antd.Input.TextArea, { rows: 3, maxLength: 8000, showCount: true })),
        item({ name: 'permissionMode', label: t('plugin.automation.row.permission') },
          React.createElement(antd.Radio.Group, null,
            React.createElement(antd.Radio, { value: 'auto' }, t('plugin.automation.form.permissionAuto')),
            React.createElement(antd.Radio, { value: 'skip' }, t('plugin.automation.form.permissionSkip')))),
        item({ name: 'scheduleType', label: t('plugin.automation.row.schedule'), rules: [{ required: true }] },
          React.createElement(antd.Select, { options: [
            { value: 'once', label: t('plugin.automation.row.scheduleOnce') },
            { value: 'interval', label: t('plugin.automation.row.scheduleInterval') },
            { value: 'daily', label: t('plugin.automation.row.scheduleDaily') },
            { value: 'weekly', label: t('plugin.automation.row.scheduleWeekly') },
          ] })),
        ...schedFields,
        item({ name: 'enabled', label: t('plugin.automation.row.enabled'), valuePropName: 'checked' },
          React.createElement(antd.Switch, {})),
      ),
      React.createElement('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
        React.createElement(antd.Button, { type: 'primary', loading: saving, onClick: handleOk }, t('plugin.automation.btn.save')),
        React.createElement(antd.Button, { onClick: onCancel }, t('plugin.automation.btn.cancel')),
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
    // 'list' | 'form' — the task list and the create/edit page swap in place
    // (no dialog, no route).
    const [formOpen, setFormOpen] = React.useState(false)
    const [editing, setEditing] = React.useState(null)

    const persistOrder = React.useCallback((list) => {
      try {
        const bytes = utf8enc(JSON.stringify(list.map((j) => j.id)))
        // Best-effort display-order cache: a failure here changes nothing the
        // user asked for, so no toast (and nothing to localize).
        Promise.resolve(cache.writeCache('rows.json', bytes)).catch(() => {})
      } catch (e) { /* best-effort */ }
    }, [])

    const load = React.useCallback(() => {
      setLoading(true)
      setError(null)
      Promise.resolve(ctx.host.call('listJobs', {}))
        .then((list) => {
          const jobs0 = Array.isArray(list) ? list : []
          Promise.resolve(cache.readCache('rows.json'))
            .then((cres) => {
              let order = []
              try { if (cres && cres.ok && cres.value) order = JSON.parse(utf8dec(cres.value)) } catch (e) {}
              let sorted = jobs0
              if (Array.isArray(order) && order.length) {
                sorted = jobs0.slice().sort((a, b) => {
                  const ia = order.indexOf(a.id); const ib = order.indexOf(b.id)
                  return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib)
                })
              }
              setJobs(sorted)
            })
            // Same rule: the cached row order is cosmetic. Falling back to the
            // server order is the correct outcome, not an error to report.
            .catch(() => setJobs(jobs0))
        })
        .catch((e) => setError(rejectionText(e, 'plugin.automation.errors.load')))
        .finally(() => setLoading(false))
    }, [])

    React.useEffect(() => {
      load()
      Promise.resolve(typeof api.skillsList === 'function' ? api.skillsList() : Promise.resolve([]))
        .then((r) => setSkills(parseSkills(r)))
        // The skill list is optional input for a plugin job; an empty picker
        // must not derail the page with a toast.
        .catch(() => setSkills([]))
    }, [load])

    const openAdd = () => { setEditing(null); setFormOpen(true) }
    const openEdit = (job) => { setEditing(job); setFormOpen(true) }
    const closeForm = () => { setFormOpen(false); setEditing(null) }
    // Saved job → back to the list (the user asked for the auto-return).
    const onSaved = () => { closeForm(); load() }

    const handleEnabled = (job, checked) => {
      ctx.host.call('setJobEnabled', { id: job.id, enabled: checked })
        .then((updated) => {
          const next = jobs.map((j) => (j.id === job.id ? Object.assign({}, j, updated || {}, { enabled: checked }) : j))
          setJobs(next); persistOrder(next)
        })
        .catch((e) => message.error(rejectionText(e, 'plugin.automation.errors.save')))
    }
    const handleDelete = (job) => {
      ctx.host.call('removeJob', { id: job.id })
        .then(() => {
          const next = jobs.filter((j) => j.id !== job.id)
          setJobs(next); persistOrder(next)
        })
        .catch((e) => message.error(rejectionText(e, 'plugin.automation.errors.save')))
    }
    const handleRunNow = (job) => {
      ctx.host.call('runJobNow', { id: job.id })
        .then(() => {
          message.success(t('plugin.automation.msg.runStarted'))
          window.setTimeout(() => load(), 1200)
        })
        .catch((e) => message.error(rejectionText(e, 'plugin.automation.errors.run')))
    }

    // Live status while a manual/timed run is in flight: poll while any row is
    // 'running' (4s), stop as soon as every row settles.
    React.useEffect(() => {
      if (!jobs.some((j) => j.lastStatus === 'running')) return undefined
      const id = window.setTimeout(() => load(), 4000)
      return () => window.clearTimeout(id)
    }, [jobs, load])

    // #186-2: a row that carries the FULL i18n key renders the localized label;
    // t() returns the key itself when the pack has no string for it, so the
    // fallback compares instead of using `||` (a bare `||` would print the key).
    const nameLabel = (job) => {
      const keyed = job.nameKey ? t(job.nameKey) : ''
      return keyed && keyed !== job.nameKey ? keyed : job.name
    }
    const statusTag = (status) => {
      if (status === 'ok') return React.createElement(antd.Tag, { color: 'success' }, t('plugin.automation.row.statusOk'))
      if (status === 'fail') return React.createElement(antd.Tag, { color: 'error' }, t('plugin.automation.row.statusFail'))
      if (status === 'running') return React.createElement(antd.Tag, { color: 'processing' }, t('plugin.automation.row.statusRunning'))
      if (status === 'skipped') return React.createElement(antd.Tag, null, t('plugin.automation.row.statusSkipped'))
      return null
    }
    const lastRunRender = (job) => {
      // An interval job is seeded with lastRunAt at enable time so the first fire
      // waits one full interval; that seed is NOT a run. Only show a time once a
      // run was actually recorded, otherwise the row reads as "ran at HH:MM".
      const hasRun = Array.isArray(job.runs) && job.runs.length > 0
      const full = hasRun && job.lastRunAt ? fmtDateTime(job.lastRunAt) : t('plugin.automation.row.never')
      return React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
        statusTag(job.lastStatus),
        React.createElement(antd.Typography.Text, { ellipsis: { tooltip: full }, style: { maxWidth: '100%' } }, full),
      )
    }
    const columns = [
      { title: t('plugin.automation.row.name'), dataIndex: 'name', key: 'name', render: (v, job) => React.createElement('div', null,
        // #186-2: stored names are locale-neutral; a row carrying a full i18n key
        // renders the localized label. t() returns the KEY ITSELF when it has no
        // string for it, so the fallback must compare, not `||`.
        React.createElement(antd.Button, { type: 'link', style: { padding: 0 }, onClick: () => openEdit(job) }, nameLabel(job) || '—'),
        job.kind === 'agent' ? React.createElement('div', { style: { fontSize: 11, color: 'var(--ft-text-muted, #888)' } }, t(job.permissionMode?.approvals === 'auto' ? 'plugin.automation.form.permissionAuto' : 'plugin.automation.form.permissionSkip')) : null) },
      { title: t('plugin.automation.row.goal'), dataIndex: 'goal', key: 'goal', ellipsis: true, render: (v) => React.createElement('span', { title: v }, v || '—') },
      { title: t('plugin.automation.row.schedule'), key: 'schedule', render: (_, job) => schedSummary(job.schedule) },
      { title: t('plugin.automation.row.lastRun'), key: 'lastRun', render: (_, job) => lastRunRender(job) },
      { title: t('plugin.automation.row.enabled'), key: 'enabled', width: 80, render: (_, job) => React.createElement(antd.Switch, { checked: job.enabled !== false, onChange: (c) => handleEnabled(job, c) }) },
      { title: '', key: 'actions', width: 90, render: (_, job) => React.createElement(antd.Space, { size: 4, wrap: false },
        React.createElement(antd.Tooltip, { title: t('plugin.automation.btn.runNow') },
          React.createElement(antd.Button, { type: 'text', size: 'small', disabled: job.lastStatus === 'running', onClick: () => handleRunNow(job), 'aria-label': t('plugin.automation.btn.runNow'), icon: React.createElement('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'currentColor', 'aria-hidden': true }, React.createElement('path', { d: 'M4 2.8v10.4L13 8z' })) })),
        React.createElement(antd.Popconfirm, { title: t('plugin.automation.btn.delete'), okText: t('plugin.automation.btn.delete'), okButtonProps: { danger: true }, onConfirm: () => handleDelete(job) },
          React.createElement(antd.Tooltip, { title: t('plugin.automation.btn.delete') },
            React.createElement(antd.Button, { type: 'text', size: 'small', danger: true, 'aria-label': t('plugin.automation.btn.delete'), icon: React.createElement('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'currentColor', 'aria-hidden': true }, React.createElement('path', { d: 'M6.5 2h3l.5 1h2.5a.75.75 0 0 1 0 1.5h-.7l-.8 8.1a1.6 1.6 0 0 1-1.6 1.4H6.6A1.6 1.6 0 0 1 5 12.6L4.2 4.5H3.5a.75.75 0 0 1 0-1.5H6zM5.7 4.5l.8 8.1a.1.1 0 0 0 .1.1h2.8a.1.1 0 0 0 .1-.1l.8-8.1z' })) })))) },
    ]

    if (formOpen) {
      // key: swapping create↔edit remounts the page so the form seeds from the
      // row being edited (initial is read once, on mount).
      return React.createElement(JobForm, {
        key: editing ? 'edit:' + editing.id : 'new',
        initial: editing,
        skills,
        onCancel: closeForm,
        onSaved,
      })
    }

    const children = []
    children.push(React.createElement('div', { key: 'toolbar', style: { display: 'flex', justifyContent: 'flex-end', marginBottom: 8 } },
      React.createElement(antd.Button, { type: 'primary', onClick: openAdd }, t('plugin.automation.btn.add'))))
    if (loading) {
      children.push(React.createElement(antd.Spin, { key: 'spin' }))
    } else if (error) {
      children.push(React.createElement(antd.Alert, { key: 'err', type: 'error', showIcon: true, message: error }))
    } else if (jobs.length === 0) {
      // Single entry point: the toolbar "New task" button above. The empty state
      // only illustrates — a second button here read as a duplicate.
      children.push(React.createElement('div', { key: 'empty', style: { textAlign: 'center', padding: '24px 0' } },
        React.createElement(antd.Empty, { description: t('plugin.automation.empty') })))
    } else {
      children.push(React.createElement(antd.Table, { key: 'table', rowKey: 'id', dataSource: jobs, columns, pagination: false, style: { marginTop: 4 } }))
    }
    return React.createElement(React.Fragment, null, children)
  }

  // shell.main.automation occupant: the page IS the task list — right-aligned
  // "New task" button on top, table below; no title/subtitle (user decision).
  // "New task" swaps the page body to the inline JobForm (never a dialog) and a
  // save swaps it back. The plugin.config seat intentionally registers NOTHING:
  // automation UI lives only on this page, not duplicated into plugin settings.
  const AutomationMain = () => {
    return React.createElement(
      'div',
      // The main area hands us a fixed height; the page owns its own scroll so a
      // long job form stays reachable in a short window (2026-09-28).
      { className: 'ft-automation-config', style: { padding: 24, height: '100%', boxSizing: 'border-box', overflowY: 'auto', overflowX: 'hidden' } },
      React.createElement(ConfigPage, { key: 'page' }),
    )
  }

  const disposers = []
  // UNGATED main-area seat — id === slug selects it for shell.main.automation.
  disposers.push(
    slots.register(
      {
        name: 'shell.main.automation',
        id: 'automation',
        order: 10,
        registrant: 'automation',
        priority: 50,
      },
      AutomationMain,
    ),
  )
  // GATED nav occupant — only renders when the chrome pin is enabled
  // (pin default false in plugin.json; user toggles it on).
  if (chromeGate('shell.nav.item')) {
    disposers.push(
      slots.register(
        {
          name: 'shell.nav.item',
          id: 'automation',
          order: 10,
          registrant: 'automation',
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
