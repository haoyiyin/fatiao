// Fatiao memory config panel. Pure ES2020; React + antd arrive as closure
// symbols. Faithful reimplementation of the host MemorySection UI:
// per-target sections with counts, expand-to-view, edit (replace),
// delete with confirm modal, refresh, empty/error states. Data comes from the
// pack backend via ctx.host.call('list'|'remove'|'replace').
return (ctx) => {
  const { slots, t } = ctx
  const message = antd.message
  const Text = antd.Typography ? antd.Typography.Text : null

  // Pack service RPC (renderer → memory/backend.js). Resolves the raw value the
  // service returned, throws on failure. Tolerates the dry-run stub envelope.
  const call = (method, args) =>
    Promise.resolve(ctx.host.call(method, args)).then((res) =>
      res && typeof res === 'object' && res.ok === true && 'value' in res ? res.value : res,
    )

  // Drop trailing hermes ` <!-- created=... -->` for the edit box body.
  const bodyForEdit = (raw) =>
    String(raw || '').replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()

  const entryKey = (target, content) =>
    `${target}:${String(content).length}:${String(content).slice(0, 32)}`

  const sectionConfigs = [
    { target: 'user', titleKey: 'plugin.memory.sectionUser' },
    { target: 'memory', titleKey: 'plugin.memory.sectionMemory' },
    { target: 'failure', titleKey: 'plugin.memory.sectionFailure' },
  ]

  const MemoryConfig = () => {
    const [listValue, setListValue] = React.useState(null)
    const [loading, setLoading] = React.useState(false)
    const [loadFailed, setLoadFailed] = React.useState(false)
    const [selected, setSelected] = React.useState(null)

    const [editOpen, setEditOpen] = React.useState(false)
    const [editEntry, setEditEntry] = React.useState(null)
    const [editText, setEditText] = React.useState('')
    const [saving, setSaving] = React.useState(false)

    const load = React.useCallback(() => {
      setLoading(true)
      setLoadFailed(false)
      call('list')
        .then((value) => {
          if (!value) {
            setLoadFailed(true)
            return
          }
          setListValue(
            value && Array.isArray(value.entries)
              ? value
              : { entries: Array.isArray(value) ? value : [], counts: { user: 0, memory: 0, failure: 0 } },
          )
        })
        .catch(() => setLoadFailed(true))
        .finally(() => setLoading(false))
    }, [])
    React.useEffect(load, [load])

    const openEdit = React.useCallback((entry) => {
      setEditEntry(entry)
      setEditText(bodyForEdit(entry.content))
      setEditOpen(true)
    }, [])

    const closeEdit = React.useCallback(() => {
      if (saving) return
      setEditOpen(false)
      setEditEntry(null)
      setEditText('')
    }, [saving])

    const handleSave = React.useCallback(() => {
      if (!editEntry) return
      const next = (editText || '').trim()
      if (!next) {
        message.warning(t('plugin.memory.editEmpty'))
        return
      }
      setSaving(true)
      call('replace', { target: editEntry.target, content: editEntry.content, newText: next })
        .then(() => {
          message.success(t('plugin.memory.saveSuccess'))
          setEditOpen(false)
          setEditEntry(null)
          setEditText('')
          load()
        })
        .catch((err) => message.error((err && err.message) || t('plugin.memory.saveError')))
        .finally(() => setSaving(false))
    }, [editEntry, editText, saving, load])

    const handleDelete = React.useCallback(
      (entry) => {
        return call('remove', { target: entry.target, content: entry.content })
          .then(() => {
            message.success(t('plugin.memory.deleteSuccess'))
            load()
          })
          .catch((err) => message.error((err && err.message) || t('plugin.memory.deleteError')))
      },
      [load],
    )

    const entries = (listValue && listValue.entries) || []
    const counts = (listValue && listValue.counts) || { user: 0, memory: 0, failure: 0 }
    const totalCount = counts.user + counts.memory + counts.failure

    const children = []
    children.push(
      React.createElement(
        'div',
        { key: 'head', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 } },
        React.createElement('strong', null, t('plugin.memory.title')),
        React.createElement(antd.Button, { size: 'small', loading, onClick: load }, t('plugin.memory.refresh')),
      ),
    )
    children.push(
      React.createElement(
        'div',
        { key: 'desc', style: { fontSize: 13, color: 'var(--ft-text-secondary)', marginBottom: 16 } },
        t('plugin.memory.desc'),
      ),
    )

    if (loadFailed && totalCount === 0 && !loading) {
      children.push(React.createElement(antd.Empty, { key: 'err', description: t('plugin.memory.loadError') }))
    } else if (totalCount === 0 && !loading) {
      children.push(React.createElement(antd.Empty, { key: 'empty', description: t('plugin.memory.empty') }))
    } else {
      for (const { target, titleKey } of sectionConfigs) {
        if (counts[target] === 0 && !loading) continue
        const sectionEntries = entries.filter((e) => e.target === target)
        children.push(
          React.createElement(
            'div',
            { key: target, style: { marginBottom: 16 } },
            React.createElement(
              'div',
              { style: { marginBottom: 8, fontWeight: 500, fontSize: 13 } },
              t(titleKey),
              ' ',
              React.createElement(
                Text ? Text : 'span',
                { type: 'secondary', style: { fontSize: 12 } },
                t('plugin.memory.count', { n: counts[target] }),
              ),
            ),
            React.createElement(antd.List, {
              key: 'list',
              size: 'small',
              loading,
              dataSource: sectionEntries,
              renderItem: (entry) =>
                React.createElement(
                  antd.List.Item,
                  {
                    key: entryKey(entry.target, entry.content),
                    actions: [
                      React.createElement(
                        antd.Button,
                        {
                          key: 'edit',
                          size: 'small',
                          type: 'text',
                          onClick: () => openEdit(entry),
                          title: t('plugin.memory.edit'),
                          'aria-label': t('plugin.memory.edit'),
                        },
                        t('plugin.memory.edit'),
                      ),
                      React.createElement(
                        antd.Popconfirm,
                        {
                          key: 'delete',
                          title: t('plugin.memory.deleteConfirm'),
                          description: entry.preview || entry.content,
                          okText: t('plugin.memory.delete'),
                          okButtonProps: { danger: true },
                          cancelText: t('plugin.memory.cancel'),
                          onConfirm: () => handleDelete(entry),
                        },
                        React.createElement(
                          antd.Button,
                          {
                            size: 'small',
                            type: 'text',
                            danger: true,
                            title: t('plugin.memory.delete'),
                            'aria-label': t('plugin.memory.delete'),
                          },
                          t('plugin.memory.delete'),
                        ),
                      ),
                    ],
                  },
                  React.createElement(
                    'div',
                    null,
                    React.createElement(
                      'div',
                      {
                        style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', cursor: 'pointer' },
                        onClick: () => setSelected(selected === entry ? null : entry),
                      },
                      entry.preview || entry.content,
                    ),
                    selected === entry
                      ? React.createElement(
                          'pre',
                          { style: { whiteSpace: 'pre-wrap', margin: '8px 0 0', fontSize: 12 } },
                          entry.content || JSON.stringify(entry, null, 2),
                        )
                      : null,
                  ),
                ),
            }),
          ),
        )
      }
    }

    children.push(
      React.createElement(antd.Modal, {
        key: 'editModal',
        open: editOpen,
        title: t('plugin.memory.editTitle'),
        onCancel: closeEdit,
        onOk: () => handleSave(),
        okText: t('plugin.memory.save'),
        cancelText: t('plugin.memory.cancel'),
        confirmLoading: saving,
        destroyOnClose: true,
        width: 560,
      }, React.createElement(antd.Input.TextArea, {
        value: editText,
        onChange: (e) => setEditText(e.target.value),
        autoSize: { minRows: 6, maxRows: 16 },
        maxLength: 64000,
        disabled: saving,
      })),
    )

    return React.createElement('div', { style: { padding: 16, maxWidth: 760 } }, children)
  }

  const disposer = slots.register(
    { name: 'plugin.config', id: 'memory', order: 10, registrant: 'memory', priority: 50 },
    MemoryConfig,
  )
  return () => {
    if (typeof disposer === 'function') disposer()
  }
}
