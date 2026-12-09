
// Generated from apps/desktop/resources/plugins/provider-azure/ui/client.js via python3 script.
// Byte-faithful template: zero manual retyping.
// __PROVIDER_SLUG__ and __HAS_ENDPOINT_OPTION__ are replaced at runtime.
export const STANDARD_PROVIDER_CLIENT_TEMPLATE: string = `// provider-azure pack — the provider card (plugin.config seat).
//
// Copied from the reference pack (provider-openai). Two things differ, both
// forced by this provider's data rather than by taste:
//
//   API-key pack (provider.json \`auth:\"config-key\"\`) → key field + 保存/清除
//   OAuth pack   (provider.json \`oauth:<builtin id>\`) → 登录/退出 + device code
//
//   1. \`SLUG\` below (one line, same as every other pack).
//   2. the ENDPOINT block: this pack's baseUrl is \`{{config.endpoint}}\`, and
//      PluginConfigPage hides the generic option form as soon as a pack
//      registers a \`plugin.config\` seat — so the endpoint would have no UI at
//      all. The card renders it and writes it through the same
//      \`plugins:setConfig\` IPC that form uses.
//
// No import / require / JSX: a dynamic client half is evaluated with
// \`new Function('React','antd', source)\`, so React and antd arrive as closure
// symbols and \`ctx\` supplies t / host / slots.
//
// Copy is re-read at render time (\`T()\` calls ctx.t on every render) so a locale
// switch repaints the card instead of freezing the mount-time language.
return (ctx) => {
  const { slots, t, host } = ctx
  const h = React.createElement
  const api = (typeof window !== 'undefined' && window.api) || {}

  // ── ONE line of data per copied pack ──
  const SLUG = '__PROVIDER_SLUG__'
  /** This pack's baseUrl is \`{{config.endpoint}}\`, so the card owns an endpoint field. */
  const HAS_ENDPOINT_OPTION = __HAS_ENDPOINT_OPTION__

  const T = (key, vars) => t('plugin.' + SLUG + '.' + key, vars)
  const ROOT_STYLE = { height: '100%', boxSizing: 'border-box', overflowY: 'auto', padding: 24 }

  // ── inline SVG icons (an icon library cannot be imported here) ──
  const CheckIcon = (props) =>
    h(
      'svg',
      Object.assign({ viewBox: '0 0 1024 1024', fill: 'currentColor', width: 14, height: 14, 'aria-hidden': true }, props),
      h('path', {
        d: 'M912 190h-69.9c-9.8 0-19.1 4.5-25.1 12.2L404.7 724.5 207 474a32 32 0 0 0-25.1-12.2H112c-6.7 0-10.4 7.7-6.3 12.9l273.9 347c12.8 16.2 37.4 16.2 50.3 0l488.4-618.9c4.1-5.1.4-12.8-6.3-12.8z',
      }),
    )
  const AlertIcon = (props) =>
    h(
      'svg',
      Object.assign({ viewBox: '0 0 1024 1024', fill: 'currentColor', width: 14, height: 14, 'aria-hidden': true }, props),
      h('path', {
        d: 'M512 64C264.6 64 64 264.6 64 512s200.6 448 448 448 448-200.6 448-448S759.4 64 512 64zm-32 232c0-4.4 3.6-8 8-8h48c4.4 0 8 3.6 8 8v272c0 4.4-3.6 8-8 8h-48c-4.4 0-8-3.6-8-8V296zm32 440a48.01 48.01 0 0 1 0-96 48.01 48.01 0 0 1 0 96z',
      }),
    )

  // ── pack-service RPC ──
  // \`ctx.host.call\` resolves the pack service's \`{ok,value}\` envelope's value and
  // THROWS on ok:false, so this normalizes both shapes into one envelope.
  function normalizeResult(raw) {
    if (raw && typeof raw === 'object' && raw.ok === false) {
      return { ok: false, message: raw.message ? String(raw.message) : 'failed' }
    }
    if (raw && typeof raw === 'object' && raw.ok === true && 'value' in raw) {
      return { ok: true, value: raw.value }
    }
    return { ok: true, value: raw }
  }

  async function callService(method, args) {
    try {
      return normalizeResult(await host.call(method, args))
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  // OAuth credentials are stored as type 'oauth', which the pack's own
  // \`providerKeyStatus\` service cannot see (it answers api-key presence only).
  // The host's secret-free status IPC still lists every configured provider, so
  // the card asks it once — no key ever crosses this boundary. null = unknown.
  async function oauthProviderConfigured(providerId) {
    if (typeof api.modelAuthStatus !== 'function') return null
    try {
      const res = await api.modelAuthStatus()
      const creds = res && res.ok === true && res.value ? res.value.credentials : null
      if (!Array.isArray(creds)) return null
      return creds.some((c) => c && c.providerId === providerId && c.configured !== false)
    } catch {
      return null
    }
  }

  // The endpoint lives in the pack's own \`config.json\` (\`endpoint\` option), which
  // is what \`{{config.endpoint}}\` interpolates from. Read/write through the same
  // plugin-config IPCs the generic form uses; the key never rides along (it lives
  // in the sealed host store, §3.4).
  async function readEndpoint(pluginId) {
    if (typeof api.pluginsGet !== 'function') return ''
    try {
      const res = await api.pluginsGet({ pluginId })
      const detail = res && res.ok === true ? res.value : null
      const cfg = detail && detail.config ? detail.config : null
      return cfg && typeof cfg.endpoint === 'string' ? cfg.endpoint : ''
    } catch {
      return ''
    }
  }

  async function writeEndpoint(pluginId, endpoint) {
    if (typeof api.pluginsSetConfig !== 'function') {
      return { ok: false, message: 'unsupported' }
    }
    try {
      const res = await api.pluginsSetConfig({ pluginId, config: { endpoint } })
      if (res && res.ok === false) {
        return { ok: false, message: res.message ? String(res.message) : 'failed' }
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  function openVerifyPage(uri) {
    if (!uri) return
    try {
      window.open(uri, '_blank', 'noopener,noreferrer')
    } catch {
      /* blocked by the window-open handler: the host already opened it once */
    }
  }

  // ── the card ──
  const ProviderCard = () => {
    const { message: msg } = antd.App.useApp()
    // null = still loading. Shape: { configured, hasKey, oauth, providerId }.
    const [status, setStatus] = React.useState(null)
    const [busy, setBusy] = React.useState('')
    const [keyValue, setKeyValue] = React.useState('')
    const [endpointValue, setEndpointValue] = React.useState('')
    const [endpointBusy, setEndpointBusy] = React.useState(false)
    const [deviceCode, setDeviceCode] = React.useState(null)
    const [prompt, setPrompt] = React.useState(null)
    const [promptValue, setPromptValue] = React.useState('')
    // \`modelAuth:*\` events are window-wide; only the card that started a login
    // may react to them (ref, so the once-registered listener sees the truth).
    const loggingInRef = React.useRef(false)

    const refresh = React.useCallback(async () => {
      const res = await callService('status')
      if (!res.ok || !res.value) return
      const next = Object.assign({}, res.value)
      if (next.oauth === true && next.configured !== true) {
        const seen = await oauthProviderConfigured(next.providerId)
        if (seen === true) next.configured = true
      }
      setStatus(next)
    }, [])

    const finishLogin = (succeeded, message) => {
      loggingInRef.current = false
      setBusy('')
      setDeviceCode(null)
      setPrompt(null)
      if (succeeded) {
        msg.success(T('loggedIn'))
        void refresh()
        return
      }
      if (message) msg.error(T('loginFailed', { message }))
      void refresh()
    }

    React.useEffect(() => {
      void refresh()
    }, [])

    // Show the endpoint the provider is currently built from.
    React.useEffect(() => {
      void (async () => {
        const current = await readEndpoint(SLUG)
        if (current) setEndpointValue(current)
      })()
    }, [])

    React.useEffect(() => {
      const onEvent = (payload) => {
        if (!loggingInRef.current) return
        const ev = payload || {}
        if (ev.type === 'device_code') {
          setDeviceCode({
            code: String(ev.userCode || ev.code || ''),
            uri: String(ev.verificationUri || ev.verificationUrl || ''),
          })
          return
        }
        if (ev.type === 'auth_url') {
          msg.info(T('loginOpened'))
          return
        }
        if (ev.type === 'login_done') {
          finishLogin(true, '')
          return
        }
        if (ev.type === 'error') {
          finishLogin(false, String(ev.message || ''))
          return
        }
        if (ev.type === 'info' && ev.message) msg.info(String(ev.message))
      }
      const onPromptIn = (payload) => {
        if (!loggingInRef.current) return
        const p = payload || {}
        if (!p.requestId || !p.type) return
        const options = Array.isArray(p.options)
          ? p.options.map((o) => ({
              value: String(o.id !== undefined ? o.id : o.value !== undefined ? o.value : ''),
              label: String(o.label !== undefined ? o.label : o.id !== undefined ? o.id : ''),
            }))
          : []
        setPromptValue(options.length > 0 ? options[0].value : '')
        setPrompt({
          requestId: String(p.requestId),
          type: String(p.type),
          message: p.message ? String(p.message) : '',
          placeholder: p.placeholder ? String(p.placeholder) : '',
          options,
        })
      }
      const offEvent = typeof api.onModelAuthEvent === 'function' ? api.onModelAuthEvent(onEvent) : null
      const offPrompt = typeof api.onModelAuthPrompt === 'function' ? api.onModelAuthPrompt(onPromptIn) : null
      return () => {
        if (typeof offEvent === 'function') offEvent()
        if (typeof offPrompt === 'function') offPrompt()
      }
    }, [])

    // \`modelAuth:prompt\` has no reply channel of its own in this build; the
    // answer rides on the host's answer IPC when it exists. Guarded so a host
    // without it degrades to Cancel (the login is cancellable either way).
    const answerPrompt = (requestId, value) => {
      const fn =
        typeof api.modelAuthAnswer === 'function'
          ? api.modelAuthAnswer
          : typeof api.providerOAuthAnswer === 'function'
            ? api.providerOAuthAnswer
            : null
      if (!fn) {
        msg.warning(T('promptUnavailable'))
        return Promise.resolve()
      }
      try {
        return Promise.resolve(fn(requestId, value)).catch(() => {})
      } catch {
        return Promise.resolve()
      }
    }

    const runLogin = async () => {
      loggingInRef.current = true
      setBusy('login')
      setDeviceCode(null)
      const res = await callService('login')
      loggingInRef.current = false
      setBusy('')
      setDeviceCode(null)
      setPrompt(null)
      if (!res.ok) {
        // Cancelling is a user decision, not a failure.
        if (/cancel/i.test(res.message || '')) {
          msg.info(T('cancelled'))
          void refresh()
          return
        }
        msg.error(T('loginFailed', { message: res.message || '' }))
        return
      }
      msg.success(T('loggedIn'))
      void refresh()
    }

    const runCancel = async () => {
      const res = await callService('cancelLogin')
      if (!res.ok) {
        msg.error(res.message)
        return
      }
      msg.info(T('cancelled'))
    }

    const runLogout = async () => {
      setBusy('logout')
      const res = await callService('logout')
      setBusy('')
      if (!res.ok) {
        msg.error(res.message)
        return
      }
      msg.success(T('loggedOut'))
      void refresh()
    }

    const runSaveEndpoint = async () => {
      const endpoint = endpointValue.trim()
      if (!endpoint) {
        msg.warning(T('endpointEmpty'))
        return
      }
      setEndpointBusy(true)
      const res = await writeEndpoint(SLUG, endpoint)
      setEndpointBusy(false)
      if (!res.ok) {
        msg.error(T('saveFailed', { message: res.message || '' }))
        return
      }
      msg.success(T('endpointSaved'))
      void refresh()
    }

    const runSave = async () => {
      if (!keyValue.trim()) {
        msg.warning(T('emptyKey'))
        return
      }
      setBusy('save')
      const res = await callService('saveKey', { apiKey: keyValue.trim() })
      setBusy('')
      if (!res.ok) {
        msg.error(T('saveFailed', { message: res.message || '' }))
        return
      }
      setKeyValue('')
      msg.success(T('saved'))
      void refresh()
    }

    const runClear = async () => {
      setBusy('clear')
      const res = await callService('clearKey')
      setBusy('')
      if (!res.ok) {
        msg.error(res.message)
        return
      }
      msg.success(T('cleared'))
      void refresh()
    }

    const configured = status !== null && status.configured === true
    const rows = []

    rows.push(
      h(
        'div',
        {
          key: 'status',
          style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 16, fontSize: 13 },
        },
        h(
          'span',
          { style: { display: 'inline-flex', color: configured ? '#16a34a' : 'var(--ft-text-muted, #888)' } },
          configured ? h(CheckIcon, null) : h(AlertIcon, null),
        ),
        h(
          'span',
          { style: { color: 'var(--ft-text-secondary, #666)' } },
          configured ? T('configured') : T('notConfigured'),
        ),
      ),
    )

    if (status !== null && HAS_ENDPOINT_OPTION) {
      // Azure needs the resource endpoint before ANY model can run: without it the
      // baseUrl template interpolates to '' and the provider has nowhere to send a
      // request. It also differs per resource, so it cannot ship inside the pack.
      rows.push(
        h(
          'div',
          { key: 'endpoint', style: { marginBottom: 16 } },
          h('div', { style: { marginBottom: 4, fontSize: 13 } }, T('endpointLabel')),
          h(antd.Input, {
            value: endpointValue,
            onChange: (e) => setEndpointValue(e.target.value),
            placeholder: T('endpointPlaceholder'),
            autoComplete: 'off',
            style: { maxWidth: 420 },
          }),
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 } },
            h(
              antd.Button,
              { type: 'primary', loading: endpointBusy, onClick: () => { void runSaveEndpoint() } },
              T('save'),
            ),
          ),
          h(
            'div',
            { style: { marginTop: 8, fontSize: 12, color: 'var(--ft-text-muted, #888)' } },
            h('div', null, T('endpointRequired')),
            h('div', null, T('deploymentName')),
          ),
        ),
      )
    }

    if (status !== null && status.oauth !== true) {
      // API-key pack: the key goes to the host's sealed store, never to config.json.
      rows.push(
        h(
          'div',
          { key: 'key', style: { marginBottom: 12 } },
          h('div', { style: { marginBottom: 4, fontSize: 13 } }, T('apiKeyLabel')),
          h(antd.Input.Password, {
            value: keyValue,
            onChange: (e) => setKeyValue(e.target.value),
            placeholder: T('apiKeyPlaceholder'),
            autoComplete: 'off',
            style: { maxWidth: 420 },
          }),
        ),
      )
      rows.push(
        h(
          'div',
          { key: 'actions', style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 } },
          h(
            antd.Button,
            { type: 'primary', loading: busy === 'save', onClick: () => { void runSave() } },
            T('save'),
          ),
          h(
            antd.Popconfirm,
            {
              title: T('clearConfirm'),
              okText: T('clear'),
              cancelText: T('cancel'),
              onConfirm: () => { void runClear() },
            },
            h(antd.Button, { danger: true, loading: busy === 'clear' }, T('clear')),
          ),
        ),
      )
      rows.push(
        h(
          'div',
          { key: 'hint', style: { fontSize: 12, color: 'var(--ft-text-muted, #888)' } },
          T('hintSealed'),
        ),
      )
    } else if (status !== null) {
      // OAuth pack: login / logout, plus the device code once the flow emits it.
      rows.push(
        h(
          'div',
          { key: 'actions', style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 } },
          busy === 'login'
            ? h(antd.Button, { onClick: () => { void runCancel() } }, T('cancelLogin'))
            : configured
              ? h(
                  antd.Button,
                  { danger: true, loading: busy === 'logout', onClick: () => { void runLogout() } },
                  T('logout'),
                )
              : h(
                  antd.Button,
                  { type: 'primary', onClick: () => { void runLogin() } },
                  T('login'),
                ),
          busy === 'login'
            ? h(
                'span',
                { style: { fontSize: 12, color: 'var(--ft-text-muted, #888)' } },
                T('loggingIn'),
              )
            : null,
        ),
      )
      if (deviceCode !== null) {
        rows.push(
          h(
            'div',
            {
              key: 'device',
              style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8, fontSize: 13 },
            },
            h(
              'code',
              { style: { fontSize: 15, fontWeight: 600, letterSpacing: 1 } },
              T('deviceCode', { code: deviceCode.code }),
            ),
            deviceCode.uri
              ? h(
                  antd.Button,
                  { size: 'small', type: 'link', onClick: () => openVerifyPage(deviceCode.uri) },
                  T('openVerify'),
                )
              : null,
          ),
        )
      }
      rows.push(
        h(
          'div',
          { key: 'hint', style: { fontSize: 12, color: 'var(--ft-text-muted, #888)' } },
          T('hintOAuth'),
        ),
      )
    }

    // Host-driven prompts: \`select\` becomes a Select, everything else a text
    // input (the two flows in this round ask for a login method and a callback
    // URL / authorization code).
    rows.push(
      h(
        antd.Modal,
        {
          key: 'prompt',
          open: prompt !== null,
          title: T('promptTitle'),
          okText: T('confirm'),
          cancelText: T('cancel'),
          destroyOnClose: true,
          onOk: () => {
            const p = prompt
            setPrompt(null)
            if (p) void answerPrompt(p.requestId, promptValue)
          },
          onCancel: () => {
            const p = prompt
            setPrompt(null)
            if (p) void answerPrompt(p.requestId, '')
          },
        },
        prompt === null
          ? null
          : h('div', { style: { marginBottom: 12, fontSize: 13 } }, prompt.message || T('promptTitle')),
        prompt === null
          ? null
          : prompt.type === 'select'
            ? h(antd.Select, {
                style: { width: '100%' },
                value: promptValue,
                onChange: (v) => setPromptValue(String(v)),
                options: prompt.options,
              })
            : h(antd.Input, {
                value: promptValue,
                onChange: (e) => setPromptValue(e.target.value),
                placeholder: prompt.placeholder || T('promptPlaceholder'),
              }),
      ),
    )

    return h('div', { style: ROOT_STYLE }, ...rows)
  }

  // One seat, one component. The id must equal the pack slug: the Plugins page
  // resolves this pack's own config card by slug (PluginConfigPage filterId).
  return slots.register(
    { name: 'plugin.config', id: SLUG, order: 10, registrant: SLUG, priority: 50 },
    ProviderCard,
  )
}`

export function renderStandardProviderClientJs(slug: string, hasEndpointOption: boolean): string {
  return STANDARD_PROVIDER_CLIENT_TEMPLATE
    .replace(/const SLUG = '__PROVIDER_SLUG__'/g, `const SLUG = ${JSON.stringify(slug)}`)
    .replace(/const HAS_ENDPOINT_OPTION = __HAS_ENDPOINT_OPTION__/g, `const HAS_ENDPOINT_OPTION = ${hasEndpointOption ? 'true' : 'false'}`)
}
