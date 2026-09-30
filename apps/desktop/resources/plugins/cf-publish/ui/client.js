// cf-publish/ui/client.js — config-page occupant for the cf-publish pack.
//
// No import/require/JSX: the host plugin UI loader evaluates this string with
// React + antd as closure symbols and `ctx` = { slots, t, chrome, config, assets,
// fatiao, settings, net, host }. The backend is reached through the generic
// plugins:call channel (`ctx.host.call(method, args)` → registerService).
//
// The panel asks for the address the user wants to publish (a local port, an
// IP:port, or a full URL) and never scans the machine: which service goes public
// is the user's call, not a guess from a list of listening ports.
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

  function Panel() {
    const [state, setState] = React.useState(null)
    const [target, setTarget] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [note, setNote] = React.useState(null)
    const [copiedId, setCopiedId] = React.useState(null)

    const refresh = React.useCallback(async () => {
      const next = await call('cfPublishStatus')
      if (next && typeof next === 'object') {
        setState(next)
        // Prefill from the newest remembered address (or the configured default port
        // while nothing has been published yet) so a repeat publish is one click;
        // anything else is typed by the user.
        const remembered = Array.isArray(next.lastTargets) ? next.lastTargets[0] : ''
        const fallback = next.options && next.options.defaultPort ? String(next.options.defaultPort) : ''
        const prefill = remembered ? String(remembered) : fallback
        if (prefill) setTarget((cur) => (cur ? cur : prefill))
      }
      return next
    }, [])

    React.useEffect(() => {
      let alive = true
      refresh()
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
      const next = await refresh()
      setTarget('')
      if (res && res.url && res.ready) {
        const opts = (res.options || (next && next.options) || {})
        const didCopy = opts.autoCopyLink === false ? false : await copyText(res.url)
        if (didCopy) setCopiedId(res.id)
        setNote({
          type: didCopy ? 'success' : 'warning',
          text: res.already
            ? t('plugin.cf-publish.alreadyNote')
            : didCopy
              ? t('plugin.cf-publish.autoCopied')
              : t('plugin.cf-publish.ready'),
        })
      } else if (res && res.url) {
        setNote({ type: 'warning', text: res.warning || t('plugin.cf-publish.dialing') })
      } else {
        setNote({ type: 'error', text: (res && res.error) || t('plugin.cf-publish.failed') })
      }
    }

    const onPublish = () => publish(target)

    const onStop = async (tunnel) => {
      setBusy(true)
      const res = await call('cfPublishStop', tunnel && tunnel.id ? { target: tunnel.id } : {})
      setBusy(false)
      await refresh()
      const left = res && res.count ? res.count : 0
      setNote({
        type: 'info',
        text: left === 0 && !tunnel ? t('plugin.cf-publish.stoppedNote') : t('plugin.cf-publish.stopOne'),
      })
    }

    const onStopAll = () => onStop(null)

    const onCopy = async (url, id) => {
      if (!url) return
      if (await copyText(url)) {
        setCopiedId(id || null)
        setNote({ type: 'success', text: t('plugin.cf-publish.copied') })
      } else {
        setNote({ type: 'warning', text: url })
      }
    }

    const tunnels = (state && state.tunnels) || []
    const lastError = state && state.lastError
    const cap = (state && state.maxTunnels) || 5
    const children = []

    children.push(h(Title, { key: 'title', level: 5, style: { marginTop: 0, marginBottom: 4 } }, t('plugin.cf-publish.title')))
    children.push(h(Paragraph, { key: 'sub', type: 'secondary', style: { marginBottom: 12 } }, t('plugin.cf-publish.subtitle')))

    if (tunnels.length) {
      children.push(
        h(
          Space,
          { key: 'count', size: 8, wrap: true, style: { marginBottom: 8 } },
          h(Text, { strong: true }, t('plugin.cf-publish.publishingCount', { n: tunnels.length })),
          h(Button, { size: 'small', danger: true, disabled: busy, onClick: onStopAll }, t('plugin.cf-publish.stop')),
        ),
      )
      for (let i = 0; i < tunnels.length; i++) {
        const tun = tunnels[i] || {}
        children.push(
          h(
            Card,
            { key: `tun-${tun.id || i}`, size: 'small', style: { marginBottom: 8 } },
            h(
              'div',
              null,
              h(
                Space,
                { size: 8, wrap: true, style: { marginBottom: 4 } },
                h(Tag, { color: STATUS_COLOR[tun.status] || 'default' }, t('plugin.cf-publish.status.' + (tun.status || 'stopped'))),
                h(Text, { strong: true, style: { wordBreak: 'break-all' } }, tun.url || '…'),
              ),
              h(Text, { type: 'secondary' }, t('plugin.cf-publish.from') + ' ' + (tun.target || '')),
              h(
                Space,
                { size: 8, wrap: true, style: { marginTop: 6 } },
                h(Button, { size: 'small', disabled: !tun.url, onClick: () => onCopy(tun.url, tun.id) },
                  copiedId === tun.id ? t('plugin.cf-publish.copied') : t('plugin.cf-publish.copy')),
                h(
                  Button,
                  {
                    size: 'small',
                    disabled: !tun.url,
                    onClick: () => {
                      try {
                        window.open(tun.url, '_blank', 'noopener')
                      } catch (err) {
                        setNote({ type: 'warning', text: tun.url })
                      }
                    },
                  },
                  t('plugin.cf-publish.open'),
                ),
                h(Button, { size: 'small', danger: true, disabled: busy, onClick: () => onStop(tun) }, t('plugin.cf-publish.stopOne')),
              ),
            ),
          ),
        )
      }
    }

    // The address is typed by the user — a local port, an IP:port (another machine), or a
    // full URL. Nothing is scanned: what goes public is their call.
    children.push(h(Text, { key: 'target-label', strong: true }, tunnels.length ? t('plugin.cf-publish.addAnother') : t('plugin.cf-publish.targetLabel')))
    children.push(
      h(
        'div',
        { key: 'target-hint', style: { marginBottom: 6 } },
        h(Text, { type: 'secondary' }, tunnels.length >= cap ? t('plugin.cf-publish.capReached') : t('plugin.cf-publish.targetHint')),
      ),
    )
    children.push(
      h(
        Space,
        { key: 'actions-idle', size: 8, wrap: true, style: { marginBottom: 12 } },
        h(Input, {
          value: target,
          disabled: busy,
          style: { width: 240 },
          placeholder: t('plugin.cf-publish.targetPlaceholder'),
          onChange: (e) => setTarget(e && e.target ? e.target.value : ''),
          onPressEnter: onPublish,
        }),
        h(Button, { type: 'primary', loading: busy, disabled: tunnels.length >= cap, onClick: onPublish }, t('plugin.cf-publish.publish')),
        h(Button, { onClick: refresh, disabled: busy }, t('plugin.cf-publish.refresh')),
      ),
    )

    if (lastError && !tunnels.length) {
      children.push(
        h(Alert, {
          key: 'last-error',
          type: 'error',
          showIcon: true,
          message: t('plugin.cf-publish.failedLast'),
          description: `${lastError.target || ''} — ${lastError.error || ''}`,
          style: { marginBottom: 12 },
        }),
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

    const logTunnel = tunnels[tunnels.length - 1] || (lastError ? { log: lastError.log } : null)
    const log = (logTunnel && logTunnel.log) || []
    return h(Card, { size: 'small' }, h('div', null, children))
  }

  const disposers = [
    slots.register({ name: 'plugin.config', id: 'cf-publish', order: 30, registrant: 'cf-publish', priority: 50 }, Panel),
  ]

  return () => {
    for (const d of disposers) d()
  }
}
