// Pure-consumer models settings UI for the fatiao-models pack.
// No import/require — runs as a dynamic client half. React + antd arrive as
// closure symbols; everything else comes through ctx. Reimplements the host
// factory pack (slots/factory/models.tsx → layout/CustomModelsSection.tsx) so
// the models CRUD UI lives entirely in the pack. Field labels use ctx.t under
// the plugin.fatiao-models.* namespace; i18n keys mirror host settings.model.*.
//
// Chrome gating is the host's job (PluginConfigPage only mounts this seat when
// the fatiao-models plugin is enabled). Fail open when ctx.chrome is absent
// (author-time validateClientJs stub has no chrome) so the half stays loadable.
return (ctx) => {
  const { slots, t } = ctx
  const h = React.createElement

  const T = (key) => t('plugin.fatiao-models.' + key)

  // Edit / Delete glyphs standing in for @ant-design/icons EditOutlined /
  // DeleteOutlined, which cannot be imported in a dynamic client half. Path
  // data is the antd v5 icon shape; styled via currentColor (antd Button icon).
  const EditIcon = (props) =>
    h(
      'svg',
      Object.assign(
        { viewBox: '0 0 1024 1024', fill: 'currentColor', width: 14, height: 14, 'aria-hidden': true },
        props,
      ),
      h('path', {
        d: 'M257.7 752c2 0 4-.2 6-.5L431.9 722c2-.4 3.9-1.3 5.3-2.8l423.9-423.9a9.96 9.96 0 0 0 0-14.1L694.9 114.9c-1.9-1.9-4.4-2.9-7.1-2.9s-5.2 1-7.1 2.9L256.8 538.8c-1.5 1.5-2.4 3.3-2.8 5.3l-29.5 168.2a33.5 33.5 0 0 0 9.4 29.8c6.6 6.4 14.9 9.9 23.8 9.9zm67.4-174.4L687.8 215 808 335.2 365.1 777.6 259 703l65.1-125.4zM880 836H144c-17.7 0-32 14.3-32 32v36c0 4.4 3.6 8 8 8h784c4.4 0 8-3.6 8-8v-36c0-17.7-14.3-32-32-32z',
      }),
    )
  const DeleteIcon = (props) =>
    h(
      'svg',
      Object.assign(
        { viewBox: '0 0 1024 1024', fill: 'currentColor', width: 14, height: 14, 'aria-hidden': true },
        props,
      ),
      h('path', {
        d: 'M360 184h-8c4.4 0 8-3.6 8-8v8h304v-8c0 4.4 3.6 8 8 8h-8v72h72v-80c0-35.3-28.7-64-64-64H352c-35.3 0-64 28.7-64 64v80h72v-72zm504 72H160c-17.7 0-32 14.3-32 32v32c0 4.4 3.6 8 8 8h60.4l24.7 523c1.6 34.1 29.8 61 63.9 61h454c34.2 0 62.3-26.8 63.9-61l24.7-523H888c4.4 0 8-3.6 8-8v-32c0-17.7-14.3-32-32-32zM731.3 840H292.7l-24.2-512h487l-24.2 512z',
      }),
    )

  // ---- helpers (mirror CustomModelsSection.asResult) ----
  function asResult(raw) {
    if (raw && typeof raw === 'object' && 'ok' in raw) {
      if (raw.ok) return { ok: true, value: raw.value }
      return { ok: false, message: raw.message ?? 'unknown error' }
    }
    return { ok: false, message: 'invalid response' }
  }

  // ---- component (reimplementation of CustomModelsSection) ----
  const ModelsConfig = () => {
    const { message: msg } = antd.App.useApp()
    const [customModels, setCustomModels] = React.useState([])
    const [customModalOpen, setCustomModalOpen] = React.useState(false)
    const [customEditingId, setCustomEditingId] = React.useState(null)
    const [customForm, setCustomForm] = React.useState({
      name: '',
      baseUrl: '',
      modelId: '',
      apiKey: '',
      contextWindow: undefined,
      maxTokens: undefined,
    })
    const [ctxMode, setCtxMode] = React.useState('default')
    const [maxMode, setMaxMode] = React.useState('default')

    const loadCustomModels = React.useCallback(async () => {
      try {
        const res = asResult(await window.api.modelAuthListCustomModels())
        if (res.ok && Array.isArray(res.value.models)) setCustomModels(res.value.models)
        else setCustomModels([])
      } catch {
        /* ignore */
      }
    }, [])

    React.useEffect(() => {
      loadCustomModels()
    }, [])

    React.useEffect(() => {
      const unsubEvent = window.api.onModelAuthEvent((payload) => {
        const ev = payload || null
        if (ev && ev.type === 'custom_models_changed') loadCustomModels()
      })
      const unsubPlugins =
        typeof window.api.onPluginsChanged === 'function'
          ? window.api.onPluginsChanged(() => loadCustomModels())
          : undefined
      return () => {
        unsubEvent()
        unsubPlugins && unsubPlugins()
      }
    }, [])

    function openCustomAdd() {
      setCustomEditingId(null)
      setCustomForm({ name: '', baseUrl: '', modelId: '', apiKey: '', contextWindow: undefined, maxTokens: undefined })
      setCtxMode('default')
      setMaxMode('default')
      setCustomModalOpen(true)
    }

    function openCustomEdit(m) {
      setCustomEditingId(m.id)
      setCtxMode(m.contextWindow != null ? 'custom' : 'default')
      setMaxMode(m.maxTokens != null ? 'custom' : 'default')
      setCustomForm({ name: m.name, baseUrl: m.baseUrl, modelId: m.modelId, apiKey: '', contextWindow: m.contextWindow, maxTokens: m.maxTokens })
      setCustomModalOpen(true)
    }

    async function handleCustomSave() {
      const { name, baseUrl, modelId, apiKey } = customForm
      if (!name.trim() || !baseUrl.trim() || !modelId.trim()) return
      try {
        const url = new URL(baseUrl)
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
          msg.error(T('settings.model.custom.invalidUrl'))
          return
        }
      } catch {
        msg.error(T('settings.model.custom.invalidUrl'))
        return
      }
      const input = {
        name: name.trim(),
        baseUrl: baseUrl.trim(),
        modelId: modelId.trim(),
        contextWindow: ctxMode === 'custom' ? customForm.contextWindow : undefined,
        maxTokens: maxMode === 'custom' ? customForm.maxTokens : undefined,
      }
      if (customEditingId) input.id = customEditingId
      if (apiKey.trim()) input.apiKey = apiKey.trim()

      const res = asResult(await window.api.modelAuthUpsertCustomModel(input))
      if (res.ok) {
        msg.success(T('settings.model.custom.saveOk'))
        setCustomModalOpen(false)
        await loadCustomModels()
      } else {
        const errText = res.message || ''
        msg.error(
          /already exists|name already/i.test(errText)
            ? T('settings.model.custom.duplicateName')
            : errText,
        )
      }
    }

    async function handleCustomRemove(id) {
      const res = asResult(await window.api.modelAuthRemoveCustomModel(id))
      if (res.ok) {
        msg.success(T('settings.model.custom.removeOk'))
        await loadCustomModels()
      } else {
        msg.error(res.message)
      }
    }

    function field(labelKey, child) {
      return h(
        'div',
        { style: { marginBottom: 12 } },
        h('div', { style: { marginBottom: 4, fontSize: 13 } }, T(labelKey)),
        child,
      )
    }

    function modalContent() {
      return [
        field(
          'settings.model.custom.name',
          h(antd.Input, {
            value: customForm.name,
            onChange: (e) => setCustomForm(Object.assign({}, customForm, { name: e.target.value })),
            placeholder: 'My Model',
          }),
        ),
        field(
          'settings.model.custom.baseUrl',
          h(antd.Input, {
            value: customForm.baseUrl,
            onChange: (e) => setCustomForm(Object.assign({}, customForm, { baseUrl: e.target.value })),
            placeholder: 'https://api.openai.com/v1',
          }),
        ),
        field(
          'settings.model.custom.modelId',
          h(antd.Input, {
            value: customForm.modelId,
            onChange: (e) => setCustomForm(Object.assign({}, customForm, { modelId: e.target.value })),
            placeholder: 'gpt-4o',
          }),
        ),
        field(
          'settings.model.apiKey',
          h(antd.Input.Password, {
            value: customForm.apiKey,
            onChange: (e) => setCustomForm(Object.assign({}, customForm, { apiKey: e.target.value })),
            placeholder: customEditingId ? T('settings.model.apiKeyHint') : 'sk-…',
          }),
        ),
        field(
          'settings.model.custom.contextWindow',
          h(
            React.Fragment,
            null,
            h(antd.Segmented, {
              size: 'small',
              value: ctxMode,
              onChange: (val) => setCtxMode(val),
              options: [
                { label: T('settings.model.custom.modeDefault'), value: 'default' },
                { label: T('settings.model.custom.modeCustom'), value: 'custom' },
              ],
            }),
            ctxMode === 'custom'
              ? h(antd.InputNumber, {
                  min: 4096,
                  max: 1048576,
                  step: 1024,
                  value: customForm.contextWindow,
                  onChange: (v) => {
                    if (v == null) return
                    setCustomForm(Object.assign({}, customForm, { contextWindow: v }))
                  },
                  style: { width: '100%', marginTop: 8 },
                })
              : null,
          ),
        ),
        field(
          'settings.model.custom.maxTokens',
          h(
            React.Fragment,
            null,
            h(antd.Segmented, {
              size: 'small',
              value: maxMode,
              onChange: (val) => setMaxMode(val),
              options: [
                { label: T('settings.model.custom.modeDefault'), value: 'default' },
                { label: T('settings.model.custom.modeCustom'), value: 'custom' },
              ],
            }),
            maxMode === 'custom'
              ? h(antd.InputNumber, {
                  min: 512,
                  max: 262144,
                  step: 512,
                  value: customForm.maxTokens,
                  onChange: (v) => {
                    if (v == null) return
                    setCustomForm(Object.assign({}, customForm, { maxTokens: v }))
                  },
                  style: { width: '100%', marginTop: 8 },
                })
              : null,
          ),
        ),
      ]
    }

    const body = []
    if (customModels.length > 0) {
      body.push(
        h('div', { key: 'title', style: { marginBottom: 4, fontSize: 13, fontWeight: 500 } }, T('settings.model.custom')),
        h(
          antd.List,
          {
            key: 'list',
            size: 'small',
            dataSource: customModels,
            style: { marginBottom: 8 },
            renderItem: (m) =>
              h(
                antd.List.Item,
                {
                  actions: [
                    h(
                      antd.Tooltip,
                      { key: 'edit', title: T('settings.model.custom.edit') },
                      h(antd.Button, {
                        size: 'small',
                        type: 'text',
                        icon: h(EditIcon),
                        'aria-label': T('settings.model.custom.edit'),
                        onClick: () => openCustomEdit(m),
                      }),
                    ),
                    h(
                      antd.Popconfirm,
                      {
                        key: 'remove',
                        title: T('settings.model.custom.removeConfirm'),
                        onConfirm: () => handleCustomRemove(m.id),
                        okText: T('common.delete'),
                        cancelText: T('common.cancel'),
                      },
                      h(
                        antd.Tooltip,
                        { title: T('settings.model.custom.remove') },
                        h(antd.Button, {
                          size: 'small',
                          type: 'text',
                          danger: true,
                          icon: h(DeleteIcon),
                          'aria-label': T('settings.model.custom.remove'),
                        }),
                      ),
                    ),
                  ],
                },
                h(
                  antd.List.Item.Meta,
                  {
                    title: m.name,
                    description: h(
                      antd.Space,
                      { size: 4, wrap: true },
                      h('span', { style: { fontSize: 12, color: 'var(--ft-text-secondary)' } }, m.modelId),
                      h(
                        'span',
                        {
                          style: {
                            fontSize: 12,
                            color: 'var(--ft-text-secondary)',
                            maxWidth: 120,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          },
                        },
                        m.baseUrl,
                      ),
                      m.contextWindow != null
                        ? h(antd.Tag, null, Math.round(m.contextWindow / 1024) + 'k')
                        : h(antd.Tag, null, T('settings.model.custom.modeDefault')),
                      h(
                        antd.Tag,
                        { color: m.hasKey ? 'green' : 'default' },
                        T(m.hasKey ? 'settings.model.custom.hasKey' : 'settings.model.custom.noKey'),
                      ),
                    ),
                  },
                ),
              ),
          },
        ),
      )
    }
    body.push(
      h(
        antd.Button,
        { key: 'add', type: 'primary', onClick: openCustomAdd, style: { marginBottom: 16 } },
        T('settings.model.addModel'),
      ),
    )

    return h(
      'div',
      null,
      ...body,
      h(
        antd.Modal,
        {
          key: 'modal',
          open: customModalOpen,
          title: customEditingId ? T('settings.model.custom.edit') : T('settings.model.addModel'),
          onOk: () => {
            handleCustomSave()
          },
          onCancel: () => {
            setCustomModalOpen(false)
          },
          okText: T('common.save'),
          cancelText: T('common.cancel'),
          destroyOnClose: true,
          width: 560,
        },
        modalContent(),
      ),
    )
  }

  // plugin.config occupant for fatiao-models: renders the custom-models CRUD UI.
  // id must equal the pack slug so PluginConfigPage's filterId match resolves.
  return slots.register(
    {
      name: 'plugin.config',
      id: 'fatiao-models',
      order: 10,
      registrant: 'fatiao-models',
      priority: 50,
    },
    ModelsConfig,
  )
}
