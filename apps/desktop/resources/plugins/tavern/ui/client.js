// tavern/ui/client.js — the Tavern client half: one controller page plus a
// left-sidebar nav item. Pure plugin UI (wrapped by the host with
// `new Function('React','antd', source)`); React + antd arrive as the two
// closure symbols, everything else comes through ctx:
//   { slots, t, chrome, config, assets, fatiao, settings, host: { call }, net }
// antd's icon package is NOT injected, so glyphs below are inline SVG.
//
// Seats:
//   plugin.config      id === 'tavern'  → the controller (settings ▸ plugins)
//   shell.main.plugin  id === 'tavern'  → the same controller as a full page
//   shell.nav.item     id === 'tavern'  → sidebar entry (gated by the manifest pin)
//
// The page drives the pack backend over PORT A (ctx.host.call):
//   status | sync | restart | openExternal
// Host-level config (enabled / port) is written through the generic
// window.api.pluginsSetConfig path, then `sync` applies it without a restart.
//
// Copy policy (user decision 2026-09-28): Chinese for zh locales, English for
// everything else. The host t() chain resolves a non-zh/en locale through the
// zh overlay first, so a host string equal to this pack's zh copy is dropped
// for non-zh readers (a real third-party translation still wins, because it
// differs from our zh copy). STRINGS mirrors locales.json; pack.selfcheck
// compares the two so they cannot drift.

return (ctx) => {
  const h = React.createElement
  const { slots, t, chrome } = ctx
  const host = ctx.host || null

  // antd's icon package is not injected; use plain antd components.
  const Text = antd.Typography ? antd.Typography.Text : 'span'
  const Btn = antd.Button
  const Switch = antd.Switch
  const InputNumber = antd.InputNumber
  const chromeGate = (seat) => (chrome && typeof chrome.get === 'function' ? chrome.get('tavern', seat) : true)

  const STRINGS = {
    zh: {
      'panel.title': '酒馆',
      'panel.subtitle': '在本机运行一个角色扮演页面，用系统浏览器打开游玩。',
      'panel.enable': '开启酒馆',
      'panel.enableHint': '关闭后不再监听端口，页面也打不开。',
      'panel.port': '页面端口',
      'panel.portHint': '只监听 127.0.0.1。',
      'panel.apply': '保存并应用',
      'panel.open': '打开酒馆',
      'panel.restart': '重启服务',
      'panel.refresh': '刷新状态',
      'panel.running': '运行中',
      'panel.stopped': '未在运行',
      'panel.disabled': '已关闭',
      'panel.stats': '角色卡',
      'panel.chats': '会话',
      'panel.worlds': '世界书',
      'panel.presets': '预设',
      'panel.error': '服务错误',
      'panel.hint':
        '数据（角色卡、世界书、会话）保存在本机；对话默认用发条当前模型，也可以在页面「设置」里改成自配的 OpenAI 兼容接口。',
      'panel.noApi': '无法保存配置：插件接口不可用',
      'panel.portInvalid': '端口需要在 1024-65535 之间',
      'nav.title': '酒馆',
    },
    en: {
      'panel.title': 'Tavern',
      'panel.subtitle': 'Run a local roleplay page and open it in your system browser.',
      'panel.enable': 'Enable Tavern',
      'panel.enableHint': 'When off, nothing listens on a port and the page will not open.',
      'panel.port': 'Page port',
      'panel.portHint': 'Binds 127.0.0.1 only.',
      'panel.apply': 'Save and apply',
      'panel.open': 'Open Tavern',
      'panel.restart': 'Restart service',
      'panel.refresh': 'Refresh status',
      'panel.running': 'Running',
      'panel.stopped': 'Not running',
      'panel.disabled': 'Disabled',
      'panel.stats': 'Characters',
      'panel.chats': 'Chats',
      'panel.worlds': 'World books',
      'panel.presets': 'Presets',
      'panel.error': 'Service error',
      'panel.hint':
        "Cards, world books and chats stay on this machine. Chat runs on Fatiao's current model by default, or a custom OpenAI-compatible endpoint configured on the page.",
      'panel.noApi': 'Cannot save: plugin API unavailable',
      'panel.portInvalid': 'Port must be between 1024 and 65535',
      'nav.title': 'Tavern',
    },
  }

  const uiLang = () => (/^zh/i.test(String((ctx.settings && ctx.settings.locale) || '')) ? 'zh' : 'en')

  // Locale lookup: host strings win unless they are this pack's zh copy served
  // to a non-zh reader; never renders 'plugin.tavern.x'.
  const tk = (suffix) => {
    const lang = uiLang()
    const key = 'plugin.tavern.' + suffix
    let v
    try {
      v = typeof t === 'function' ? t(key) : undefined
    } catch {
      v = undefined
    }
    if (typeof v === 'string' && v !== '' && v !== key) {
      if (lang === 'zh' || v !== STRINGS.zh[suffix]) return v
    }
    const table = STRINGS[lang] || STRINGS.en
    return table[suffix] !== undefined ? table[suffix] : STRINGS.en[suffix] !== undefined ? STRINGS.en[suffix] : suffix
  }

  // The shell owns the nav label. Prefer the host's localized `nav.tavern`
  // (i18n.ts carries all nine languages); fall back to the pack copy when an
  // older host does not know the key.
  const navLabel = () => {
    let v
    try {
      v = typeof t === 'function' ? t('nav.tavern') : undefined
    } catch {
      v = undefined
    }
    if (typeof v === 'string' && v !== '' && v !== 'nav.tavern') return v
    return tk('nav.title')
  }

  const call = (method, args) => {
    if (!host || typeof host.call !== 'function') {
      return Promise.reject(new Error('ctx.host.call is unavailable'))
    }
    try {
      return Promise.resolve(host.call(method, args))
    } catch (e) {
      return Promise.reject(e)
    }
  }

  const errMsg = (e) => {
    if (!e) return ''
    if (typeof e === 'string') return e
    return String(e.message || e.error || e)
  }

  const configOf = () => {
    const c = ctx.config && typeof ctx.config === 'object' ? ctx.config : {}
    const port = Number(c.port)
    return {
      // Default OFF: fresh installs listen only after the user turns the switch on.
      enabled: c.enabled === true,
      port: Number.isFinite(port) && port >= 1024 && port <= 65535 ? Math.trunc(port) : 17893,
    }
  }

  const DEFAULT_PORT = 17893
  const MIN_PORT = 1024
  const MAX_PORT = 65535

  // ── the controller page ───────────────────────────────────────────────────

  const TavernPage = () => {
    const initial = configOf()
    const [enabled, setEnabled] = React.useState(initial.enabled)
    const [port, setPort] = React.useState(initial.port)
    const [busy, setBusy] = React.useState(false)
    const [status, setStatus] = React.useState(null)
    const [error, setError] = React.useState('')

    const refresh = React.useCallback(() => {
      return call('status')
        .then((s) => {
          setStatus(s)
          setError('')
          return s
        })
        .catch((e) => {
          setStatus(null)
          setError(errMsg(e))
          return null
        })
    }, [])

    React.useEffect(() => {
      void refresh()
      const timer = setInterval(() => {
        void refresh()
      }, 10000)
      return () => clearInterval(timer)
    }, [refresh])

    const saveConfig = React.useCallback(
      (nextEnabled, nextPort) => {
        const api = typeof window !== 'undefined' ? window.api : null
        if (!api || typeof api.pluginsSetConfig !== 'function') {
          setError(tk('panel.noApi'))
          return Promise.resolve(null)
        }
        setBusy(true)
        return api
          .pluginsSetConfig({ pluginId: 'tavern', config: { enabled: nextEnabled, port: nextPort } })
          .then((res) => {
            if (res && res.ok === false) throw new Error(String(res.message || 'config rejected'))
            return call('sync')
          })
          .then((s) => {
            setStatus(s)
            setBusy(false)
            return s
          })
          .catch((e) => {
            setBusy(false)
            setError(errMsg(e))
            return null
          })
      },
      [],
    )

    /** The port as typed, when it is valid; null otherwise. */
    const validTypedPort = () => {
      const next = Math.trunc(Number(port))
      if (!Number.isFinite(next) || next < MIN_PORT || next > MAX_PORT) return null
      return next
    }

    const toggleEnabled = (value) => {
      setEnabled(value)
      // The toggle must not persist whatever happens to sit in the port box:
      // an invalid value (70000 / empty) used to be written straight to
      // config.json and then silently coerced by the backend (config M-1).
      const typed = validTypedPort()
      if (typed === null) {
        setError(tk('panel.portInvalid'))
        void saveConfig(value, configOf().port)
        return
      }
      setPort(typed)
      void saveConfig(value, typed)
    }

    const applyPort = () => {
      const next = validTypedPort()
      if (next === null) {
        setError(tk('panel.portInvalid'))
        return
      }
      setPort(next)
      void saveConfig(enabled, next)
    }

    const openPage = () => {
      setBusy(true)
      setError('')
      call('openExternal')
        .then(() => setBusy(false))
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const restart = () => {
      setBusy(true)
      setError('')
      call('restart')
        .then((s) => {
          setStatus(s)
          setBusy(false)
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const running = !!(status && status.running)
    const url = running && status && status.url ? status.url : `http://127.0.0.1:${port}`
    const stats = status && status.stats ? status.stats : null
    const serviceError = (status && status.error) || ''

    const statusRow = running
      ? h(
          'span',
          { style: { color: '#52c41a' } },
          '● ',
          tk('panel.running'),
          ' · ',
          h('a', { href: url, target: '_blank', rel: 'noreferrer', style: { color: '#1677ff' } }, url),
        )
      : enabled
        ? h('span', { style: { color: '#faad14' } }, '○ ', tk('panel.stopped'))
        : h('span', { style: { color: '#8c8c8c' } }, '○ ', tk('panel.disabled'))

    return h(
      'div',
      { className: 'ft-skills-panel', style: { padding: 24, display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 720 } },
      h(
        'div',
        null,
        h(Text, { strong: true, style: { fontSize: 16 } }, tk('panel.title')),
        h('div', { style: { marginTop: 6, color: '#8c8c8c' } }, tk('panel.subtitle')),
      ),

      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 12 } },
        h(Text, null, tk('panel.enable')),
        h(Switch, {
          checked: enabled,
          disabled: busy,
          onChange: toggleEnabled,
        }),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('panel.enableHint')),
      ),

      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 12 } },
        h(Text, null, tk('panel.port')),
        h(InputNumber, {
          min: MIN_PORT,
          max: MAX_PORT,
          value: port,
          disabled: busy,
          style: { width: 140 },
          onChange: (v) => setPort(v),
        }),
        h(Btn, { onClick: applyPort, disabled: busy }, tk('panel.apply')),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('panel.portHint')),
      ),

      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 12 } },
        h(Btn, { type: 'primary', onClick: openPage, disabled: busy || !running }, tk('panel.open')),
        h(Btn, { onClick: restart, disabled: busy }, tk('panel.restart')),
        h(Btn, { onClick: () => void refresh(), disabled: busy }, tk('panel.refresh')),
      ),

      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        statusRow,
        stats
          ? h(
              Text,
              { type: 'secondary', style: { fontSize: 12 } },
              `${tk('panel.stats')} ${stats.cards} · ${tk('panel.chats')} ${stats.chats} · ${tk('panel.worlds')} ${stats.worlds} · ${tk('panel.presets')} ${stats.presets}`,
            )
          : null,
      ),

      serviceError ? h('div', { style: { color: '#ff4d4f', fontSize: 13 } }, `${tk('panel.error')}: ${serviceError}`) : null,
      error ? h('div', { style: { color: '#ff4d4f', fontSize: 13 } }, error) : null,

      h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.8 } }, tk('panel.hint')),
    )
  }

  // ── seat: shell.nav.item ──────────────────────────────────────────────────
  // Owner props come from LeftSidebar: { mainView, onMainViewChange, collapsed, ... }.
  const TavernNavItem = (props) => {
    const switcherRef = React.useRef(null)
    const { mainView, onMainViewChange, collapsed } = props || {}
    React.useEffect(() => {
      if (typeof onMainViewChange === 'function') switcherRef.current = onMainViewChange
    }, [onMainViewChange])
    const open = () => {
      if (typeof switcherRef.current === 'function') {
        switcherRef.current('plugin')
        return
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'tavern' } }))
      }
    }
    const active = mainView === 'plugin'
    return h(
      'div',
      {
        className: 'ft-nav-item' + (active ? ' active' : ''),
        role: 'button',
        tabIndex: 0,
        title: navLabel(),
        onClick: open,
        onKeyDown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') open()
        },
      },
      h(
        'span',
        { className: 'ft-nav-icon', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } },
        h(
          'svg',
          { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'currentColor', 'aria-hidden': 'true' },
          h('path', {
            d: 'M6 3h12a1 1 0 0 1 1 1v3.2a5 5 0 0 1-2.5 4.3v6a2.5 2.5 0 0 1-2.5 2.5h-4A2.5 2.5 0 0 1 7.5 17v-6A5 5 0 0 1 5 6.2V4a1 1 0 0 1 1-1Zm1 1v2.2a3.9 3.9 0 0 0 1.4 2.9h7.2A3.9 3.9 0 0 0 17 6.2V4H7Zm1.5 9v4a1.5 1.5 0 0 0 1.5 1.5h4a1.5 1.5 0 0 0 1.5-1.5v-4h-7Z',
          }),
        ),
      ),
      collapsed ? null : h('span', { className: 'ft-nav-label' }, navLabel()),
    )
  }

  // ── registration ──────────────────────────────────────────────────────────

  const disposers = []
  const register = (opts, component) => {
    try {
      const d = slots.register(opts, component)
      if (typeof d === 'function') disposers.push(d)
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) console.error('[tavern] register', err)
    }
  }

  // plugin.config — 设置 ▸ 插件 ▸ 酒馆 (the controller)
  register({ name: 'plugin.config', id: 'tavern', order: 10, registrant: 'tavern', priority: 50 }, TavernPage)
  // shell.main.plugin — the left-nav detail page (nav item switches mainView)
  register({ name: 'shell.main.plugin', id: 'tavern', order: 10, registrant: 'tavern', priority: 50 }, TavernPage)
  // shell.nav.item — gated by the manifest pin (plugin.json pins this seat true)
  if (chromeGate('shell.nav.item')) {
    register({ name: 'shell.nav.item', id: 'tavern', order: 10, registrant: 'tavern', priority: 50 }, TavernNavItem)
  }

  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d()
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) console.error('[tavern] dispose', err)
      }
    }
  }
}
