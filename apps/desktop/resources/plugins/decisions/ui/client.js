// decisions/ui/client.js — config-page occupant for the decisions pack.
//
// No import/require/JSX: the host plugin UI loader evaluates this with React +
// antd as closure symbols and `ctx` = { slots, t, chrome, config, assets,
// fatiao, settings }. Live state comes from the backend through the generic
// plugins-cache channel: assets.readCache('status.json') / writeCache('control.json').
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

  const Panel = () => {
    const [status, setStatus] = React.useState(null)
    const [error, setError] = React.useState('')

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

    const engine = (status && status.engine) || (config && config.engine) || 'local'
    const cloud = engine === 'cloud'
    const phase = (status && status.phase) || 'idle'
    const busy = ['python-download', 'python-extract', 'python-verify', 'deps-install', 'model-download'].includes(phase)

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
      h(Title, { level: 5, style: { margin: 0 } }, t('plugin.decisions.engine')),
      h(Space, { size: 8, wrap: true },
        h(Tag, { color: cloud ? 'blue' : 'green' }, cloud ? t('plugin.decisions.engineCloud') : t('plugin.decisions.engineLocal')),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.decisions.engineHint')),
      ),
      cloud
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h(Text, { type: 'secondary' }, `${t('plugin.decisions.cloudEndpoint')}: ${(status && status.cloud && status.cloud.endpoint) || (config && config['cloud-base-url']) || '-'}`),
            h(Text, { type: 'secondary' }, `${t('plugin.decisions.cloudModel')}: ${(status && status.cloud && status.cloud.model) || (config && config['cloud-model']) || '-'}`),
            h(Text, { type: 'secondary' }, `${t('plugin.decisions.cloudKey')}: ${(status && status.cloud && status.cloud.keyConfigured) ? t('plugin.decisions.cloudKeySet') : t('plugin.decisions.cloudKeyMissing')}`),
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
            h(Space, { size: 8, wrap: true },
              h(Button, { size: 'small', onClick: () => send('install'), disabled: busy }, t('plugin.decisions.install')),
              h(Button, { size: 'small', onClick: () => send('check') }, t('plugin.decisions.check')),
              h(Button, { size: 'small', onClick: () => send('restart') }, t('plugin.decisions.restart')),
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
