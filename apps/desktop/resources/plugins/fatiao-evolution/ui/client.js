// Fatiao evolution panel. Pure ES2020; React + antd arrive as closure symbols.
// Two-section UI migrated from renderer/src/layout/EvolutionSection.tsx.
return (ctx) => {
  const { slots, t } = ctx
  const api = (typeof window !== 'undefined' && window.api) || {}
  const message = antd.message
  const KINDS = ['prompt', 'skill', 'subagent']

  function formatDate(iso) {
    if (!iso) return '—'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '—'
    return d.toLocaleString()
  }

  const EvolutionPanel = () => {
    const [statsValue, setStatsValue] = React.useState(null)
    const [entries, setEntries] = React.useState(null)
    const [refinements, setRefinements] = React.useState([])
    const [loading, setLoading] = React.useState(false)
    const [loadFailed, setLoadFailed] = React.useState(false)
    const [rollingBack, setRollingBack] = React.useState(false)
    const [removing, setRemoving] = React.useState(false)

    const refresh = React.useCallback((withRefinements) => {
      setLoading(true)
      return Promise.all([
        typeof api.harnessStats === 'function' ? api.harnessStats() : Promise.resolve(null),
        typeof api.harnessEntries === 'function' ? api.harnessEntries() : Promise.resolve(null),
        withRefinements && typeof api.harnessRefinements === 'function'
          ? api.harnessRefinements(50)
          : Promise.resolve(null),
      ]).then(([statsRes, entriesRes, refsRes]) => {
        if (
          !statsRes || !statsRes.ok || !statsRes.value ||
          !entriesRes || !entriesRes.ok || !entriesRes.value ||
          (withRefinements && (!refsRes || !refsRes.ok || !refsRes.value))
        ) {
          setLoadFailed(true)
          message.error(
            (statsRes && statsRes.message) ||
            (entriesRes && entriesRes.message) ||
            (refsRes && refsRes.message) ||
            t('plugin.fatiao-evolution.loadError'),
          )
          return
        }
        setLoadFailed(false)
        setStatsValue(statsRes.value)
        setEntries(entriesRes.value)
        if (withRefinements && refsRes && refsRes.value) {
          setRefinements(refsRes.value.refinements || [])
        }
      }).catch(() => {
        setLoadFailed(true)
        message.error(t('plugin.fatiao-evolution.loadError'))
      }).finally(() => setLoading(false))
    }, [])

    React.useEffect(() => {
      void refresh(true)
    }, [refresh])

    const handleRollback = React.useCallback((id) => {
      setRollingBack(true)
      Promise.resolve(api.harnessRollback(id)).then((res) => {
        if (res && res.ok) {
          message.success(t('plugin.fatiao-evolution.rollbackSuccess'))
          return refresh(true)
        }
        message.error((res && res.message) || t('plugin.fatiao-evolution.rollbackError'))
      }).catch(() => message.error(t('plugin.fatiao-evolution.rollbackError')))
        .finally(() => setRollingBack(false))
    }, [refresh])

    const handleRemove = React.useCallback((kind, id) => {
      setRemoving(true)
      Promise.resolve(api.harnessRemove({ kind, id })).then((res) => {
        if (res && res.ok) {
          message.success(t('plugin.fatiao-evolution.removeSuccess'))
          return refresh(false)
        }
        message.error((res && res.message) || t('plugin.fatiao-evolution.removeError'))
      }).catch(() => message.error(t('plugin.fatiao-evolution.removeError')))
        .finally(() => setRemoving(false))
    }, [refresh])

    const stats = statsValue && [
      { label: t('plugin.fatiao-evolution.statPrompt'), value: statsValue.counts.prompt },
      { label: t('plugin.fatiao-evolution.statSkill'), value: statsValue.counts.skill },
      { label: t('plugin.fatiao-evolution.statSubagent'), value: statsValue.counts.subagent },
      { label: t('plugin.fatiao-evolution.statTotalRefinements'), value: statsValue.totalRefinements },
    ]

    const renderEntryRow = (kind, entry) => React.createElement(antd.List.Item, {
      key: entry.id,
      actions: [
        React.createElement(antd.Popconfirm, {
          key: 'remove',
          title: t('plugin.fatiao-evolution.removeConfirm'),
          okText: t('common.confirm'),
          cancelText: t('common.cancel'),
          okType: 'danger',
          onConfirm: () => handleRemove(kind, entry.id),
          disabled: removing,
        }, React.createElement(antd.Button, {
          size: 'small', type: 'text', danger: true, disabled: removing,
          title: t('plugin.fatiao-evolution.remove'),
          'aria-label': t('plugin.fatiao-evolution.remove'),
        }, t('plugin.fatiao-evolution.remove'))),
      ],
    }, React.createElement('div', { style: { width: '100%' } },
      React.createElement(antd.Space, { size: 8, wrap: true },
        React.createElement(antd.Typography.Text, { strong: true, style: { fontSize: 12 } }, entry.title || entry.id),
        React.createElement(antd.Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, formatDate(entry.updated_at)),
      ),
      React.createElement(antd.Typography.Paragraph, {
        style: { marginTop: 4, marginBottom: 0 },
        ellipsis: { rows: 2, expandable: false },
      }, entry.content || ''),
    ))

    const tabItems = KINDS.map((kind) => {
      const rows = (entries && entries[kind]) || []
      return {
        key: kind,
        label: t('plugin.fatiao-evolution.tabs.' + kind) + ' (' + rows.length + ')',
        children: rows.length === 0 && !loading
          ? React.createElement(antd.Empty, {
              description: t('plugin.fatiao-evolution.emptyEntries'),
              image: antd.Empty.PRESENTED_IMAGE_SIMPLE,
            })
          : React.createElement(antd.List, {
              size: 'small', loading, dataSource: rows,
              renderItem: (entry) => renderEntryRow(kind, entry),
            }),
      }
    })

    const historyChildren = refinements.length === 0 && !loading
      ? React.createElement(antd.Empty, {
          description: t('plugin.fatiao-evolution.empty'),
          image: antd.Empty.PRESENTED_IMAGE_SIMPLE,
        })
      : React.createElement(antd.List, {
          size: 'small', loading, dataSource: refinements,
          renderItem: (r) => React.createElement(antd.List.Item, {
            key: r.id,
            actions: [
              React.createElement(antd.Popconfirm, {
                key: 'rollback',
                title: t('plugin.fatiao-evolution.rollbackConfirm'),
                okText: t('common.confirm'),
                cancelText: t('common.cancel'),
                okType: 'danger',
                onConfirm: () => handleRollback(r.id),
                disabled: rollingBack,
              }, React.createElement(antd.Button, {
                size: 'small', type: 'text', danger: true, disabled: rollingBack,
                title: t('plugin.fatiao-evolution.rollback'),
                'aria-label': t('plugin.fatiao-evolution.rollback'),
              }, t('plugin.fatiao-evolution.rollback'))),
            ],
          }, React.createElement('div', { style: { width: '100%' } },
            React.createElement(antd.Space, { size: 8, wrap: true },
              React.createElement(antd.Typography.Text, { strong: true, style: { fontSize: 12 } }, r.trigger || ''),
              React.createElement(antd.Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, formatDate(r.created_at)),
            ),
            r.changes && r.changes.length > 0
              ? React.createElement(antd.Typography.Text, { type: 'secondary', style: { fontSize: 12 } }, r.changes.join('，'))
              : null,
            React.createElement(antd.Typography.Paragraph, {
              style: { marginTop: 4, marginBottom: 0 },
              ellipsis: { rows: 2, expandable: false },
            }, r.evidence || r.outcome || ''),
          )),
        })

    return React.createElement('div', null,
      stats && statsValue
        ? React.createElement('div', {
            style: { marginBottom: 16, display: 'flex', flexWrap: 'wrap', gap: '8px 24px' },
          }, stats.map((s) => React.createElement('div', { key: s.label, style: { minWidth: 80 } },
            React.createElement('div', { style: { fontSize: 12, color: 'var(--ft-text-muted)' } }, s.label),
            React.createElement('div', { style: { fontSize: 16, fontWeight: 500 } }, String(s.value)),
          )))
        : null,
      React.createElement(antd.Typography.Text, { strong: true, style: { fontSize: 13 } }, t('plugin.fatiao-evolution.sectionCurrent')),
      React.createElement(antd.Tabs, { size: 'small', items: tabItems, style: { marginTop: 4 } }),
      React.createElement(antd.Typography.Text, { strong: true, style: { fontSize: 13 } }, t('plugin.fatiao-evolution.sectionHistory')),
      React.createElement(antd.Collapse, {
        style: { marginTop: 8 }, size: 'small',
        items: [{
          key: 'history',
          label: t('plugin.fatiao-evolution.statTotalRefinements') + ' (' + refinements.length + ')',
          children: historyChildren,
        }],
      }),
      loadFailed && !statsValue && !entries && refinements.length === 0 && !loading
        ? React.createElement(antd.Empty, { description: t('plugin.fatiao-evolution.loadError') })
        : null,
    )
  }

  // Two-section Evolution UI reused in both seats: host Evolution area and the
  // plugin config page. plugin.config id must equal the plugin slug so the host
  // filters this seat by detail.slug.
  const disposers = [
    slots.register(
      {
        name: 'plugin.config',
        id: 'fatiao-evolution',
        order: 10,
        registrant: 'fatiao-evolution',
        priority: 50,
      },
      EvolutionPanel,
    ),
    slots.register(
      {
        name: 'shell.main.evolution',
        id: 'fatiao-evolution',
        order: 10,
        registrant: 'fatiao-evolution',
        priority: 50,
      },
      EvolutionPanel,
    ),
  ]
  return () => { disposers.forEach((d) => { if (typeof d === 'function') d() }) }
}
