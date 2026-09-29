// wechat-channel/ui/client.js — the WeChat channel config page. Pure plugin UI,
// wrapped by the host with `new Function('React','antd', source)`: React and
// antd arrive as closure symbols, everything else comes through ctx:
//   { slots, t, chrome, config, assets, fatiao, settings, host: { call }, net }
// antd's icon package is NOT injected — every glyph below is inline SVG or text.
//
// Registers three seats, all with id === 'wechat-channel': `plugin.config`
// (the host filters config occupants by slug), `shell.main.plugin` (the pack's
// full page) and `shell.nav.item`. It drives the pack backend over PORT A:
//   status | loginStart | logout | personaGet | personaSet | globalSet
//
// Never-save-via-plugin-config rule: the renderer IPC `plugins:setConfig`
// REPLACES config.json with exactly the keys it is handed, and botToken lives
// in that file — so the page must never use it. Both saves (the persona, and
// the on/off + progress pair) go through the backend, which merges a single
// key and hands the page a token-free snapshot (status.config.botToken is '').
//
// Copy policy (mirrors tavern): Chinese for zh locales, English otherwise.
// STRINGS duplicates the phrasing here; the queue note line is verbatim zh.

return (ctx) => {
  const h = React.createElement
  const { slots, t, chrome } = ctx
  const host = ctx.host || null

  const Text = antd.Typography ? antd.Typography.Text : 'span'
  const Btn = antd.Button
  // Channel settings card (on/off + progress level). antd is injected whole;
  // icons are not, so nothing here draws one.
  const Switch = antd.Switch
  const Select = antd.Select
  const TextArea = antd.Input ? antd.Input.TextArea : 'textarea'
  const Popconfirm = antd.Popconfirm

  const DEFAULT_BASE = 'https://ilinkai.weixin.qq.com'
  const QR_FALLBACK_MS = 300000
  const chromeGate = (seat) =>
    chrome && typeof chrome.get === 'function' ? chrome.get('wechat-channel', seat) : true

  const STRINGS = {
    zh: {
      'panel.title': '微信渠道',
      'nav.title': '微信渠道',
      'panel.subtitle': '用微信单聊和电脑上的发条对话。',
      'panel.note': '仅支持微信单聊；群聊不可用。文件往返保存在本机，消息会出现在发条任务列表里。',
      'persona.heading': '微信人设',
      'persona.label': '系统提示词（仅微信会话）',
      'persona.hint': '填了会追加到微信会话的系统提示词末尾（发条原有提示词与各扩展附录都保留）；留空则不加。失焦即保存。',
      'persona.placeholder': '例如：你是「小发」，说话简短、直接给结论，不寒暄。',
      'persona.saved': '已保存',
      'hint.body': '配对、登录和所有设置都在左侧栏的「微信渠道」页面里。',
      'hint.open': '打开微信渠道',
      'state.disabled': '已关闭',
      'state.logged-out': '未登录',
      'state.waiting-qr': '等待扫码',
      'state.scaned': '已扫码',
      'state.connected': '已连接',
      'state.paused': '已暂停（登录过期，需重新扫码）',
      'state.expired': '二维码已过期',
      'state.error': '出错',
      'status.account': '机器人账号',
      'status.lastError': '最近错误',
      'btn.connect': '连接微信',
      'btn.disconnect': '断开并清除登录',
      'btn.disconnectConfirm': '确定断开并清除登录？',
      'qr.hint': '用微信扫码并在手机上确认',
      'qr.scaned': '已扫码，请在微信里确认',
      'qr.expired': '二维码已过期，点「连接微信」重新获取',
      'settings.heading': '设置',
      'settings.enabled': '开启微信渠道',
      'settings.enabledHint': '扫码配对后自动开启；关掉后不再收发微信消息，登录保留。',
      'settings.dmPolicy': '单聊策略',
      'settings.dmPolicy.open': '所有能发给机器人的人',
      'settings.dmPolicy.allowlist': '仅白名单 + 本人',
      'settings.dmPolicyHint': '扫码配对后自动设为「仅白名单」并把配对的那个微信号加进去；之后可随时切换。',
      'settings.allowedUserIds': '白名单用户',
      'settings.allowedUserIdsHint': '额外允许的人，每行一个（形如 xxx@im.wechat）。扫码配对的微信号始终可用，不用填。',
      'settings.replyProgress': '过程消息',
      'settings.replyProgress.chat': '只发进度',
      'settings.replyProgress.verbose': '详细（每步）',
      'settings.replyProgress.off': '只发最终回复',
      'settings.replyProgressHint': '工具在跑时要不要在微信里冒一行进度；「详细」连中间叙述和每个工具都会发。',
      'error.save': '无法保存：设置接口不可用',
    },
    en: {
      'panel.title': 'WeChat Channel',
      'nav.title': 'WeChat Channel',
      'panel.subtitle': 'Chat with Fatiao on your computer from a WeChat direct message.',
      'panel.note':
        'Direct messages only; group chats are not supported. Files are kept on this machine, and every conversation shows up in the Fatiao task list.',
      'persona.heading': 'WeChat persona',
      'persona.label': 'System prompt (WeChat sessions only)',
      'persona.hint': 'When set, this text is appended to the system prompt of WeChat sessions (the product prompt and every extension appendix stay); leave it empty to add nothing. Saves on blur.',
      'persona.placeholder': 'e.g. You are "Xiao Fa": short answers, conclusions first, no small talk.',
      'persona.saved': 'Saved',
      'state.disabled': 'Disabled',
      'state.logged-out': 'Not signed in',
      'state.waiting-qr': 'Waiting for scan',
      'state.scaned': 'Scanned',
      'state.connected': 'Connected',
      'state.paused': 'Paused (sign-in expired, scan again)',
      'state.expired': 'QR code expired',
      'state.error': 'Error',
      'status.account': 'Bot account',
      'status.lastError': 'Last error',
      'btn.connect': 'Connect WeChat',
      'btn.disconnect': 'Disconnect and clear sign-in',
      'btn.disconnectConfirm': 'Disconnect and clear the stored sign-in?',
      'qr.hint': 'Scan with WeChat and confirm on your phone',
      'qr.scaned': 'Scanned — confirm inside WeChat',
      'qr.expired': 'QR code expired. Click "Connect WeChat" to get a new one',
      'settings.heading': 'Settings',
      'settings.enabled': 'Enable WeChat channel',
      'settings.dmPolicy': 'Direct message policy',
      'settings.dmPolicy.open': 'All direct messages',
      'settings.dmPolicy.allowlist': 'Allowlist only',
      'error.save': 'Cannot save: the settings API is unavailable',
      'settings.enabledHint': 'Enabled automatically after pairing; turn it off to stop sending and receiving (sign-in is kept).',
      'settings.dmPolicyHint': 'Pairing sets “allowlist only” and adds the account that scanned the QR; you can switch later.',
      'settings.allowedUserIds': 'Allowed users',
      'settings.allowedUserIdsHint': 'Extra people allowed to talk to the bot, one id per line (xxx@im.wechat). The account that scanned the QR is always allowed.',
      'settings.replyProgress': 'Progress messages',
      'settings.replyProgress.chat': 'Progress only',
      'settings.replyProgress.verbose': 'Verbose (every step)',
      'settings.replyProgress.off': 'Final reply only',
      'settings.replyProgressHint': 'Whether tool progress shows up in WeChat; “verbose” also sends narration and every tool.',
      'hint.body': 'Pairing, sign-in and every setting live on the “WeChat Channel” page in the left sidebar.',
      'hint.open': 'Open WeChat Channel',
    },
  }

  const uiLang = () => (/^zh/i.test(String((ctx.settings && ctx.settings.locale) || '')) ? 'zh' : 'en')

  // Host strings win unless they are this pack's zh copy served to a non-zh
  // reader; never renders a raw `plugin.wechat-channel.*` key.
  const tk = (suffix) => {
    const lang = uiLang()
    const key = 'plugin.wechat-channel.' + suffix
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

  // Status card never prints the full bot account id: keep the first 3 chars
  // and the `@im.bot` domain. Idempotent, so a backend that already masked is
  // safe to mask again.
  const maskAccountId = (id) => {
    const s = String(id || '')
    if (s === '') return ''
    const at = s.indexOf('@')
    const head = at > 0 ? s.slice(0, at) : s
    const tail = at > 0 ? s.slice(at) : ''
    if (head.length <= 3) return `${head[0] || '*'}***${tail}`
    return `${head.slice(0, 3)}***${tail}`
  }

  /** Draw the QR from the compact matrix the backend ships (`{size, rows:'0101…'}`).
   *  Run-length rects keep the DOM small; white background for scanners. */
  const QrView = ({ qr, px = 220, label }) => {
    const size = qr && Number(qr.size) || 0
    const rows = qr && Array.isArray(qr.rows) ? qr.rows : null
    if (!size || !rows || rows.length < size) return null
    const rects = []
    for (let y = 0; y < size; y++) {
      const row = String(rows[y] || '')
      let x = 0
      while (x < size) {
        if (row[x] !== '1') { x += 1; continue }
        let run = 1
        while (x + run < size && row[x + run] === '1') run += 1
        rects.push(h('rect', { key: y + ':' + x, x, y, width: run, height: 1 }))
        x += run
      }
    }
    return h(
      'svg',
      {
        viewBox: '0 0 ' + size + ' ' + size,
        width: px,
        height: px,
        role: 'img',
        'aria-label': label || 'QR',
        style: { background: '#fff', borderRadius: 8, padding: 6, boxSizing: 'content-box', flex: '0 0 auto' },
      },
      h('rect', { x: 0, y: 0, width: size, height: size, fill: '#fff' }),
      h('g', { fill: '#000' }, rects),
    )
  }

  // ── the config page ───────────────────────────────────────────────────────

  const WeixinConfig = () => {
    const [status, setStatus] = React.useState(null)
    const [error, setError] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [qr, setQr] = React.useState(null) // { qr, expiresAt }
    const [now, setNow] = React.useState(() => Date.now())
    const [persona, setPersona] = React.useState('')
    const [personaLoaded, setPersonaLoaded] = React.useState(false)
    const [personaSaved, setPersonaSaved] = React.useState(false)

    const refresh = React.useCallback(
      () =>
        call('status')
          .then((s) => {
            setStatus(s || null)
            // A confirmed login makes the QR stale; drop it so the card does
            // not keep showing a scannable code after we are connected.
            if (s && (s.state || s.status) === 'connected') setQr(null)
            setError('')
            return s
          })
          .catch((e) => {
            setStatus(null)
            setError(errMsg(e))
            return null
          }),
      [],
    )

    React.useEffect(() => {
      let alive = true
      const tick = () => {
        if (!alive) return
        setNow(Date.now())
      }
      void refresh()
      const poll = setInterval(() => {
        if (alive) void refresh()
      }, 2000)
      const clock = setInterval(tick, 1000)
      return () => {
        alive = false
        clearInterval(poll)
        clearInterval(clock)
      }
    }, [refresh])

    const state = String((status && (status.state || status.status)) || 'logged-out')
    const accountId =
      status && typeof status.accountId === 'string' ? maskAccountId(status.accountId) : ''
    const connected = Boolean(status && (status.connected === true || state === 'connected' || state === 'paused'))
    // Once paired, the QR button is noise — except when the sign-in expired and a
    // re-scan is the only fix.
    const showConnect = !connected || state === 'paused'
    const lastError = status && (status.lastError || status.error) ? String(status.lastError || status.error) : ''


    // Persona is the pack's only setting: fetched through its own PORT A service
    // (never through the whole config, which holds the token).
    React.useEffect(() => {
      let alive = true
      call('personaGet')
        .then((r) => {
          if (!alive) return
          setPersona(r && typeof r.text === 'string' ? r.text : '')
          setPersonaLoaded(true)
        })
        .catch(() => {
          if (alive) setPersonaLoaded(true)
        })
      return () => {
        alive = false
      }
    }, [])

    const savePersona = () => {
      if (!personaLoaded) return
      setBusy(true)
      call('personaSet', { text: persona })
        .then(() => {
          setPersonaSaved(true)
          setBusy(false)
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    // The two global settings come from `status` (its `config` snapshot excludes
    // the token; `enabled` is mirrored at the top level).
    const enabled = Boolean(status && status.enabled)
    const progressLevel = String((status && status.config && status.config.replyProgress) || 'verbose')

    const saveGlobal = (patch) => {
      setBusy(true)
      setError('')
      call('globalSet', patch)
        .then(() => {
          setBusy(false)
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const connect = () => {
      setBusy(true)
      setError('')
      call('loginStart')
        .then((r) => {
          const res = r || {}
          const matrix = res.qr && Number(res.qr.size) > 0 ? res.qr : null
          const ttl = Number(res.expiresInMs)
          setQr({ qr: matrix, expiresAt: Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : QR_FALLBACK_MS) })
          setBusy(false)
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const disconnect = () => {
      setBusy(true)
      setError('')
      call('logout')
        .then(() => {
          setQr(null)
          setBusy(false)
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const qrExpired = !!(qr && now > qr.expiresAt) || state === 'expired'
    const qrHint = qrExpired ? tk('qr.expired') : state === 'scaned' ? tk('qr.scaned') : tk('qr.hint')

    const stateBadge = h(
      'span',
      { style: { color: state === 'connected' ? '#52c41a' : state === 'error' || state === 'paused' ? '#faad14' : '#8c8c8c' } },
      '● ',
      tk('state.' + state),
    )

    return h(
      'div',
      {
        className: 'ft-skills-panel',
        // The host page (.ft-main) is height:100% + overflow:hidden, so the
        // page itself must scroll or the settings below the fold are unreachable.
        style: {
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          maxWidth: 720,
          height: '100%',
          boxSizing: 'border-box',
          overflowY: 'auto',
        },
      },

      h(
        'div',
        null,
        h(Text, { strong: true, style: { fontSize: 16 } }, tk('panel.title')),
        h('div', { style: { marginTop: 6, color: '#8c8c8c' } }, tk('panel.subtitle')),
      ),

      // ── channel settings (global on/off + progress level) ────────────────
      // Both live on the backend's own service: the page never sees or writes the
      // token, and persistConfig only accepts the pack's declared keys.
      h(
        'div',
        {
          style: {
            border: '1px solid var(--ft-border, #e5e7eb)',
            borderRadius: 8,
            padding: 16,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          },
        },
        h('div', { style: { fontSize: 14, fontWeight: 600 } }, tk('settings.heading')),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h(Switch, {
            checked: enabled,
            disabled: busy || !status,
            onChange: (v) => saveGlobal({ enabled: v }),
          }),
          h('span', null, tk('settings.enabled')),
        ),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('settings.enabledHint')),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('span', { style: { fontSize: 13 } }, tk('settings.replyProgress')),
          h(Select, {
            value: progressLevel,
            disabled: busy || !status,
            style: { width: 200 },
            onChange: (v) => saveGlobal({ replyProgress: v }),
            options: [
              { value: 'chat', label: tk('settings.replyProgress.chat') },
              { value: 'verbose', label: tk('settings.replyProgress.verbose') },
              { value: 'off', label: tk('settings.replyProgress.off') },
            ],
          }),
        ),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('settings.replyProgressHint')),
      ),

      // ── status card ──────────────────────────────────────────────────────
      h(
        'div',
        {
          style: {
            border: '1px solid var(--ft-border, #e5e7eb)',
            borderRadius: 8,
            padding: 16,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          },
        },
        h('div', { style: { fontSize: 13 } }, stateBadge),
        accountId
          ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, `${tk('status.account')}: ${accountId}`)
          : null,
        lastError ? h('div', { style: { color: '#ff4d4f', fontSize: 12 } }, `${tk('status.lastError')}: ${lastError}`) : null,

        // QR block
        qr
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, marginTop: 4 } },
              qr.qr ? QrView({ qr: qr.qr, label: tk('state.waiting-qr') }) : null,
              h('div', { style: { fontSize: 12, color: qrExpired ? '#ff4d4f' : '#8c8c8c' } }, qrHint),
            )
          : null,

        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 12, marginTop: 4 } },
          showConnect ? h(Btn, { type: 'primary', disabled: busy, onClick: connect }, tk('btn.connect')) : null,
          // "Disconnect" only makes sense once a token exists.
          connected
            ? h(
                Popconfirm,
                { title: tk('btn.disconnectConfirm'), onConfirm: disconnect, okText: 'OK', cancelText: 'Cancel' },
                h(Btn, { danger: true, disabled: busy }, tk('btn.disconnect')),
              )
            : null,
        ),
      ),

      // ── persona (the pack's only setting) ───────────────────────────────
      h(Text, { strong: true, style: { fontSize: 14, marginTop: 4 } }, tk('persona.heading')),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('persona.label')),
        h(TextArea, {
          value: persona,
          rows: 6,
          disabled: busy || !personaLoaded,
          placeholder: tk('persona.placeholder'),
          spellCheck: false,
          onChange: (e) => {
            setPersona(e.target.value)
            setPersonaSaved(false)
          },
          onBlur: savePersona,
        }),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, personaSaved ? tk('persona.saved') : tk('persona.hint')),
      ),

      error ? h('div', { style: { color: '#ff4d4f', fontSize: 13 } }, error) : null,

      h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.8 } }, tk('panel.note')),
    )
  }

  // ── seat: plugin.config ────────────────────────────────────────────────
  // The settings page keeps only the generic pin switches (host-rendered);
  // everything else lives on the sidebar page so there is exactly one place to
  // pair and configure the channel.
  const WeixinConfigHint = () => {
    const open = () => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'wechat-channel' } }))
      }
    }
    return h(
      'div',
      { className: 'ft-skills-panel', style: { padding: 24, display: 'flex', flexDirection: 'column', gap: 12 } },
      h(Text, { strong: true, style: { fontSize: 16 } }, tk('panel.title')),
      h(Text, { type: 'secondary', style: { fontSize: 13 } }, tk('hint.body')),
      h(Btn, { onClick: open }, tk('hint.open')),
    )
  }

  // ── seat: shell.nav.item ────────────────────────────────────────────────
  // Owner props come from LeftSidebar: { mainView, onMainViewChange, collapsed }.
  // The nav item opens the pack's full page (shell.main.plugin).
  const WeixinNavItem = (props) => {
    const switcherRef = React.useRef(null)
    const { mainView, onMainViewChange, collapsed } = props || {}
    React.useEffect(() => {
      if (typeof onMainViewChange === 'function') switcherRef.current = onMainViewChange
    }, [onMainViewChange])
    const open = () => {
      // Select THIS pack's page first: the host picks by pluginId; switching
      // the view alone lands on the first registered page (wrong pack when
      // several packs ship a page).
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'wechat-channel' } }))
      }
      if (typeof switcherRef.current === 'function') switcherRef.current('plugin')
    }
    // Only highlight when THIS pack's page is on screen: several packs register a
    // page, and `mainView === 'plugin'` alone would light up all of them.
    const active = mainView === 'plugin' && (!props || props.pluginPageId === undefined || props.pluginPageId === 'wechat-channel')
    return h(
      'div',
      {
        className: 'ft-nav-item' + (active ? ' active' : ''),
        role: 'button',
        tabIndex: 0,
        title: tk('nav.title'),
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
          // Two overlapping chat bubbles (WeChat-style).
          h('path', {
            d: 'M9.4 3C5.3 3 2 5.8 2 9.2c0 2 1.1 3.7 2.9 4.8l-.7 2.2 2.5-1.3c.8.2 1.7.4 2.7.4h.5a5.6 5.6 0 0 1-.2-1.5c0-3.2 3-5.8 6.7-5.8h.4C16.2 5 13.1 3 9.4 3Zm-2.6 3a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm5.2 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z',
          }),
          h('path', {
            d: 'M15.7 9.4c-3.1 0-5.7 2.1-5.7 4.7s2.6 4.7 5.7 4.7c.7 0 1.4-.1 2.1-.3l2.1 1.1-.6-1.9c1.4-.9 2.2-2.2 2.2-3.6 0-2.6-2.6-4.7-5.8-4.7Zm-2 2.5a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Zm4 0a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Z',
          }),
        ),
      ),
      collapsed ? null : h('span', { className: 'ft-nav-label' }, tk('nav.title')),
    )
  }

  // ── registration ──────────────────────────────────────────────────────────

  const disposers = []
  const register = (opts, component) => {
    try {
      const d = slots.register(opts, component)
      if (typeof d === 'function') disposers.push(d)
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) console.error('[wechat] register', err)
    }
  }

  register({ name: 'plugin.config', id: 'wechat-channel', order: 10, registrant: 'wechat-channel', priority: 50 }, WeixinConfigHint)
  // shell.main.plugin — the left-nav detail page (the nav item switches mainView)
  register({ name: 'shell.main.plugin', id: 'wechat-channel', order: 10, registrant: 'wechat-channel', priority: 50 }, WeixinConfig)
  // shell.nav.item — gated by the manifest pin (plugin.json pins this seat true)
  if (chromeGate('shell.nav.item')) {
    register({ name: 'shell.nav.item', id: 'wechat-channel', order: 10, registrant: 'wechat-channel', priority: 50 }, WeixinNavItem)
  }

  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d()
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) console.error('[wechat] dispose', err)
      }
    }
  }
}
