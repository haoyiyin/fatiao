// decisions/ui/client.js — config-page occupant for the decisions pack.
//
// No import/require/JSX: the host plugin UI loader evaluates this with React +
// antd as closure symbols and `ctx` = { slots, t, chrome, config, assets,
// fatiao, settings }.
//
// Two channels are in play:
//   - settings: `config` (this pack's config.json) is read here and written with
//     window.api.pluginsSetConfig. Only keys declared in options.json are
//     accepted, and the host replaces the whole object, so every save sends the
//     full set (see persist()).
//   - live state: the backend publishes through the generic plugin cache —
//     assets.readCache('status.json') for progress, assets.writeCache('control.json')
//     for install/check/restart.
return (ctx) => {
  const { slots, t, assets, config } = ctx
  const h = React.createElement
  const Typography = antd.Typography || {}
  const Text = Typography.Text || 'span'
  const Title = Typography.Title || 'h5'
  const Space = antd.Space || 'span'
  const Button = antd.Button || 'button'
  const Alert = antd.Alert || 'div'
  const Progress = antd.Progress || 'div'
  const Tag = antd.Tag || 'span'
  const Radio = antd.Radio || {}
  const RadioGroup = (Radio && Radio.Group) || 'div'
  const RadioButton = (Radio && Radio.Button) || 'button'
  const Input = antd.Input || 'input'
  const PasswordInput = (antd.Input && antd.Input.Password) || Input
  const Select = antd.Select || 'select'
  const InputNumber = antd.InputNumber || 'input'

  // Options this panel does not edit but must not drop: setPluginConfig replaces
  // the whole config object, so they ride along on every save.
  const PASSTHROUGH = ['hf-endpoint', 'cloud-timeout-ms']
  // Languages the bundled presets exist in (empty = follow the interface).
  const PRESET_LANGS = ['zh', 'zh-hant', 'en', 'ja', 'ko', 'es', 'ru', 'vi', 'ar']
  // Mirrors the backend DEFAULTS: the cloud fields start pre-filled so switching
  // to cloud does not wipe them to empty strings.
  const DEFAULT_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions'
  const DEFAULT_MODEL = 'typesafe/jev-1.13'

  const decodeStatus = (res) => {
    try {
      if (!res || res.ok !== true || !res.value) return null
      const bytes = res.value
      const text = typeof TextDecoder !== 'undefined' ? new TextDecoder().decode(bytes) : ''
      return JSON.parse(text)
    } catch {
      return null
    }
  }

  const phaseLabel = (phase) => {
    if (!phase) return ''
    const key = 'plugin.decisions.phase.' + phase
    const out = t(key)
    return out && out !== key ? out : phase
  }

  const initialForm = () => {
    const cfg = config && typeof config === 'object' ? config : {}
    return {
      engine: String(cfg.engine || 'local').toLowerCase() === 'cloud' ? 'cloud' : 'local',
      endpoint: cfg['cloud-base-url'] || DEFAULT_ENDPOINT,
      model: cfg['cloud-model'] || DEFAULT_MODEL,
      key: cfg['cloud-api-key'] || '',
      provider: String(cfg.provider || 'cpu'),
      threads: cfg.threads === undefined ? '' : String(cfg.threads),
      calibration: String(cfg.calibration || 'fitted'),
      presetLang: cfg['preset-lang'] || '',
      gate: cfg.gate === undefined ? '' : String(cfg.gate),
    }
  }

  const Panel = () => {
    const [status, setStatus] = React.useState(null)
    const [error, setError] = React.useState('')
    const [form, setForm] = React.useState(initialForm)

    React.useEffect(() => {
      let alive = true
      const tick = async () => {
        try {
          const res = await assets.readCache('status.json')
          if (!alive) return
          const next = decodeStatus(res)
          if (next) setStatus(next)
        } catch (e) {
          if (alive) setError(String((e && e.message) || e))
        }
      }
      tick()
      const timer = setInterval(tick, 2000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [])

    const send = (action) => {
      try {
        assets.writeCache('control.json', new TextEncoder().encode(JSON.stringify({ action })))
      } catch (e) {
        setError(String((e && e.message) || e))
      }
    }

    // Persist the engine + cloud fields; empty endpoint/model fall back to the
    // backend defaults, an empty key clears it.
    const persist = (next) => {
      const cfg = config && typeof config === 'object' ? config : {}
      const payload = {}
      for (const k of PASSTHROUGH) if (cfg[k] !== undefined) payload[k] = cfg[k]
      payload.engine = next.engine
      const endpoint = String(next.endpoint || '').trim()
      if (endpoint) payload['cloud-base-url'] = endpoint
      const model = String(next.model || '').trim()
      if (model) payload['cloud-model'] = model
      payload['cloud-api-key'] = String(next.key || '')
      payload.provider = next.provider === 'coreml' ? 'coreml' : 'cpu'
      payload.calibration = next.calibration === 'raw' ? 'raw' : 'fitted'
      payload['preset-lang'] = String(next.presetLang || '').trim()
      // numbers: a blank field leaves the key out so the backend default applies
      const asNumber = (v) => {
        const n = Number(String(v ?? '').trim())
        return Number.isFinite(n) && String(v ?? '').trim() !== '' ? n : null
      }
      const threads = asNumber(next.threads)
      if (threads !== null && threads >= 0) payload.threads = Math.round(threads)
      const gate = asNumber(next.gate)
      if (gate !== null && gate >= 0 && gate <= 1) payload.gate = gate
      try {
        if (typeof window !== 'undefined' && window.api && typeof window.api.pluginsSetConfig === 'function') {
          void window.api.pluginsSetConfig({ pluginId: 'decisions', config: payload })
        } else {
          setError('pluginsSetConfig unavailable')
        }
      } catch (e) {
        setError(String((e && e.message) || e))
      }
    }

    const setAndPersist = (patch, save) => {
      const next = { ...form, ...patch }
      setForm(next)
      if (save) persist(next)
    }

    // The form is the source of truth for which branch renders. status.json is a
    // backend snapshot that only refreshes when the backend does work, so right
    // after a switch it still reports the previous engine — letting it win kept
    // the page on the old branch (reported: switching to cloud showed no cloud
    // fields until restart).
    const cloud = form.engine === 'cloud'
    const phase = (status && status.phase) || 'idle'
    const busy = ['python-download', 'python-extract', 'python-verify', 'deps-install', 'model-download'].includes(phase)
    const keyConfigured = !!(status && status.cloud && status.cloud.keyConfigured) || !!String(form.key || '').trim()
    // The payload (model + runtime) rides along with the content; until the sync
    // delivers it, offering "install" would quietly pull ~1 GB from the internet.
    const awaiting = !!(status && status.status === 'awaiting-content')

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
      h(Title, { level: 5, style: { margin: 0 } }, t('plugin.decisions.engine')),
      h(RadioGroup, {
        size: 'small',
        value: form.engine,
        onChange: (e) => setAndPersist({ engine: e.target.value }, true),
      },
        h(RadioButton, { value: 'local' }, t('plugin.decisions.engineLocal')),
        h(RadioButton, { value: 'cloud' }, t('plugin.decisions.engineCloud')),
      ),
      h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.engineHint')),
      cloud
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h(Input, {
              size: 'small',
              addonBefore: t('plugin.decisions.cloudEndpoint'),
              placeholder: 'https://openrouter.ai/api/alpha/decisions',
              value: form.endpoint,
              onChange: (e) => setForm({ ...form, endpoint: e.target.value }),
              // read the value from the event: the render-scope `form` is one
              // keystroke behind at blur time
              onBlur: (e) => persist({ ...form, endpoint: e.target.value }),
            }),
            h(Input, {
              size: 'small',
              addonBefore: t('plugin.decisions.cloudModel'),
              placeholder: 'typesafe/jev-1.13',
              value: form.model,
              onChange: (e) => setForm({ ...form, model: e.target.value }),
              // read the value from the event: the render-scope `form` is one
              // keystroke behind at blur time
              onBlur: (e) => persist({ ...form, model: e.target.value }),
            }),
            h(PasswordInput, {
              size: 'small',
              addonBefore: t('plugin.decisions.cloudKey'),
              placeholder: 'sk-...',
              value: form.key,
              onChange: (e) => setForm({ ...form, key: e.target.value }),
              // read the value from the event: the render-scope `form` is one
              // keystroke behind at blur time
              onBlur: (e) => persist({ ...form, key: e.target.value }),
            }),
            h(Space, { size: 8, wrap: true },
              h(Tag, { color: keyConfigured ? 'green' : 'red' }, keyConfigured ? t('plugin.decisions.cloudKeySet') : t('plugin.decisions.cloudKeyMissing')),
            ),
            h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.cloudNote')),
          )
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h(Space, { size: 8, wrap: true },
              h(Tag, { color: status && status.runtime ? 'green' : 'default' }, t('plugin.decisions.python')),
              h(Tag, { color: status && status.model ? 'green' : 'default' }, t('plugin.decisions.model')),
              h(Tag, { color: status && status.worker ? 'green' : 'default' }, t('plugin.decisions.worker')),
              h(Tag, null, phaseLabel(phase)),
            ),
            busy && status && status.pct != null ? h(Progress, { percent: status.pct, size: 'small' }) : null,
            awaiting
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                  h(Alert, { type: 'warning', showIcon: true, message: t('plugin.decisions.awaitBody') }),
                  h(Space, { size: 8, wrap: true },
                    h(Button, { size: 'small', onClick: () => send('install-force') }, t('plugin.decisions.forceInstall')),
                  ),
                )
              : h(Space, { size: 8, wrap: true },
                  h(Button, { size: 'small', onClick: () => send('install'), disabled: busy }, t('plugin.decisions.install')),
                  h(Button, { size: 'small', onClick: () => send('check') }, t('plugin.decisions.check')),
                  h(Button, { size: 'small', onClick: () => send('restart') }, t('plugin.decisions.restart')),
                ),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h(Space, { size: 8, wrap: true },
                h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.provider')),
                h(Select, {
                  size: 'small',
                  style: { minWidth: 150 },
                  value: form.provider,
                  options: [
                    { value: 'cpu', label: t('plugin.decisions.providerCpu') },
                    { value: 'coreml', label: t('plugin.decisions.providerCoreml') },
                  ],
                  onChange: (v) => setAndPersist({ provider: v }, true),
                }),
                h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.calibration')),
                h(Select, {
                  size: 'small',
                  style: { minWidth: 190 },
                  value: form.calibration,
                  options: [
                    { value: 'fitted', label: t('plugin.decisions.calibrationFitted') },
                    { value: 'raw', label: t('plugin.decisions.calibrationRaw') },
                  ],
                  onChange: (v) => setAndPersist({ calibration: v }, true),
                }),
                h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.presetLang')),
                h(Select, {
                  size: 'small',
                  style: { minWidth: 170 },
                  value: form.presetLang,
                  options: [{ value: '', label: t('plugin.decisions.presetLangFollow') }].concat(
                    PRESET_LANGS.map((code) => ({ value: code, label: code })),
                  ),
                  onChange: (v) => setAndPersist({ presetLang: v }, true),
                }),
              ),
              h(Space, { size: 8, wrap: true },
                h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.threads')),
                h(InputNumber, {
                  size: 'small',
                  style: { width: 90 },
                  min: 0,
                  max: 64,
                  placeholder: t('plugin.decisions.threadsAuto'),
                  value: form.threads,
                  onChange: (v) => setForm({ ...form, threads: v === null || v === undefined ? '' : String(v) }),
                  onBlur: (e) => persist({ ...form, threads: e.target.value }),
                }),
                h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.gate')),
                h(InputNumber, {
                  size: 'small',
                  style: { width: 100 },
                  min: 0,
                  max: 1,
                  step: 0.05,
                  placeholder: '0',
                  value: form.gate,
                  onChange: (v) => setForm({ ...form, gate: v === null || v === undefined ? '' : String(v) }),
                  onBlur: (e) => persist({ ...form, gate: e.target.value }),
                }),
                h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.gateHint')),
              ),
              h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.localNote')),
            ),
            h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.hint')),
          ),
      status && status.message && !cloud ? h(Text, { type: 'secondary' }, status.message) : null,
      status && status.error ? h(Alert, { type: 'error', showIcon: true, message: status.error }) : null,
      status && status.log && !cloud
        ? h('pre', { style: { maxHeight: 120, overflow: 'auto', fontSize: 11, margin: 0 } }, status.log)
        : null,
      error ? h(Alert, { type: 'warning', showIcon: true, message: error }) : null,
    )
  }

  const dispose = slots.register(
    {
      name: 'plugin.config',
      id: 'decisions',
      order: 10,
      registrant: 'decisions',
      priority: 50,
    },
    Panel,
  )
  return () => {
    try {
      if (typeof dispose === 'function') dispose()
    } catch (e) {
      /* ignore */
    }
  }
}
