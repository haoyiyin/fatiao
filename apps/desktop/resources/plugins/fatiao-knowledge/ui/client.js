// Pure-consumer knowledge UI for the fatiao-knowledge pack.
// No import/require — runs as a dynamic client half. React + antd arrive as
// closure symbols; everything else comes through ctx. Reimplements the host
// factory pack (slots/factory/knowledge.tsx + chat/RefAtButton.tsx) so the
// UI can live entirely in the pack. Visual classes (ft-*) preserved.
//
// Chrome gating mirrors the factory pack: gate each seat's REGISTRATION on
// ctx.chrome.get('fatiao-knowledge', seat). Fail open when ctx.chrome is
// absent (author-time validateClientJs stub has no chrome) so the half stays
// loadable from any harness.
return (ctx) => {
  const { slots, t, chrome } = ctx

  const Text = antd.Typography ? antd.Typography.Text : null
  const chromeGate = (seat) =>
    chrome ? chrome.get('fatiao-knowledge', seat) : true

  // shell.nav.item occupant (owner props passed by LeftSidebar HostSlotOutlet).
  const KnowledgeNavItem = (props) => {
    const { mainView, onMainViewChange, collapsed, preventSidebarFocus } = props
    const fullLabel = t('plugin.fatiao-knowledge.nav.label') || '知识库'
    const active = mainView === 'knowledge'
    // Hand-rolled inline SVG book icon — antd icons are NOT exported into this
    // injected closure, so antd.BookOutlined would be undefined at runtime.
    const bookIcon = React.createElement(
      'svg',
      { viewBox: '0 0 1024 1024', width: 16, height: 16, fill: 'currentColor' },
      React.createElement('path', {
        d: 'M832 64H192c-17.7 0-32 14.3-32 32v832c0 17.7 14.3 32 32 32h640c17.7 0 32-14.3 32-32V96c0-17.7-14.3-32-32-32zm-260 72h96v209.9L621.5 312 572 347.4V136zm220 752H232V136h280v296.9c0 3.3 1 6.6 3 9.3a15.9 15.9 0 0 0 22.3 3.7l83.8-59.9 81.4 59.4c2.7 2 6 3.1 9.4 3.1 8.8 0 16-7.2 16-16V136h64v752z',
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
            icon: bookIcon,
            onMouseDown: preventSidebarFocus,
            onClick: () => onMainViewChange('knowledge'),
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
        onClick: () => onMainViewChange('knowledge'),
      },
      React.createElement(
        'span',
        { className: 'ft-nav-icon', style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
        bookIcon,
        React.createElement('span', null, fullLabel),
      ),
    )
  }

  // conversation.input.left occupant (owner props passed by ChatComposer /
  // NewTaskPage HostSlotOutlet). Renders nothing until the composer wires the
  // @-button owner; returns null when disabled — never crashes on missing kb.
  const KnowledgeAtButton = (props) => {
    const { kbIds, kbOptions, applyKbKeys, loadKbs, disabled, locale } = props
    if (!kbIds || !kbOptions || !applyKbKeys || !loadKbs || locale === undefined) {
      return null
    }
    if (disabled) return null
    const label = t('plugin.fatiao-knowledge.composer.kbButton')
    return React.createElement(
      antd.Dropdown,
      {
        trigger: ['click'],
        onOpenChange: (open) => {
          if (open) loadKbs()
        },
        menu: {
          items: kbOptions.map((kb) => ({
            key: kb.id,
            label: kb.name,
            disabled: !kb.ingested,
          })),
          selectable: true,
          multiple: true,
          selectedKeys: kbIds,
          onSelect: ({ selectedKeys }) => applyKbKeys(selectedKeys),
          onDeselect: ({ selectedKeys }) => applyKbKeys(selectedKeys),
        },
      },
      React.createElement(
        antd.Button,
        {
          type: 'text',
          className: 'ft-composer-send',
          title: label,
          'aria-label': label,
        },
        React.createElement('span', { className: 'ft-at-glyph' }, '@'),
      ),
    )
  }

  // plugin.config occupant (config-page seat). UNGATED — always available
  // when the plugin is enabled, regardless of chrome pin state. Self-contained
  // KB management: list + create + delete. File upload lives in the host
  // KnowledgePanel (reached via the nav item), so we only show a hint here.
  // window.api reaches kbList/kbCreate/kbRemove/kbStatus/onKbProgress directly
  // (same-world preload — no new IPC).
  const api = (typeof window !== 'undefined' && window.api) || {}
  const KnowledgeConfig = () => {
    const [list, setList] = React.useState([])
    const [loading, setLoading] = React.useState(true)
    const [error, setError] = React.useState(null)
    const [newName, setNewName] = React.useState('')
    const [creating, setCreating] = React.useState(false)

    const load = React.useCallback(() => {
      setLoading(true)
      setError(null)
      Promise.resolve(api.kbList())
        .then((res) => {
          if (!res || !res.ok) {
            setError((res && res.message) || t('plugin.fatiao-knowledge.kb.loadError'))
            setList([])
            return
          }
          setList(Array.isArray(res.value) ? res.value : [])
        })
        .catch(() => setError(t('plugin.fatiao-knowledge.kb.loadError')))
        .finally(() => setLoading(false))
    }, [])

    React.useEffect(() => {
      load()
      const off =
        typeof api.onKbProgress === 'function' ? api.onKbProgress(() => load()) : null
      return () => {
        if (typeof off === 'function') off()
      }
    }, [load])

    const handleCreate = () => {
      const name = newName.trim()
      if (!name) return
      setCreating(true)
      Promise.resolve(api.kbCreate(name))
        .then((res) => {
          if (!res || !res.ok) {
            setError((res && res.message) || t('plugin.fatiao-knowledge.kb.loadError'))
            return
          }
          setNewName('')
          load()
        })
        .catch(() => setError(t('plugin.fatiao-knowledge.kb.loadError')))
        .finally(() => setCreating(false))
    }

    const handleDelete = (kbId) => {
      Promise.resolve(api.kbRemove(kbId))
        .then((res) => {
          if (!res || !res.ok) {
            setError((res && res.message) || t('plugin.fatiao-knowledge.kb.loadError'))
            return
          }
          load()
        })
        .catch(() => setError(t('plugin.fatiao-knowledge.kb.loadError')))
    }

    const labelDelete = t('plugin.fatiao-knowledge.kb.delete')
    const renderItem = (kb) => {
      const files = Array.isArray(kb.files) ? kb.files : []
      const pending = files.some((f) => f.status === 'pending')
      const status = pending ? 'processing' : files.length > 0 ? 'success' : 'default'
      return React.createElement(
        antd.List.Item,
        {
          actions: [
            React.createElement(
              antd.Popconfirm,
              {
                key: 'del',
                title: labelDelete,
                description: kb.name,
                okText: labelDelete,
                okButtonProps: { danger: true },
                onConfirm: () => handleDelete(kb.id),
              },
              React.createElement(
                antd.Button,
                { type: 'text', danger: true },
                labelDelete,
              ),
            ),
          ],
        },
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          React.createElement(antd.Badge, {
            status,
            text: React.createElement(Text ? Text : 'span', null, kb.name),
          }),
          React.createElement(
            antd.Tag,
            { color: status, style: { marginInlineStart: 'auto' } },
            String(files.length),
          ),
        ),
      )
    }

    const children = []
    children.push(
      React.createElement(antd.Typography.Title, { level: 5, key: 'h' },
        t('plugin.fatiao-knowledge.kb.title')),
    )
    if (loading) {
      children.push(React.createElement(antd.Spin, { key: 'spin' }))
    } else if (error) {
      children.push(
        React.createElement(antd.Alert, {
          key: 'err',
          type: 'error',
          showIcon: true,
          message: error,
        }),
      )
    } else if (list.length === 0) {
      children.push(
        React.createElement(antd.Empty, {
          key: 'empty',
          description: t('plugin.fatiao-knowledge.kb.empty'),
        }),
      )
    } else {
      children.push(
        React.createElement(antd.List, {
          key: 'list',
          dataSource: list,
          renderItem,
          size: 'small',
        }),
      )
    }
    children.push(
      React.createElement(
        'div',
        { key: 'create', style: { display: 'flex', gap: 8, marginTop: 12 } },
        React.createElement(antd.Input, {
          value: newName,
          placeholder: t('plugin.fatiao-knowledge.kb.create'),
          onChange: (e) => setNewName(e.target.value),
          onPressEnter: handleCreate,
        }),
        React.createElement(
          antd.Button,
          {
            type: 'primary',
            loading: creating,
            disabled: !newName.trim(),
            onClick: handleCreate,
          },
          t('plugin.fatiao-knowledge.kb.create'),
        ),
      ),
    )
    children.push(
      React.createElement(
        Text ? Text : 'span',
        {
          key: 'hint',
          type: 'secondary',
          style: { fontSize: 12, display: 'block', marginTop: 8 },
        },
        t('plugin.fatiao-knowledge.kb.hint'),
      ),
    )
    return React.createElement(
      'div',
      { className: 'ft-kb-config', style: { padding: '8px 0' } },
      children,
    )
  }

  const disposers = []
  // UNGATED: config-page seat is always available while the plugin is enabled,
  // so no ctx.chrome gate wraps this registration (id === slug filter selects
  // it on the PluginConfigPage).
  disposers.push(
    slots.register(
      {
        name: 'plugin.config',
        id: 'fatiao-knowledge',
        order: 10,
        registrant: 'fatiao-knowledge',
        priority: 50,
      },
      KnowledgeConfig,
    ),
  )
  if (chromeGate('shell.nav.item')) {
    disposers.push(
      slots.register(
        {
          name: 'shell.nav.item',
          id: 'fatiao-knowledge',
          order: 10,
          registrant: 'fatiao-knowledge',
          priority: 50,
        },
        KnowledgeNavItem,
      ),
    )
  }
  if (chromeGate('conversation.input.left')) {
    disposers.push(
      slots.register(
        {
          name: 'conversation.input.left',
          id: 'fatiao-knowledge-at',
          order: 10,
          registrant: 'fatiao-knowledge-at',
          priority: 50,
        },
        KnowledgeAtButton,
      ),
    )
  }

  return () => {
    for (const d of disposers) d()
  }
}
