// signal/ui/client.js — the Signal channel settings page. Pure plugin UI, wrapped
// by the host with `new Function('React','antd', source)`: React and antd arrive
// as closure symbols, everything else comes through ctx:
//   { slots, t, chrome, config, assets, fatiao, settings, host: { call }, net }
// antd's icon package is NOT injected — every glyph below is inline SVG or text.
//
// Registers three seats: `plugin.config` (id === 'signal-channel', the host filters config
// occupants by slug), `shell.main.plugin` (the full page the nav item opens) and
// `shell.nav.item` (pinned by the manifest).
//
// Full-key-set rule: plugins:setConfig REPLACES the config file with exactly the
// keys it is handed, so every save spreads the backend's own config snapshot
// (status.config, complete) and overlays the edited fields. Never send a partial
// object — that would wipe the account that pairing just wrote.
//
// Copy policy (mirrors the other channel packs): Chinese for zh locales, English
// otherwise, and a host string is only used when it is not this pack's zh text
// served to a non-zh reader.

return (ctx) => {
  const h = React.createElement
  const { slots, t, chrome } = ctx
  const host = ctx.host || null

  const Text = antd.Typography ? antd.Typography.Text : 'span'
  const Btn = antd.Button
  const TextArea = antd.Input ? antd.Input.TextArea : 'textarea'
  const Select = antd.Select
  const Switch = antd.Switch
  const InputNumber = antd.InputNumber || 'input'
  const Progress = antd.Progress
  const Popconfirm = antd.Popconfirm

  const POLL_MS = 2000
  const SLUG = 'signal-channel'
  // Progress verbosity: same three choices and the same default as the other
  // channel packs (verbose unless the user picks otherwise). Locked to
  // options.json's `replyProgress` default by ui.selfcheck.mjs.
  const PROGRESS_CHOICES = ['off', 'chat', 'verbose']
  const DEFAULT_REPLY_PROGRESS = 'verbose'

  const chromeGate = (seat) => (chrome && typeof chrome.get === 'function' ? chrome.get(SLUG, seat) : true)

  const STRINGS = {
    zh: {
      'panel.title': 'Signal 渠道',
      'nav.title': 'Signal',
      'panel.subtitle': '用 Signal 单聊和电脑上的发条对话。',
      'panel.note':
        '仅支持单聊，群聊不处理。文件保存在本机，每条对话都会出现在左侧任务列表里。手机端可以随时在「设置 → 已连接的设备」里移除这台电脑。',
      'state.disabled': '已关闭',
      'state.need-runtime': '未安装运行环境',
      'state.unsupported': '当前系统不支持',
      'state.downloading': '正在下载运行环境',
      'state.logged-out': '未关联设备',
      'state.waiting-link': '等待手机扫码',
      'state.connected': '已连接',
      'state.starting': '正在启动',
      'state.error': '出错',
      'status.account': '账号',
      'status.lastError': '最近错误',
      'status.lastInbound': '最近收到消息',
      'status.outbox': '待发送',
      'runtime.heading': '运行环境',
      'runtime.size': '需要下载约 {n}，首次安装需要几分钟。',
      'runtime.ready': '运行环境已就绪',
      'runtime.missing': '运行环境缺失（Java 与 signal-cli）',
      'runtime.download': '下载运行环境',
      'runtime.redownload': '重新下载',
      'runtime.delete': '删除运行环境',
      'runtime.deleteConfirm': '删除后渠道无法收发消息，确定删除？',
      'pair.heading': '关联设备',
      'pair.hint': '点下面按钮生成二维码，然后用手机 Signal 扫。',
      'pair.phone': '手机步骤：Signal → 设置 → 已连接的设备 → 关联新设备。',
      'pair.devices': '最多可以关联 5 台设备；主设备随时可以撤销这台电脑。',
      'pair.waiting': '等待手机扫码确认…',
      'pair.expired': '二维码已过期，点「重新生成」再试一次。',
      'pair.start': '生成二维码',
      'pair.restart': '重新生成',
      'pair.cancel': '取消',
      'pair.unlink': '断开并清除登录',
      'pair.unlinkConfirm': '清除本机登录后需要重新扫码关联，确定？',
      'pair.unlinkNote': '清除后请在手机的「已连接的设备」里移除 fatiao。',
      'settings.heading': '设置',
      'settings.enabled': '开启 Signal 渠道',
      'settings.enabledHint': '关掉后不再收发消息，登录保留。',
      'settings.dmPolicy': '谁能和它对话',
      'settings.dmPolicy.open': '所有能给这个账号发消息的人',
      'settings.dmPolicy.allowlist': '仅下列联系人',
      'settings.dmPolicyHint': '选「仅下列联系人」时，只有名单里的号码会得到回复；名单为空则谁都不回。',
      'settings.allowed': '允许的联系人',
      'settings.allowedHint': '一行填一个对方的号码（要带国家码，例如 +8613800000000）或对方的 UUID；这台电脑自己的号码不用填。',
      'settings.persona': '人设（仅 Signal 会话）',
      'settings.personaHint': '填了会追加到 Signal 会话的系统提示词末尾（发条原有提示词与其他补充说明都保留）；留空则不加。失焦即保存。',
      'settings.personaPlaceholder': '例如：你是「小发」，说话简短、直接给结论，不寒暄。',
      'settings.saved': '已保存',
      'settings.replyProgress': '过程消息',
      'settings.replyProgress.chat': '只发进度',
      'settings.replyProgress.verbose': '详细（每步）',
      'settings.replyProgress.off': '只发最终回复',
      'settings.replyProgressHint': '工具在跑时要不要在 Signal 里冒一行进度；「详细」连中间叙述和每个工具都会发。',
      'settings.chunkChars': '文本分片长度',
      'settings.chunkCharsHint': '长回复会自动拆成多条发送；这里限制每条最多多少字。不确定就保持默认。',
      'warn.allowlist': '还没有任何联系人被允许，现在没人能和它对话。把要允许的对方号码（带 + 国家码）填到下面。',
      'error.save': '无法保存配置',
    },
    en: {
      'panel.title': 'Signal Channel',
      'nav.title': 'Signal',
      'panel.subtitle': 'Chat with Fatiao on your computer from a Signal direct message.',
      'panel.note':
        'Direct messages only; group chats are ignored. Files stay on this machine, and every conversation shows up in the Fatiao task list. You can remove this computer from your phone under Settings → Linked devices at any time.',
      'state.disabled': 'Disabled',
      'state.need-runtime': 'Runtime not installed',
      'state.unsupported': 'Unsupported on this system',
      'state.downloading': 'Downloading the runtime',
      'state.logged-out': 'No device linked',
      'state.waiting-link': 'Waiting for the phone',
      'state.connected': 'Connected',
      'state.starting': 'Starting',
      'state.error': 'Error',
      'status.account': 'Account',
      'status.lastError': 'Last error',
      'status.lastInbound': 'Last message received',
      'status.outbox': 'Pending sends',
      'runtime.heading': 'Runtime',
      'runtime.size': 'About {n} to download; the first install takes a few minutes.',
      'runtime.ready': 'Runtime ready',
      'runtime.missing': 'Runtime missing (Java and signal-cli)',
      'runtime.download': 'Download runtime',
      'runtime.redownload': 'Download again',
      'runtime.delete': 'Delete runtime',
      'runtime.deleteConfirm': 'The channel cannot send or receive until it is downloaded again. Delete?',
      'pair.heading': 'Linked device',
      'pair.hint': 'Click below to create a QR code, then scan it with Signal on your phone.',
      'pair.phone': 'On your phone: Signal → Settings → Linked devices → Link new device.',
      'pair.devices': 'Up to 5 devices can be linked; the primary device can revoke this computer at any time.',
      'pair.waiting': 'Waiting for the phone to confirm…',
      'pair.expired': 'The QR code expired. Click "Regenerate" and try again.',
      'pair.start': 'Create QR code',
      'pair.restart': 'Regenerate',
      'pair.cancel': 'Cancel',
      'pair.unlink': 'Disconnect and clear sign-in',
      'pair.unlinkConfirm': 'Link again by scanning a QR code after clearing. Continue?',
      'pair.unlinkNote': 'After clearing, remove "fatiao" from Linked devices on your phone.',
      'settings.heading': 'Settings',
      'settings.enabled': 'Enable Signal channel',
      'settings.enabledHint': 'Turn it off to stop sending and receiving (the link is kept).',
      'settings.dmPolicy': 'Who may talk to it',
      'settings.dmPolicy.open': 'Anyone who can message this account',
      'settings.dmPolicy.allowlist': 'Only the contacts below',
      'settings.dmPolicyHint': 'With "Only the contacts below", only the numbers on the list get a reply; an empty list answers nobody.',
      'settings.allowed': 'Allowed contacts',
      'settings.allowedHint': 'One per line: the number of the person who may message this account (with its country code, e.g. +8613800000000), or their UUID. The number of this linked account itself is not needed.',
      'settings.persona': 'Persona (Signal sessions only)',
      'settings.personaHint':
        'When set, this text is appended to the system prompt of Signal sessions (the product prompt and any other additions stay); leave it empty to add nothing. Saves on blur.',
      'settings.personaPlaceholder': 'e.g. You are "Xiao Fa": short answers, conclusions first, no small talk.',
      'settings.saved': 'Saved',
      'settings.replyProgress': 'Progress messages',
      'settings.replyProgress.chat': 'Progress only',
      'settings.replyProgress.verbose': 'Verbose (every step)',
      'settings.replyProgress.off': 'Final reply only',
      'settings.replyProgressHint': 'Whether tool progress shows up in Signal; “verbose” also sends narration and every tool.',
      'settings.chunkChars': 'Text chunk size',
      'settings.chunkCharsHint': 'Long replies are split into several messages; this is the maximum number of characters per message. Keep the default if unsure.',
      'warn.allowlist': 'No contact is allowed yet, so nobody can talk to it. Add the number of the person who will message this account (with the + country code) below.',
      'error.save': 'Cannot save the settings',
    },
  }

  const uiLang = () => (/^zh/i.test(String((ctx.settings && ctx.settings.locale) || '')) ? 'zh' : 'en')

  // Host strings win unless they are this pack's zh copy served to a non-zh
  // reader; never renders a raw `plugin.signal-channel.*` key.
  const tk = (suffix) => {
    const lang = uiLang()
    const key = 'plugin.signal-channel.' + suffix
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
    if (!host || typeof host.call !== 'function') return Promise.reject(new Error('ctx.host.call is unavailable'))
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

  const fmtBytes = (n) => {
    const mb = Number(n) / (1024 * 1024)
    if (!Number.isFinite(mb) || mb <= 0) return ''
    return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`
  }

  const fmtTime = (ms) => {
    const v = Number(ms)
    if (!Number.isFinite(v) || v <= 0) return ''
    const d = new Date(v)
    const p = (x) => String(x).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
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

  /**
   * Save = full backend snapshot + the edited fields (see the header note).
   * Without a snapshot the save is refused: sending only the patch would replace
   * the whole config with it and silently drop the account pairing just wrote.
   */
  const persist = (status, patch) => {
    const base = status && status.config && typeof status.config === 'object' ? status.config : null
    if (!base) return Promise.reject(new Error(tk('error.save')))
    const config = { ...base, ...patch }
    if (typeof window === 'undefined' || !window.api || !window.api.pluginsSetConfig) {
      return Promise.reject(new Error(tk('error.save')))
    }
    return Promise.resolve(window.api.pluginsSetConfig({ pluginId: SLUG, config })).then(() => call('sync'))
  }

  const row = (label, control, hint) =>
    h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      h(Text, { type: 'secondary', style: { fontSize: 12 } }, label),
      control,
      hint ? h(Text, { type: 'secondary', style: { fontSize: 12, color: '#8c8c8c' } }, hint) : null,
    )

  // ── the settings page ─────────────────────────────────────────────────────

  const SignalConfig = () => {
    const [status, setStatus] = React.useState(null)
    const [error, setError] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [now, setNow] = React.useState(() => Date.now())
    const [form, setForm] = React.useState({})
    const [formAt, setFormAt] = React.useState(0)
    const [saved, setSaved] = React.useState(false)

    const refresh = React.useCallback(
      () =>
        call('status')
          .then((s) => {
            setStatus(s || null)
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
      void refresh()
      const poll = setInterval(() => {
        if (alive) void refresh()
      }, POLL_MS)
      const clock = setInterval(() => {
        if (alive) setNow(Date.now())
      }, 1000)
      return () => {
        alive = false
        clearInterval(poll)
        clearInterval(clock)
      }
    }, [refresh])

    // Adopt backend values only until the user starts editing: a poll that lands
    // mid-typing must not overwrite the field (status.config is a full snapshot).
    React.useEffect(() => {
      if (!status || !status.config) return
      setForm((prev) => {
        const editing = Date.now() - formAt < 4000
        if (editing && Object.keys(prev).length > 0) return prev
        return { ...status.config }
      })
    }, [status, formAt])

    const set = (patch) => {
      setForm((prev) => ({ ...prev, ...patch }))
      setFormAt(Date.now())
      setSaved(false)
    }

    const save = (patch) => {
      setBusy(true)
      persist(status, patch)
        .then(() => {
          setBusy(false)
          setSaved(true)
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const act = (method, args) => {
      setBusy(true)
      setError('')
      call(method, args)
        .then(() => {
          setBusy(false)
          return refresh()
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
        })
    }

    const state = String((status && status.state) || 'disabled')
    const rt = (status && status.runtime) || {}
    const pair = status && status.pairing
    const pairing = state === 'waiting-link' && pair
    const qrExpired = Boolean(pair && pair.expiresAt && now > pair.expiresAt)
    const connected = state === 'connected' || state === 'starting'
    const size = fmtBytes(rt.downloadBytes)
    const progress = rt.progress && rt.progress.percent != null ? Number(rt.progress.percent) : null

    const badgeColor =
      state === 'connected' ? '#52c41a' : state === 'error' || state === 'unsupported' ? '#ff4d4f' : state === 'waiting-link' || state === 'downloading' ? '#faad14' : '#8c8c8c'

    const stateBadge = h('span', { style: { color: badgeColor } }, '● ', tk('state.' + state))

    // Buttons per state: download → pair → (connected) unlink. Every one of them
    // is the only sensible next action, so the card never offers a dead end.
    const actions = []
    if (state === 'need-runtime' || state === 'unsupported') {
      actions.push(
        h(Btn, { key: 'dl', type: 'primary', disabled: busy || !rt.supported, onClick: () => act('runtimeInstall') }, tk('runtime.download')),
      )
    }
    if (state === 'logged-out') {
      actions.push(h(Btn, { key: 'pair', type: 'primary', disabled: busy, onClick: () => act('pairStart') }, tk('pair.start')))
    }
    if (pairing) {
      actions.push(h(Btn, { key: 'repair', disabled: busy, onClick: () => act('pairStart') }, tk('pair.restart')))
      actions.push(h(Btn, { key: 'cancel', disabled: busy, onClick: () => act('pairCancel') }, tk('pair.cancel')))
    }
    if (connected) {
      actions.push(
        h(
          Popconfirm,
          { key: 'unlink', title: tk('pair.unlinkConfirm'), onConfirm: () => act('logout'), okText: 'OK', cancelText: 'Cancel' },
          h(Btn, { danger: true, disabled: busy }, tk('pair.unlink')),
        ),
      )
    }
    if (state === 'error') {
      actions.push(h(Btn, { key: 'retry', type: 'primary', disabled: busy, onClick: () => act('sync') }, tk('settings.enabled')))
    }
    if (rt.hasJre || rt.hasApp) {
      actions.push(
        h(
          Popconfirm,
          { key: 'runtimedelete', title: tk('runtime.deleteConfirm'), onConfirm: () => act('runtimeDelete'), okText: 'OK', cancelText: 'Cancel' },
          h(Btn, { disabled: busy }, tk('runtime.delete')),
        ),
      )
    }

    const numberField = (key, min, max) =>
      h(InputNumber, {
        value: form[key],
        min,
        max,
        style: { maxWidth: 200 },
        disabled: busy,
        onChange: (v) => set({ [key]: v == null ? undefined : Math.trunc(Number(v)) }),
        // A cleared field must not be saved as null: the backend would fall back
        // to its default, but the stored config would keep a junk value.
        onBlur: () => {
          const n = Number(form[key])
          if (Number.isFinite(n)) save({ [key]: Math.trunc(n) })
        },
      })

    // The switch state must come from the config, never from "the form is still
    // empty so it is not false": form is seeded asynchronously from status.config,
    // so the old `form.enabled !== false` showed ON for an off channel (and let a
    // click through before the snapshot existed, which surfaced a save error).
    const channelEnabled =
      form.enabled !== undefined
        ? form.enabled !== false
        : status
          ? status.enabled !== false && (!status.config || status.config.enabled !== false)
          : false

    return h(
      'div',
      {
        className: 'ft-skills-panel',
        // The host page (.ft-main) is height:100% + overflow:hidden, so the page
        // itself must scroll or the settings below the fold are unreachable.
        style: {
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          maxWidth: 760,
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
        status && status.maskedAccount
          ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, `${tk('status.account')}: ${status.maskedAccount}`)
          : null,
        status && status.lastInboundAt
          ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, `${tk('status.lastInbound')}: ${fmtTime(status.lastInboundAt)}`)
          : null,
        status && status.outboxPending
          ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, `${tk('status.outbox')}: ${status.outboxPending}`)
          : null,
        state === 'unsupported'
          ? h('div', { style: { color: '#ff4d4f', fontSize: 12 } }, `${rt.platform || ''}`)
          : null,
        status && status.lastError ? h('div', { style: { color: '#ff4d4f', fontSize: 12 } }, `${tk('status.lastError')}: ${status.lastError}`) : null,

        // runtime block
        h('div', { style: { fontSize: 12, color: '#8c8c8c' } }, rt.ready ? tk('runtime.ready') : `${tk('runtime.missing')}${size ? ` — ${tk('runtime.size').replace('{n}', size)}` : ''}`),
        progress != null
          ? h(Progress, { percent: Math.max(0, Math.min(100, Math.round(progress))), size: 'small', status: 'active' })
          : null,

        // QR block
        pairing
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, marginTop: 4 } },
              pair.qr ? QrView({ qr: pair.qr, label: tk('pair.heading') }) : null,
              h('div', { style: { fontSize: 12, color: qrExpired ? '#ff4d4f' : '#8c8c8c' } }, qrExpired ? tk('pair.expired') : tk('pair.waiting')),
              h('div', { style: { fontSize: 12, color: '#8c8c8c', textAlign: 'center' } }, tk('pair.phone')),
            )
          : null,

        actions.length ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginTop: 4 } }, actions) : null,

        !connected && !pairing
          ? h('div', { style: { fontSize: 12, color: '#8c8c8c' } }, tk('pair.hint'), ' ', tk('pair.devices'))
          : null,
      ),

      // ── allowlist warning (fail-closed default is nobody) ─────────────────
      status && status.needsAllowlist
        ? h('div', { style: { color: '#faad14', fontSize: 13 } }, tk('warn.allowlist'))
        : null,

      // ── settings ─────────────────────────────────────────────────────────
      h(Text, { strong: true, style: { fontSize: 14, marginTop: 4 } }, tk('settings.heading')),

      // Switch + label on ONE line, like the other channel packs: the generic
      // `row()` helper stacks the label over its control in a column flex, and the
      // default `align-items: stretch` made the switch span the whole row.
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10 } },
          h(Switch, {
            checked: channelEnabled,
            // persist() refuses to save without the status snapshot, so the switch
            // must not be clickable before it arrives either.
            disabled: busy || !status,
            onChange: (v) => {
              set({ enabled: v })
              save({ enabled: v })
            },
          }),
          h('span', { style: { fontSize: 13 } }, tk('settings.enabled')),
        ),
        h(Text, { type: 'secondary', style: { fontSize: 12, color: '#8c8c8c' } }, tk('settings.enabledHint')),
      ),

      row(
        tk('settings.dmPolicy'),
        h(Select, {
          value: form.dmPolicy === 'open' ? 'open' : 'allowlist',
          style: { maxWidth: 420 },
          disabled: busy,
          options: [
            { value: 'allowlist', label: tk('settings.dmPolicy.allowlist') },
            { value: 'open', label: tk('settings.dmPolicy.open') },
          ],
          onChange: (v) => {
            set({ dmPolicy: v })
            save({ dmPolicy: v })
          },
        }),
        tk('settings.dmPolicyHint'),
      ),

      row(
        tk('settings.allowed'),
        h(TextArea, {
          value: typeof form.allowedUserIds === 'string' ? form.allowedUserIds : '',
          rows: 4,
          disabled: busy,
          spellCheck: false,
          onChange: (e) => set({ allowedUserIds: e.target.value }),
          // onBlur reads e.target.value: a render-time closure would save the
          // PREVIOUS value and silently drop the last edit.
          onBlur: (e) => save({ allowedUserIds: e.target.value }),
        }),
        tk('settings.allowedHint'),
      ),

      row(
        tk('settings.persona'),
        h(TextArea, {
          value: typeof form.persona === 'string' ? form.persona : '',
          rows: 5,
          disabled: busy,
          spellCheck: false,
          placeholder: tk('settings.personaPlaceholder'),
          onChange: (e) => set({ persona: e.target.value }),
          onBlur: (e) => save({ persona: e.target.value }),
        }),
        saved ? tk('settings.saved') : tk('settings.personaHint'),
      ),

      row(
        tk('settings.replyProgress'),
        h(Select, {
          value: PROGRESS_CHOICES.includes(form.replyProgress) ? form.replyProgress : DEFAULT_REPLY_PROGRESS,
          style: { maxWidth: 240 },
          disabled: busy,
          options: [
            { value: 'chat', label: tk('settings.replyProgress.chat') },
            { value: 'verbose', label: tk('settings.replyProgress.verbose') },
            { value: 'off', label: tk('settings.replyProgress.off') },
          ],
          onChange: (v) => {
            set({ replyProgress: v })
            save({ replyProgress: v })
          },
        }),
        tk('settings.replyProgressHint'),
      ),

      // The page deliberately stops here (2026-09-29). The other stored knobs —
      // chunkDelayMs, maxFileMB, botAgent, javaPath, cliPath — stay declared in
      // options.json and in store DEFAULTS so an existing config.json keeps
      // working: the save path replaces config.json with the FULL snapshot it is
      // handed, so dropping a key from options.json would make setPluginConfig
      // reject it as unknown, and dropping it from the snapshot would erase it.
      // They are advanced escape hatches with sane defaults and are edited in
      // config.json directly instead of cluttering this page.
      row(
        h('span', { style: { fontSize: 13 } }, tk('settings.chunkChars')),
        numberField('chunkChars', 200, 2000),
        tk('settings.chunkCharsHint'),
      ),

      error ? h('div', { style: { color: '#ff4d4f', fontSize: 13 } }, error) : null,

      h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.8 } }, tk('panel.note')),
    )
  }

  // ── seat: plugin.config ──────────────────────────────────────────────────
  // The settings drawer keeps only the generic pin switches; everything else
  // lives on the sidebar page so there is exactly one place to configure it.
  const SignalConfigHint = () => {
    const open = () => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: SLUG } }))
      }
    }
    return h(
      'div',
      { className: 'ft-skills-panel', style: { padding: 24, display: 'flex', flexDirection: 'column', gap: 12 } },
      h(Text, { strong: true, style: { fontSize: 16 } }, tk('panel.title')),
      h(Text, { type: 'secondary', style: { fontSize: 13 } }, tk('panel.subtitle')),
      h(Btn, { onClick: open }, tk('nav.title')),
    )
  }

  // ── seat: shell.nav.item ─────────────────────────────────────────────────
  // Owner props come from LeftSidebar: { mainView, onMainViewChange, collapsed }.
  const SignalNavItem = (props) => {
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
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: SLUG } }))
      }
      if (typeof switcherRef.current === 'function') switcherRef.current('plugin')
    }
    // Only highlight when THIS pack's page is on screen: several packs register a
    // page, and `mainView === 'plugin'` alone would light up all of them.
    const active = mainView === 'plugin' && (!props || props.pluginPageId === undefined || props.pluginPageId === SLUG)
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
          // Speech bubble with a lock: "a linked device you talk to".
          h('path', {
            d: 'M12 3C6.9 3 2.8 6.4 2.8 10.6c0 2.4 1.4 4.5 3.6 5.9l-.8 3 3.3-1.7c1 .3 2 .4 3.1.4 5.1 0 9.2-3.4 9.2-7.6S17.1 3 12 3Zm0 1.8c4 0 7.2 2.6 7.2 5.8S16 16.4 12 16.4c-1 0-2-.2-2.9-.5l-.4-.2-1.7.9.4-1.6-.4-.3C5.3 13.5 4.6 12 4.6 10.6c0-3.2 3.3-5.8 7.4-5.8Z',
          }),
          h('path', { d: 'M10.4 9.4h3.2v3.8h-3.2z' }),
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
      if (typeof console !== 'undefined' && console.error) console.error('[signal] register', err)
    }
  }

  register({ name: 'plugin.config', id: SLUG, order: 10, registrant: SLUG, priority: 50 }, SignalConfigHint)
  register({ name: 'shell.main.plugin', id: SLUG, order: 10, registrant: SLUG, priority: 50 }, SignalConfig)
  if (chromeGate('shell.nav.item')) {
    register({ name: 'shell.nav.item', id: SLUG, order: 10, registrant: SLUG, priority: 50 }, SignalNavItem)
  }

  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d()
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) console.error('[signal] dispose', err)
      }
    }
  }
}
