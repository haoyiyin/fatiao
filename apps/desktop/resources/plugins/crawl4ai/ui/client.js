// crawl4ai/ui/client.js — config-page occupant for the crawl4ai pack.
//
// No import/require/JSX: evaluated by the host plugin UI loader with React +
// antd as closure symbols and `ctx` = { slots, t, chrome, config, assets,
// fatiao, settings }. Talks to the pack backend through the generic
// plugins-cache channel:
//   assets.readCache('status.json')          → backend-written runtime state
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
    const key = 'plugin.crawl4ai.phase.' + phase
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
        assets.writeCache('control.json', new TextEncoder().encode(JSON.stringify({ action })))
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
        h(Text, { type: 'secondary' }, t('plugin.crawl4ai.runtime') + ': '),
        h(Text, null, installed ? t('plugin.crawl4ai.installed') : t('plugin.crawl4ai.notInstalled'))),
      h('div', { key: 'worker', style: { marginBottom: 2 } },
        h(Text, { type: 'secondary' }, t('plugin.crawl4ai.worker') + ': '),
        h(Text, null, alive ? t('plugin.crawl4ai.up') : t('plugin.crawl4ai.down'))),
      h('div', { key: 'phase', style: { marginBottom: 6 } },
        h(Text, { type: 'secondary' }, phaseLabel(phase)),
        pct != null ? h(Text, { type: 'secondary' }, ' ' + pct + '%') : null,
        status && status.message && status.message !== phase ? h(Text, { type: 'secondary' }, ' · ' + status.message) : null),
    ]

    const buttons = [
      h(antd.Button, { key: 'install', size: 'small', type: installed ? 'default' : 'primary', onClick: () => send('install') }, t('plugin.crawl4ai.install')),
      h(antd.Button, { key: 'browsers', size: 'small', onClick: () => send('install-browsers') }, t('plugin.crawl4ai.installBrowsers')),
      h(antd.Button, { key: 'check', size: 'small', onClick: () => send('check') }, t('plugin.crawl4ai.check')),
      h(antd.Button, { key: 'restart', size: 'small', onClick: () => send('restart') }, t('plugin.crawl4ai.restart')),
      h(antd.Button, { key: 'stop', size: 'small', onClick: () => send('stop') }, t('plugin.crawl4ai.stop')),
    ]

    const children = [
      h(Title, { key: 'h', level: 5, style: { marginBottom: 4 } }, t('plugin.crawl4ai.title')),
      ...rows,
      h('div', { key: 'btns', style: { display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' } }, buttons),
      h('div', { key: 'hint', style: { marginBottom: 4 } }, h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.crawl4ai.firstUse'))),
      h('div', { key: 'bhint', style: { marginBottom: 8 } }, h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.crawl4ai.browserHint'))),
    ]
    if (status && status.error) {
      children.push(h('div', { key: 'err', style: { marginBottom: 8 } }, h(Text, { type: 'danger', style: { fontSize: 12 } }, String(status.error))))
    }
    if (error) {
      children.push(h('div', { key: 'uierr', style: { marginBottom: 8 } }, h(Text, { type: 'danger', style: { fontSize: 12 } }, error)))
    }
    if (status && status.log) {
      children.push(h('div', { key: 'loglabel' }, h(Text, { type: 'secondary', style: { fontSize: 12 } }, t('plugin.crawl4ai.log'))))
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
      { name: 'plugin.config', id: 'crawl4ai', order: 20, registrant: 'crawl4ai', priority: 50 },
      StatusPanel,
    ),
  ]

  return () => {
    for (const d of disposers) d()
  }
}
