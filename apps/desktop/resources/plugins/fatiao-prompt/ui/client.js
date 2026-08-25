// fatiao-prompt pack — system-prompt template editor (plugin.config seat).
// No import/require — runs as a dynamic client half. React + antd arrive as
// closure symbols; everything else comes through ctx.
return (ctx) => {
  const { slots, t } = ctx
  const api = (typeof window !== 'undefined' && window.api) || {}
  const message = (typeof antd !== 'undefined' && antd.message) || null

  // plugin.config seat occupant. Reads the current value on mount via
  // window.api.pluginsGet, falling back to the option default when no config is
  // saved yet; edits go back through window.api.pluginsSetConfig.
  const ConfigPage = () => {
    const [value, setValue] = React.useState('')
    const [saving, setSaving] = React.useState(false)
    const [status, setStatus] = React.useState('')

    React.useEffect(() => {
      Promise.resolve(api.pluginsGet({ pluginId: 'fatiao-prompt' }))
        .then((res) => {
          // plugins:get returns Result<PluginDetail> = { ok, value }.
          const d = res && res.ok && res.value ? res.value : null
          let v = ''
          if (d && d.config && d.config.prompt !== undefined) {
            v = d.config.prompt
          } else if (d && Array.isArray(d.options)) {
            const o = d.options.find((x) => x.key === 'prompt')
            v = (o && o.default) || ''
          }
          setValue(v)
        })
        .catch(() => {})
    }, [])

    const onSave = () => {
      setSaving(true)
      setStatus('')
      Promise.resolve(api.pluginsSetConfig({ pluginId: 'fatiao-prompt', config: { prompt: value } }))
        .then((res) => {
          setSaving(false)
          if (res && res.ok) {
            if (message) message.success(t('plugin.fatiao-prompt.saved') || 'Saved')
            else setStatus(t('plugin.fatiao-prompt.saved') || 'Saved')
          } else {
            setStatus((res && res.message) || 'Save failed')
          }
        })
        .catch(() => {
          setSaving(false)
          setStatus('Save failed')
        })
    }

    const children = []
    children.push(
      React.createElement(
        antd.Typography.Title,
        { level: 5, key: 'title' },
        t('plugin.fatiao-prompt.title') || 'System Prompt',
      ),
    )
    children.push(
      React.createElement(antd.Input.TextArea, {
        key: 'editor',
        value,
        onChange: (e) => setValue(e.target.value),
        rows: 30,
        style: {
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          whiteSpace: 'pre',
          overflowWrap: 'normal',
        },
      }),
    )
    children.push(
      React.createElement(
        antd.Button,
        { key: 'save', type: 'primary', loading: saving, onClick: onSave, style: { marginTop: 12 } },
        t('plugin.fatiao-prompt.save') || 'Save',
      ),
    )
    if (status) {
      children.push(React.createElement('div', { key: 'status', style: { marginTop: 8 } }, status))
    }
    children.push(
      React.createElement(
        'div',
        {
          key: 'hint',
          style: { marginTop: 8, color: 'var(--ft-text-muted, #888)', fontSize: 12 },
        },
        t('plugin.fatiao-prompt.hintEmpty') || 'When empty, runs use only the host kernel prompt',
      ),
    )
    return React.createElement(React.Fragment, null, children)
  }

  const disposers = []
  // plugin.config seat — id === slug selects it on the PluginConfigPage.
  disposers.push(
    slots.register(
      {
        name: 'plugin.config',
        id: 'fatiao-prompt',
        order: 10,
        registrant: 'fatiao-prompt',
        priority: 50,
      },
      ConfigPage,
    ),
  )
  return () => {
    for (const d of disposers) d()
  }
}
