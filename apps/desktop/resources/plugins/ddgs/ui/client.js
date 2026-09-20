// ddgs/ui/client.js — config-page occupant for the ddgs pack.
//
// No import/require/JSX: this file is evaluated by the host plugin UI loader
// with React + antd injected as closure symbols and `ctx` = { slots, t,
// chrome, config, assets, fatiao, settings }. It talks to the pack backend
// through the generic plugins-cache channel (no per-plugin IPC exists):
//   assets.readCache('status.json')  → backend-written runtime state
//   assets.writeCache('control.json', action) → backend poll handles it
return (ctx) => {
  const { slots, t, assets } = ctx
  const h = React.createElement
  const Typography = antd.Typography || {}
  const Text = Typography.Text || 'span'
  const Title = Typography.Title || 'h5'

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
    const key = 'plugin.ddgs.phase.' + phase
    const out = t(key)
    return out && out !== key ? out : phase
  }

  const StatusPanel = () => {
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
        const bytes = new TextEncoder().encode(JSON.stringify({ action }))
        assets.writeCache('control.json', bytes)
      } catch (e) {
        setError(String((e && e.message) || e))
      }
    }

    const installed = !!(status && status.installed)
    const alive = !!(status && status.worker)
    const phase = (status && status.phase) || 'idle'
    const pct = status && typeof status.pct === 'number' ? status.pct : null

    const rows = [
      h('div', { key: 'runtime', style: { marginBottom: 2 } },
        h(Text, { type: 'secondary' }, t('plugin.ddgs.runtime') + ': '),
        h(Text, null, installed ? t('plugin.ddgs.installed') : t('plugin.ddgs.notInstalled'))),
      h('div', { key: 'worker', style: { marginBottom: 2 } },
        h(Text, { type: 'secondary' }, t('plugin.ddgs.worker') + ': '),
        h(Text, null, alive ? t('plugin.ddgs.up') : t('plugin.ddgs.down'))),
      h('div', { key: 'phase', style: { marginBottom: 6 } },
        h(Text, { type: 'secondary' }, phaseLabel(phase)),
        pct != null ? h(Text, { type: 'secondary' }, ' ' + pct + '%') : null,
        status && status.message && status.message !== phase ? h(Text, { type: 'secondary' }, ' · ' + status.message) : null),
    ]

    const buttons = [
      h(antd.Button, { key: 'install', size: 'small', type: installed ? 'default' : 'primary', onClick: () => send('install') }, t('plugin.ddgs.install')),
      h(antd.Button, { key: 'check', size: 'small', onClick: () => send('check') }, t('plugin.ddgs.check')),
      h(antd.Button, { key: 'restart', size: 'small', onClick: () => send('restart') }, t('plugin.ddgs.restart')),
      h(antd.Button, { key: 'stop', size: 'small', onClick: () => send('stop') }, t('plugin.ddgs.stop')),
    ]

    const children = [
      h(Title, { key: 'h', level: 5, style: { marginBottom: 4 } }, t('plugin.ddgs.title')),
      ...rows,
      h('div', { key: 'btns', style: { display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' } }, buttons),
      h('div', { key: 'hint', style: { marginBottom: 8 } }, h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.ddgs.firstUse'))),
      h('div', { key: 'engines', style: { marginBottom: 8 } },
        h(Text, { type: 'secondary', style: { fontSize: 12 } },
          t('plugin.ddgs.engines') + ': auto · duckduckgo · google · bing · brave · yandex · yahoo · mojeek · startpage · wikipedia')),
    ]
    if (status && status.error) {
      children.push(h('div', { key: 'err', style: { marginBottom: 8 } }, h(Text, { type: 'danger', style: { fontSize: 12 } }, String(status.error))))
    }
    if (error) {
      children.push(h('div', { key: 'uierr', style: { marginBottom: 8 } }, h(Text, { type: 'danger', style: { fontSize: 12 } }, error)))
    }
    if (status && status.log) {
      children.push(h('div', { key: 'loglabel' }, h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.ddgs.log'))))
      children.push(
        h('pre', {
          key: 'log',
          style: { maxHeight: 160, overflow: 'auto', fontSize: 11, margin: 0, whiteSpace: 'pre-wrap', opacity: 0.75 },
        }, String(status.log)),
      )
    }
    return h('div', null, children)
  }

  const disposers = [
    slots.register(
      { name: 'plugin.config', id: 'ddgs', order: 20, registrant: 'ddgs', priority: 50 },
      StatusPanel,
    ),
  ]

  return () => {
    for (const d of disposers) d()
  }
}
