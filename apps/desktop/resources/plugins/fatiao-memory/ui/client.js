// Fatiao memory config panel. Pure ES2020; React + antd arrive as closure
// symbols. Faithful reimplementation of the host MemorySection UI:
// per-target sections with counts, expand-to-view, edit (memoryReplace),
// delete with confirm modal, refresh, empty/error states. Data sourced from
// window.api.memoryList / memoryRemove / memoryReplace.
return (ctx) => {
  const { slots, t } = ctx
  const api = (typeof window !== 'undefined' && window.api) || {}
  const message = antd.message
  const Text = antd.Typography ? antd.Typography.Text : null

  // Drop trailing hermes ` <!-- created=... -->` for the edit box body.
  const bodyForEdit = (raw) =>
    String(raw || '').replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()

  const entryKey = (target, content) =>
    `${target}:${String(content).length}:${String(content).slice(0, 32)}`

  const sectionConfigs = [
    { target: 'user', titleKey: 'plugin.fatiao-memory.sectionUser' },
    { target: 'memory', titleKey: 'plugin.fatiao-memory.sectionMemory' },
    { target: 'failure', titleKey: 'plugin.fatiao-memory.sectionFailure' },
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
      if (typeof api.memoryList !== 'function') return
      setLoading(true)
      setLoadFailed(false)
      Promise.resolve(api.memoryList())
        .then((res) => {
          const value = res && res.ok ? res.value : res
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
        message.warning(t('plugin.fatiao-memory.editEmpty'))
        return
      }
      setSaving(true)
      Promise.resolve(api.memoryReplace({ target: editEntry.target, content: editEntry.content, newText: next }))
        .then((res) => {
          if (res && res.ok) {
            message.success(t('plugin.fatiao-memory.saveSuccess'))
            setEditOpen(false)
            setEditEntry(null)
            setEditText('')
            load()
          } else {
            message.error((res && res.message) || t('plugin.fatiao-memory.saveError'))
          }
        })
        .catch(() => message.error(t('plugin.fatiao-memory.saveError')))
        .finally(() => setSaving(false))
    }, [editEntry, editText, saving, load])

    const handleDelete = React.useCallback(
      (entry) => {
        antd.Modal.confirm({
          title: t('plugin.fatiao-memory.deleteConfirm'),
          content: entry.preview || entry.content,
          okText: t('plugin.fatiao-memory.delete'),
          okType: 'danger',
          cancelText: t('plugin.fatiao-memory.cancel'),
          onOk: () =>
            Promise.resolve(api.memoryRemove({ target: entry.target, content: entry.content }))
              .then((res) => {
                if (res && res.ok) {
                  message.success(t('plugin.fatiao-memory.deleteSuccess'))
                  load()
                } else {
                  message.error((res && res.message) || t('plugin.fatiao-memory.deleteError'))
                }
              })
              .catch(() => message.error(t('plugin.fatiao-memory.deleteError'))),
        })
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
        React.createElement('strong', null, t('plugin.fatiao-memory.title')),
        React.createElement(antd.Button, { size: 'small', loading, onClick: load }, t('plugin.fatiao-memory.refresh')),
      ),
    )
    children.push(
      React.createElement(
        'div',
        { key: 'desc', style: { fontSize: 13, color: 'var(--ft-text-secondary)', marginBottom: 16 } },
        t('plugin.fatiao-memory.desc'),
      ),
    )

    if (loadFailed && totalCount === 0 && !loading) {
      children.push(React.createElement(antd.Empty, { key: 'err', description: t('plugin.fatiao-memory.loadError') }))
    } else if (totalCount === 0 && !loading) {
      children.push(React.createElement(antd.Empty, { key: 'empty', description: t('plugin.fatiao-memory.empty') }))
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
                t('plugin.fatiao-memory.count', { n: counts[target] }),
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
                          title: t('plugin.fatiao-memory.edit'),
                          'aria-label': t('plugin.fatiao-memory.edit'),
                        },
                        t('plugin.fatiao-memory.edit'),
                      ),
                      React.createElement(
                        antd.Button,
                        {
                          key: 'delete',
                          size: 'small',
                          type: 'text',
                          danger: true,
                          onClick: () => handleDelete(entry),
                          title: t('plugin.fatiao-memory.delete'),
                          'aria-label': t('plugin.fatiao-memory.delete'),
                        },
                        t('plugin.fatiao-memory.delete'),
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
        title: t('plugin.fatiao-memory.editTitle'),
        onCancel: closeEdit,
        onOk: () => handleSave(),
        okText: t('plugin.fatiao-memory.save'),
        cancelText: t('plugin.fatiao-memory.cancel'),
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
    { name: 'plugin.config', id: 'fatiao-memory', order: 10, registrant: 'fatiao-memory', priority: 50 },
    MemoryConfig,
  )
  return () => {
    if (typeof disposer === 'function') disposer()
  }
}
