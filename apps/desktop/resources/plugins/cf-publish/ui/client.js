// cf-publish/ui/client.js — config-page occupant for the cf-publish pack.
//
// No import/require/JSX: the host plugin UI loader evaluates this string with
// React + antd as closure symbols and `ctx` = { slots, t, chrome, config, assets,
// fatiao, settings, net, host }. The backend is reached through the generic
// plugins:call channel (`ctx.host.call(method, args)` → registerService).
//
// The panel is built for a non-technical user: it scans the local machine first
// and offers what it finds as buttons, so "publish my thing" never starts with
// "which port is it on?".
return (ctx) => {
  const { slots, t, host } = ctx
  const h = React.createElement
  const Typography = antd.Typography || {}
  const Text = Typography.Text || 'span'
  const Title = Typography.Title || 'h5'
  const Paragraph = Typography.Paragraph || 'p'
  const Space = antd.Space || 'div'
  const Button = antd.Button || 'button'
  const Input = antd.Input || 'input'
  const Tag = antd.Tag || 'span'
  const Alert = antd.Alert || 'div'
  const Card = antd.Card || 'div'

  const STATUS_COLOR = { running: 'green', dialing: 'gold', starting: 'blue', failed: 'red', stopped: 'default' }

  // plugins:call resolves the raw value; the author-time dry-run stub resolves a
  // {ok, value} envelope. Tolerate both so the panel never lies about state.
  const unwrap = (res) => {
    if (res && typeof res === 'object' && res.ok === true && 'value' in res) return res.value
    return res
  }

  const call = async (method, args) => {
    try {
      return unwrap(await host.call(method, args))
    } catch (err) {
      return { status: 'failed', error: (err && err.message) || String(err), log: [] }
    }
  }

  const copyText = async (text) => {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch (err) {
      return false
    }
  }

  function ServiceRow({ item, disabled, onPick }) {
    const label = item && item.suggestedName ? item.suggestedName : `:${item && item.port}`
    return h(
      Space,
      { size: 8, wrap: true, style: { marginBottom: 6 } },
      h(Text, { strong: true }, label),
      h(Tag, null, `:${item && item.port}`),
      item && item.risky ? h(Tag, { color: 'warning' }, '⚠️') : null,
      h(Button, { size: 'small', type: 'primary', disabled: !!disabled, onClick: () => onPick(item) }, t('plugin.cf-publish.useService')),
    )
  }

  function Panel() {
    const [state, setState] = React.useState(null)
    const [target, setTarget] = React.useState('3000')
    const [busy, setBusy] = React.useState(false)
    const [note, setNote] = React.useState(null)
    const [copied, setCopied] = React.useState(false)
    const [scan, setScan] = React.useState(null)
    const [scanning, setScanning] = React.useState(false)

    const refresh = React.useCallback(async () => {
      const next = await call('cfPublishStatus')
      if (next && typeof next === 'object') {
        setState(next)
        if (next.lastTarget && !next.url) setTarget((cur) => (cur === '3000' ? String(next.lastTarget) : cur))
      }
      return next
    }, [])

    const runScan = React.useCallback(async () => {
      setScanning(true)
      const res = await call('cfPublishDetect')
      setScanning(false)
      if (res && Array.isArray(res.services)) setScan(res)
      return res
    }, [])

    React.useEffect(() => {
      let alive = true
      refresh().then((next) => {
        if (!alive) return
        const opts = (next && next.options) || {}
        if (!next || !next.url) {
          if (opts.autoDetect !== false) runScan()
        }
      })
      // 2s keeps the panel honest while cloudflared is still dialling; the
      // backend stops polling by itself once running.
      const timer = setInterval(() => {
        if (alive) refresh()
      }, 2000)
      return () => {
        alive = false
        clearInterval(timer)
      }
    }, [])

    const publish = async (value) => {
      const v = String(value || '').trim()
      if (!v) {
        setNote({ type: 'warning', text: t('plugin.cf-publish.needTarget') })
        return
      }
      setBusy(true)
      setNote({ type: 'info', text: t('plugin.cf-publish.connecting') })
      const res = await call('cfPublishStart', { target: v })
      setBusy(false)
      setState(res && typeof res === 'object' && res.status ? res : null)
      if (res && res.url && res.ready) {
        const opts = res.options || {}
        const didCopy = opts.autoCopyLink === false ? false : await copyText(res.url)
        if (didCopy) setCopied(true)
        setNote({
          type: didCopy ? 'success' : 'warning',
          text: didCopy ? t('plugin.cf-publish.autoCopied') : t('plugin.cf-publish.ready'),
        })
      } else if (res && res.url) {
        setNote({ type: 'warning', text: res.warning || t('plugin.cf-publish.dialing') })
      } else {
        setNote({ type: 'error', text: (res && res.error) || t('plugin.cf-publish.failed') })
      }
    }

    const onPublish = () => publish(target)

    const onPickService = (item) => {
      if (!item) return
      setTarget(String(item.port))
      publish(String(item.port))
    }

    const onStop = async () => {
      setBusy(true)
      const res = await call('cfPublishStop')
      setBusy(false)
      setState(res && typeof res === 'object' && res.status ? res : null)
      setNote({ type: 'info', text: t('plugin.cf-publish.stoppedNote') })
    }

    const onCopy = async () => {
      const url = state && state.url
      if (!url) return
      if (await copyText(url)) {
        setCopied(true)
        setNote({ type: 'success', text: t('plugin.cf-publish.copied') })
      } else {
        setNote({ type: 'warning', text: url })
      }
    }

    const status = (state && state.status) || 'stopped'
    const url = state && state.url
    const services = (scan && scan.services) || []
    const children = []

    children.push(h(Title, { key: 'title', level: 5, style: { marginTop: 0, marginBottom: 4 } }, t('plugin.cf-publish.title')))
    children.push(h(Paragraph, { key: 'sub', type: 'secondary', style: { marginBottom: 12 } }, t('plugin.cf-publish.subtitle')))

    children.push(
      h(
        Space,
        { key: 'status', size: 8, wrap: true, style: { marginBottom: 12 } },
        h(Tag, { color: STATUS_COLOR[status] || 'default' }, t('plugin.cf-publish.status.' + status)),
        url ? h(Text, { strong: true, style: { wordBreak: 'break-all' } }, url) : null,
      ),
    )

    if (url) {
      children.push(
        h(
          Space,
          { key: 'actions-live', size: 8, wrap: true, style: { marginBottom: 12 } },
          h(Button, { type: 'primary', onClick: onCopy }, copied ? t('plugin.cf-publish.copied') : t('plugin.cf-publish.copy')),
          h(
            Button,
            {
              onClick: () => {
                try {
                  window.open(url, '_blank', 'noopener')
                } catch (err) {
                  setNote({ type: 'warning', text: url })
                }
              },
            },
            t('plugin.cf-publish.open'),
          ),
          h(Button, { danger: true, loading: busy, onClick: onStop }, t('plugin.cf-publish.stop')),
        ),
      )
    }

    if (!url) {
      // 1) what is running right now — one click per service
      children.push(
        h(
          Space,
          { key: 'scan-head', size: 8, style: { marginBottom: 6 } },
          h(Text, { strong: true }, t('plugin.cf-publish.detectedTitle')),
          h(Button, { size: 'small', loading: scanning, onClick: runScan }, t('plugin.cf-publish.rescan')),
        ),
      )
      if (scanning) {
        children.push(h(Paragraph, { key: 'scanning', type: 'secondary' }, t('plugin.cf-publish.scanning')))
      } else if (services.length) {
        for (let i = 0; i < services.length; i++) {
          children.push(h(ServiceRow, { key: `svc-${i}`, item: services[i], disabled: busy, onPick: onPickService }))
        }
        if (services.some((s) => s && s.risky)) {
          children.push(h(Paragraph, { key: 'risky', type: 'secondary' }, t('plugin.cf-publish.riskyHint')))
        }
      } else {
        children.push(h(Paragraph, { key: 'none', type: 'secondary' }, t('plugin.cf-publish.scanNone')))
      }

      // 2) or say the port yourself
      children.push(
        h(
          Space,
          { key: 'actions-idle', size: 8, wrap: true, style: { marginTop: 10, marginBottom: 12 } },
          h(Input, {
            value: target,
            disabled: busy,
            style: { width: 200 },
            placeholder: t('plugin.cf-publish.targetPlaceholder'),
            onChange: (e) => setTarget(e && e.target ? e.target.value : ''),
          }),
          h(Button, { type: 'primary', loading: busy, onClick: onPublish }, t('plugin.cf-publish.publish')),
          h(Button, { onClick: refresh, disabled: busy }, t('plugin.cf-publish.refresh')),
        ),
      )
    }

    if (note && note.text) {
      children.push(h(Alert, { key: 'note', type: note.type || 'info', showIcon: true, message: note.text, style: { marginBottom: 12 } }))
    }

    children.push(
      h(Alert, {
        key: 'limits',
        type: 'warning',
        showIcon: true,
        message: t('plugin.cf-publish.limitsTitle'),
        description: t('plugin.cf-publish.limitsBody'),
        style: { marginBottom: 12 },
      }),
    )
    children.push(h(Paragraph, { key: 'opts', type: 'secondary', style: { marginBottom: 12 } }, t('plugin.cf-publish.optionsHint')))

    const log = (state && state.log) || []
    if (log.length) {
      children.push(
        h(
          'pre',
          { key: 'log', style: { maxHeight: 160, overflow: 'auto', fontSize: 11, margin: 0, whiteSpace: 'pre-wrap', opacity: 0.75 } },
          log.join('\n'),
        ),
      )
    }

    return h(Card, { size: 'small' }, h('div', null, children))
  }

  const disposers = [
    slots.register({ name: 'plugin.config', id: 'cf-publish', order: 30, registrant: 'cf-publish', priority: 50 }, Panel),
  ]

  return () => {
    for (const d of disposers) d()
  }
}
