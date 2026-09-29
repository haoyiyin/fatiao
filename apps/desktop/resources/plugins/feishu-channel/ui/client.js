// feishu/ui/client.js — the Feishu / Lark channel page (bot list + inline form).
//
// Pure plugin UI, wrapped by the host with `new Function('React','antd', source)`:
// React and antd arrive as closure symbols, everything else through ctx
// ({ slots, t, chrome, settings, host: { call } }). antd's icon package is NOT
// injected — every glyph below is inline SVG or text.
//
// Three seats, all id === 'feishu-channel' (the host filters occupants by slug):
// `plugin.config` (entry card), `shell.main.plugin` (the page) and
// `shell.nav.item` (left sidebar entry, gated by the manifest pin).
//
// PORT A services: status | configSet | botsList | botsAdd | botsUpdate |
// botsRemove | botsSetEnabled | botsReconnect | testConnection | openConsole |
// pairStart | pairPoll | pairCancel.
//
// One pack, both services: every bot carries a brand (`feishu` | `lark`) and
// the brand selector sits at the top of the bot form — it drives the scan flow
// AND the saved record. Service hosts are chosen by the backend (brands.js);
// this file only renders names from the copy table.
//
// No Modal anywhere (the Windows repaint bug; automation moved to inline views
// for the same reason): "new bot" / "edit bot" swap the list for a form.
//
// Copy policy: Chinese for zh locales, English otherwise. The primary path for
// a new bot is the scan-to-create flow (pairStart/pairPoll in the pack backend);
// manual appId/appSecret entry stays as the fallback for an app you already own.
return (ctx) => {
  const h = React.createElement
  const { slots, t, chrome } = ctx
  const host = ctx.host || null

  const Text = antd.Typography ? antd.Typography.Text : 'span'
  const Btn = antd.Button
  const TextArea = antd.Input ? antd.Input.TextArea : 'textarea'
  const Password = antd.Input ? antd.Input.Password : 'input'
  const Input = antd.Input ? antd.Input : 'input'
  const Switch = antd.Switch
  const Select = antd.Select
  const Radio = antd.Radio
  const InputNumber = antd.InputNumber
  const Popconfirm = antd.Popconfirm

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
  const TagComp = antd.Tag
  const Alert = antd.Alert

  const MAX_BOTS = 5
  // The two services this pack serves (brands.js owns the hosts). The selector
  // is rendered from this list; the backend resolves every host per bot.
  const BRANDS = ['feishu', 'lark']

  const chromeGate = (seat) =>
    chrome && typeof chrome.get === 'function' ? chrome.get('feishu-channel', seat) : true

  // Copy table: [zh, en] per key. The host i18n registry wins when it has
  // the key; this table is the fallback, so the page never renders a raw
  // `plugin.feishu-channel.*` key and never serves zh copy to a non-zh reader.
  const COPY = {
    // Product name is locale-dependent on purpose (zh market name vs intl name);
    // the brand selector below still spells both services out.
    'nav.title': ['飞书渠道', 'Lark Channel'],
    'panel.title': ['飞书渠道', 'Lark Channel'],
    'panel.subtitle': ['在飞书里私聊机器人，或在群里 @ 机器人，指挥电脑上的发条干活。', 'Direct-message the bot in Lark, or mention it in a group, and Fatiao on this computer does the work.'],
    'panel.note': [
      '每个机器人是一个自建应用，创建时先选它属于飞书还是 Lark：点「扫码创建应用」用手机扫一扫，确认后应用会自动建好，机器人能力和消息接收都带上了；也可以手动填写已有应用的 appId / appSecret。连接走事件长连接，不需要公网地址、不用配 webhook。',
      'Every bot is a custom app: pick whether it belongs to Feishu or Lark, then click “Create app by scanning”, scan with your phone, and the app is created with the bot capability and message receiving already set. You can also paste the appId / appSecret of an app you already have. The connection uses the event long connection: no public address and no webhook.',
    ],
    'hint.body': ['机器人、配对和全部设置都在左侧栏的「飞书渠道」页面里。', 'Bots, pairing and every setting live on the “Lark Channel” page in the left sidebar.'],
    'hint.open': ['打开飞书渠道', 'Open Lark Channel'],
    'settings.heading': ['总设置', 'Settings'],
    'settings.enabled': ['开启飞书渠道', 'Enable Lark channel'],
    'settings.enabledHint': ['关掉后所有机器人都不再收发消息（凭证与设置保留）。', 'Turning this off stops every bot from sending and receiving (credentials and settings stay).'],
    'settings.serviceHint': ['飞书与 Lark 是两套相互独立的服务与账号体系。本页同时支持两者：每个机器人在创建时选择自己的服务，连到各自的服务端。', 'Lark and Feishu are separate services with separate credentials. This page supports both: each bot picks its service when you create it and connects there.'],
    'settings.replyProgress': ['过程消息', 'Progress messages'],
    'settings.replyProgress.chat': ['只发进度', 'Progress only'],
    'settings.replyProgress.verbose': ['详细（每步）', 'Verbose (every step)'],
    'settings.replyProgress.off': ['只发最终回复', 'Final reply only'],
    'settings.replyProgressHint': ['工具在跑时要不要在飞书里冒一行进度；「详细」连中间叙述和每个工具都会发。', 'Whether tool progress shows up in Lark; “verbose” also sends narration and every tool.'],
    'bots.heading': ['机器人', 'Bots'],
    'bots.empty': ['还没有机器人。点「扫码创建应用」用手机扫一扫，或者手动填写已有应用的凭证。', 'No bots yet. Click “Create an app by scanning” and scan with your phone, or enter the credentials of an app you already have.'],
    'botsAdd': ['新增机器人', 'Add bot'],
    'bots.limit': [`最多 ${MAX_BOTS} 个机器人`, `Up to ${MAX_BOTS} bots`],
    'bots.edit': ['编辑', 'Edit'],
    'botsReconnect': ['重连', 'Reconnect'],
    'botsRemove': ['删除', 'Remove'],
    'bots.removeConfirm': ['删除这个机器人？它会立刻断线，之前的会话记录还在那边的聊天里。', 'Remove this bot? Its connection closes immediately; earlier conversations stay in the chat.'],
    'bots.queue': ['待重发', 'Queued'],
    'bots.lastError': ['最近错误', 'Last error'],
    'bots.lastInbound': ['最近收到消息', 'Last message in'],
    'bots.never': ['从未', 'never'],
    'state.online': ['在线', 'Online'],
    'state.connecting': ['连接中', 'Connecting'],
    'state.reconnecting': ['重连中', 'Reconnecting'],
    'state.error': ['异常', 'Error'],
    'state.off': ['未连接', 'Not connected'],
    'state.disabled': ['已停用', 'Disabled'],
    'brand.feishu': ['飞书', 'Feishu'],
    'brand.lark': ['Lark', 'Lark'],
    'brand.select': ['服务', 'Service'],
    'brand.selectHint': ['这个应用属于哪一套服务：飞书是面向中国区的版本，Lark 是国际版；两者账号与应用互不相通。', 'Which service this app belongs to. Feishu is the China version, Lark the international one; accounts and apps do not carry over between them.'],
    'form.titleCreate': ['新增机器人', 'Add bot'],
    'form.titleEdit': ['编辑机器人', 'Edit bot'],
    'form.qr.heading': ['扫码创建应用', 'Create an app by scanning'],
    'form.qr.hint': ['用手机扫一扫，在手机上确认后会自动创建选定服务上的应用：机器人能力、消息接收（长连接）和发消息权限都会带上。', 'Scan with your phone and confirm; the app is created on the selected service with the bot capability, message receiving (long connection) and the send permission already set.'],
    'form.qr.waiting': ['等待扫码…', 'Waiting for the scan…'],
    'form.qr.slowDown': ['已扫码，正在确认…', 'Scanned — confirming…'],
    'form.qr.link': ['打不开相机时，可以用这个链接：', 'If you cannot scan, open this link:'],
    'form.qr.stop': ['取消扫码', 'Stop'],
    'form.qr.done': ['应用已创建并连接。', 'App created and connected.'],
    'form.qr.finish': ['完成', 'Done'],
    'form.qr.denied': ['你在手机上取消了授权。', 'Authorization was declined on the phone.'],
    'form.qr.expired': ['二维码已过期。', 'The code expired.'],
    'form.qr.failed': ['创建失败：', 'Creation failed: '],
    'form.qr.retry': ['重新生成二维码', 'Generate a new code'],
    'form.qr.mismatch': ['注意：手机上确认的应用属于另一套服务（{服务}）；凭证已按该服务保存，机器人会连到那边。', 'Note: the app was created on the other service ({服务}); the credentials are saved for that service and the bot will connect there.'],
    'form.qr.after': ['创建后请确认应用里已开启「机器人」能力，且「事件与回调」用的是「使用长连接接收事件」；扫码页没带出订阅方式时，需要在应用后台选一次。', 'After creation, make sure the bot capability is on and that Events & Callbacks uses the long-connection mode; if the scan page did not preset the subscription mode, pick it once in the console.'],
    'form.manual.heading': ['手动填写', 'Enter credentials manually'],
    'form.manual.hint': ['已有自建应用时，把开放平台里的 App ID 与 App Secret 填在下面。', 'Already have a custom app? Paste its App ID and App Secret below.'],
    'form.qr.manualSwitch': ['改用手动填写', 'Enter credentials manually'],
    'form.qr.scanSwitch': ['改用扫码创建', 'Create by scanning instead'],
    'form.console': ['打开开放平台', 'Open developer console'],
    'form.doc': ['查看事件订阅说明', 'Event subscription docs'],
    'form.label': ['名称', 'Name'],
    'form.labelHint': ['只在这台电脑上显示，方便区分多个机器人。', 'Shown only on this computer, to tell several bots apart.'],
    'form.appId': ['App ID', 'App ID'],
    'form.appSecret': ['App Secret', 'App Secret'],
    'form.appSecretHint': ['只保存在本机。编辑时留空或保留圆点表示不改动。', 'Stored on this machine only. While editing, leave the dots to keep the stored value.'],
    'form.test': ['测试连接', 'Test connection'],
    'form.testOk': ['连接成功', 'Connected'],
    'form.persona': ['人设（只对这个机器人生效）', 'Persona (this bot only)'],
    'form.personaHint': ['填了会追加到该机器人会话的系统提示词末尾（发条原有提示词与其他补充说明都保留）；留空则不加。', 'When set, this text is appended to the system prompt of this bot’s sessions (the product prompt and any other additions stay); leave it empty to add nothing.'],
    'form.personaPlaceholder': ['例如：你是「小发」，说话简短、直接给结论，不寒暄。', 'e.g. You are "Xiao Fa": short answers, conclusions first, no small talk.'],
    'form.allowlist': ['白名单用户', 'Allowed users'],
    'form.allowlistHint': ['每行一个 open_id；留空表示没人可以使用（除非下面选「所有人」）。对方在渠道里的 open_id 可以用上面的「测试连接」旁边的说明核对我们机器人的 id——对方自己的 id 需要你从开放平台或对方消息里获取。', 'One open_id per line; empty means nobody may use it (unless you pick “Everyone” below).'],
    'form.dmPolicy': ['单聊策略', 'Direct message policy'],
    'form.dmPolicy.allowlist': ['仅白名单', 'Allowlist only'],
    'form.dmPolicy.open': ['所有人', 'Everyone'],
    'form.groupPolicy': ['群聊策略', 'Group policy'],
    'form.groupPolicy.mention': ['仅 @ 机器人时响应', 'Only when mentioned'],
    'form.groupPolicy.all': ['所有消息', 'Every message'],
    'form.groupPolicy.off': ['不响应群聊', 'Ignore groups'],
    'form.chunkChars': ['文本分片长度', 'Text chunk size'],
    'form.chunkDelayMs': ['分片间隔(毫秒)', 'Chunk delay (ms)'],
    'form.maxFileMB': ['单文件上限(MB)', 'Max file size (MB)'],
    'form.chunkHint': ['飞书按应用限流，分片间隔不会低于 1 秒；单文件上限最大 30 MB（图片走图片通道时上限 10 MB）。', 'Lark rate-limits per app, so the chunk gap never drops below 1s; it caps files at 30 MB (10 MB on the image route).'],
    'form.save': ['保存', 'Save'],
    'form.cancel': ['取消', 'Cancel'],
    'form.required': ['请填写名称、App ID 和 App Secret', 'Name, App ID and App Secret are required'],
  }

  const uiLang = () => (/^zh/i.test(String((ctx.settings && ctx.settings.locale) || '')) ? 'zh' : 'en')

  // Host strings win unless they are this pack's zh copy served to a non-zh
  // reader; never renders a raw `plugin.feishu-channel.*` key.
  const tk = (suffix) => {
    const lang = uiLang()
    const key = 'plugin.feishu-channel.' + suffix
    let v
    try {
      v = typeof t === 'function' ? t(key) : undefined
    } catch {
      v = undefined
    }
    if (typeof v === 'string' && v !== '' && v !== key) {
      // The host overlay may carry this pack's zh copy for a non-zh reader (a
      // stale locale pack); show the table's English instead of Chinese.
      if (lang === 'zh' || v !== COPY[suffix]?.[0]) return v
    }
    const row = COPY[suffix]
    return row ? row[lang === 'zh' ? 0 : 1] : suffix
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

  const stateText = (state) => tk(`state.${state}`) || tk('state.off')
  const stateColor = (state) =>
    state === 'online'
      ? '#52c41a'
      : state === 'error'
        ? '#ff4d4f'
        : state === 'connecting' || state === 'reconnecting'
          ? '#faad14'
          : '#8c8c8c'

  const maskOpenId = (id) => {
    const s = String(id || '')
    if (!s || s.startsWith('ou_') === false) return s
    return s.length > 10 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s
  }

  const fmtTime = (ms) => {
    const n = Number(ms)
    if (!Number.isFinite(n) || n <= 0) return tk('bots.never')
    try {
      return new Date(n).toLocaleString()
    } catch {
      return String(n)
    }
  }

  const field = (label, node, hint) =>
    h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 12 } },
      h(Text, { style: { fontSize: 13, fontWeight: 600 } }, label),
      node,
      hint ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, hint) : null,
    )

  const emptyBotForm = () => ({
    id: '',
    label: '',
    brand: 'feishu',
    appId: '',
    appSecret: '',
    persona: '',
    allowedUserIds: '',
    dmPolicy: 'allowlist',
    groupPolicy: 'mention',
    chunkChars: 4000,
    chunkDelayMs: 1200,
    maxFileMB: 25,
    enabled: true,
  })

  const formOf = (bot) => ({
    id: bot.id,
    label: bot.label,
    brand: bot.brand === 'lark' ? 'lark' : 'feishu',
    appId: bot.appId,
    // The mask comes back from the backend; sending it unchanged keeps the
    // stored secret (bots.js treats a mask/empty as "keep").
    appSecret: bot.appSecret || '',
    persona: bot.persona || '',
    allowedUserIds: (bot.allowedUserIds || []).join('\n'),
    dmPolicy: bot.dmPolicy || 'allowlist',
    groupPolicy: bot.groupPolicy || 'mention',
    chunkChars: Number(bot.chunkChars) || 4000,
    chunkDelayMs: Number(bot.chunkDelayMs) || 1200,
    maxFileMB: Number(bot.maxFileMB) || 25,
    enabled: bot.enabled !== false,
  })

  const BotRow = ({ bot, busy, onEdit, onReconnect, onRemove, onToggle }) =>
    h(
      'div',
      {
        style: { border: '1px solid var(--ft-border, #e5e7eb)', borderRadius: 8, padding: 12, display: 'flex', flexDirection: 'column', gap: 6 },
      },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
        h('span', { style: { color: stateColor(bot.state), fontSize: 13 } }, '●'),
        h(Text, { strong: true, style: { fontSize: 14 } }, bot.label || bot.appId),
        h(TagComp, { color: bot.brand === 'lark' ? 'blue' : 'geekblue' }, tk('brand.' + (bot.brand === 'lark' ? 'lark' : 'feishu'))),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, stateText(bot.state)),
        h(TagComp, null, bot.appId),
        bot.appName ? h(Text, { type: 'secondary', style: { fontSize: 12 } }, bot.appName) : null,
        h('div', { style: { flex: 1 } }),
        h(Switch, { size: 'small', checked: bot.enabled !== false, disabled: busy, onChange: (v) => onToggle(bot, v) }),
        h(Btn, { size: 'small', disabled: busy, onClick: () => onEdit(bot) }, tk('bots.edit')),
        h(Btn, { size: 'small', disabled: busy, onClick: () => onReconnect(bot) }, tk('botsReconnect')),
        h(
          Popconfirm,
          {
            title: tk('bots.removeConfirm'),
            onConfirm: () => onRemove(bot),
            okText: 'OK',
            cancelText: 'Cancel',
          },
          h(Btn, { size: 'small', danger: true, disabled: busy }, tk('botsRemove')),
        ),
      ),
      h(
        'div',
        { style: { display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12, color: '#8c8c8c' } },
        h('span', null, `${tk('bots.lastInbound')}: ${fmtTime(bot.lastInboundAt)}`),
        h('span', null, `${tk('bots.queue')}: ${Number(bot.queue) || 0}`),
        bot.botOpenId ? h('span', null, `bot open_id: ${maskOpenId(bot.botOpenId)}`) : null,
      ),
      bot.lastError
        ? h('div', { style: { color: '#ff4d4f', fontSize: 12 } }, `${tk('bots.lastError')}: ${bot.lastError}`)
        : null,
    )

  // ── scan-to-create ───────────────────────────────────────────────────────
  // The poll loop lives in the pack backend (scan-to-create survives leaving
  // this page); this component only mirrors it through
  // pairStart / pairPoll / pairCancel.
  const PAIR_TERMINAL = { completed: 1, denied: 1, expired: 1, error: 1, cancelled: 1 }

  const PairPanel = ({ busy, brand, onDone, onManual }) => {
    const [start, setStart] = React.useState(null)
    const [snap, setSnap] = React.useState(null)
    const [error, setError] = React.useState('')
    const timerRef = React.useRef(null)
    const genRef = React.useRef(0)
    const aliveRef = React.useRef(true)
    const status = (snap && snap.status) || 'polling'
    const done = Boolean(PAIR_TERMINAL[status])

    React.useEffect(() => {
      // React 18 StrictMode (dev) mounts, runs the cleanup and mounts AGAIN:
      // the ref must be re-armed here or every pairStart resolution after the
      // simulated remount is dropped and the QR never reaches the screen.
      aliveRef.current = true
      return () => {
        aliveRef.current = false
        genRef.current += 1
        if (timerRef.current) clearTimeout(timerRef.current)
      }
    }, [])

    const clearTimer = () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }

    const begin = () => {
      // Each start gets a generation: a poll that lands after stop/success (or
      // after a retry) must not reschedule itself forever.
      const gen = ++genRef.current
      clearTimer()
      setError('')
      setSnap(null)
      setStart(null)
      void call('pairStart', { brand })
        .then((res) => {
          if (!aliveRef.current || genRef.current !== gen) return
          setStart(res || {})
          setSnap({ status: (res && res.status) || 'polling' })
          // The backend owns the protocol cadence; this mirrors its state.
          const tick = () => {
            void call('pairPoll')
              .then((cur) => {
                if (!aliveRef.current || genRef.current !== gen || !cur) return
                setSnap(cur)
                if (!PAIR_TERMINAL[cur.status]) {
                  timerRef.current = setTimeout(tick, Math.max(20, Number(res && res.intervalMs) || 1500))
                }
              })
              .catch(() => {
                if (aliveRef.current && genRef.current === gen) timerRef.current = setTimeout(tick, 1500)
              })
          }
          tick()
        })
        .catch((e) => setError(errMsg(e)))
    }

    const stop = () => {
      genRef.current += 1
      clearTimer()
      void call('pairCancel').catch(() => {})
      setStart(null)
      setSnap(null)
    }

    const brandLabel = (b) => tk(b === 'lark' ? 'brand.lark' : 'brand.feishu')

    if (!start) {
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8, margin: '10px 0 16px' } },
        h(
          'div',
          { style: { display: 'flex', gap: 10 } },
          h(Btn, { type: 'primary', disabled: busy, onClick: begin }, tk('form.qr.heading')),
          h(Btn, { disabled: busy, onClick: onManual }, tk('form.qr.manualSwitch')),
        ),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('form.qr.hint')),
        error ? h(Alert, { type: 'error', showIcon: false, message: error }) : null,
        h('div', { style: { color: '#8c8c8c', fontSize: 12 } }, tk('form.qr.after')),
      )
    }

    if (done) {
      const reason =
        status === 'denied'
          ? tk('form.qr.denied')
          : status === 'expired'
            ? tk('form.qr.expired')
            : `${tk('form.qr.failed')}${(snap && snap.message) || error || ''}`
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, margin: '10px 0 16px' } },
        status === 'completed'
          ? h(Alert, { type: 'success', showIcon: false, message: tk('form.qr.done') })
          : h(Alert, { type: 'error', showIcon: false, message: reason }),
        snap && snap.mismatch
          ? h(Alert, {
              type: 'warning',
              showIcon: false,
              message: tk('form.qr.mismatch').replace('{服务}', brandLabel(snap.brand)),
            })
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: 10 } },
          status === 'completed'
            ? h(Btn, { type: 'primary', disabled: busy, onClick: onDone }, tk('form.qr.finish'))
            : h(Btn, { type: 'primary', disabled: busy, onClick: begin }, tk('form.qr.retry')),
          status === 'completed' ? null : h(Btn, { disabled: busy, onClick: onManual }, tk('form.qr.manualSwitch')),
        ),
        status === 'completed' ? null : h('div', { style: { color: '#8c8c8c', fontSize: 12 } }, tk('form.qr.after')),
      )
    }

    return h(
      'div',
      { style: { display: 'flex', gap: 16, alignItems: 'flex-start', margin: '10px 0 16px', flexWrap: 'wrap' } },
      QrView({ qr: start.qr, label: tk('form.qr.heading') }),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 380 } },
        h(Text, { strong: true }, status === 'slow_down' ? tk('form.qr.slowDown') : tk('form.qr.waiting')),
        h(
          Text,
          { type: 'secondary', style: { fontSize: 12, wordBreak: 'break-all' } },
          `${tk('form.qr.link')} ${start.fallbackUrl || ''}`,
        ),
        h(Btn, { disabled: busy, onClick: stop }, tk('form.qr.stop')),
        h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('form.qr.after')),
      ),
    )
  }

  // ── the bot form ─────────────────────────────────────────────────────────

  const BotForm = ({ initial, busy, onSave, onCancel, onTest, testResult }) => {
    const [form, setForm] = React.useState(initial)
    const set = (patch) => setForm((prev) => ({ ...prev, ...patch }))
    const isNew = !form.id
    // A new bot starts on the scan flow; editing always shows the credentials
    // (there is nothing to scan for an app that already exists).
    const [mode, setMode] = React.useState(isNew ? 'qr' : 'manual')
    const switchTo = (next) => {
      // Leaving the scan view abandons the device grant (if one is running).
      if (next === 'manual') void call('pairCancel').catch(() => {})
      setMode(next)
    }

    // The brand selector lives at the TOP of the form and drives both flows:
    // the scan creates the app on the selected service, the manual flow saves
    // it on the bot record (the backend derives every host from it).
    const brandField = field(
      tk('brand.select'),
      h(
        Radio.Group,
        { value: form.brand === 'lark' ? 'lark' : 'feishu', disabled: busy, onChange: (e) => set({ brand: e.target.value }) },
        ...BRANDS.map((id) => h(Radio.Button, { key: id, value: id }, tk('brand.' + id))),
      ),
      tk('brand.selectHint'),
    )

    if (isNew && mode === 'qr') {
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h(Text, { strong: true, style: { fontSize: 16 } }, tk('form.titleCreate')),
        brandField,
        h(PairPanel, { busy, brand: form.brand, onDone: onCancel, onManual: () => switchTo('manual') }),
      )
    }

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      h(Text, { strong: true, style: { fontSize: 16 } }, tk(isNew ? 'form.titleCreate' : 'form.titleEdit')),
      isNew
        ? h(Btn, { size: 'small', disabled: busy, style: { alignSelf: 'flex-start', marginTop: 8 }, onClick: () => switchTo('qr') }, tk('form.qr.scanSwitch'))
        : null,
      brandField,

      // Manual setup card — for an app the user already created on the platform.
      h(
        'div',
        {
          style: {
            border: '1px solid var(--ft-border, #e5e7eb)',
            borderRadius: 8,
            padding: 12,
            margin: '10px 0 16px',
            fontSize: 13,
            lineHeight: 1.9,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          },
        },
        h(Text, { strong: true, style: { fontSize: 13 } }, tk('form.manual.heading')),
        h('div', { style: { color: '#8c8c8c' } }, tk('form.manual.hint')),
        h(
          'div',
          { style: { display: 'flex', gap: 8, marginTop: 4 } },
          h(Btn, { size: 'small', disabled: busy, onClick: () => onTest({ what: 'console', brand: form.brand }) }, tk('form.console')),
          h(Btn, { size: 'small', disabled: busy, onClick: () => onTest({ what: 'subscribe', brand: form.brand }) }, tk('form.doc')),
        ),
      ),

      field(
        tk('form.label'),
        h(Input, {
          value: form.label,
          disabled: busy,
          placeholder: '工作助理',
          onChange: (e) => set({ label: e.target.value }),
        }),
        tk('form.labelHint'),
      ),
      field(tk('form.appId'), h(Input, { value: form.appId, disabled: busy, spellCheck: false, onChange: (e) => set({ appId: e.target.value }) })),
      field(
        tk('form.appSecret'),
        h(Password, {
          value: form.appSecret,
          disabled: busy,
          spellCheck: false,
          autoComplete: 'off',
          onChange: (e) => set({ appSecret: e.target.value }),
        }),
        tk('form.appSecretHint'),
      ),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 } },
        h(
          Btn,
          { disabled: busy, onClick: () => onTest({ appId: form.appId, appSecret: form.appSecret, id: form.id }) },
          tk('form.test'),
        ),
        testResult
          ? h(
              Text,
              { type: testResult.ok ? 'success' : 'danger', style: { fontSize: 12 } },
              testResult.ok
                ? `${tk('form.testOk')}：${testResult.appName || '(无名)'}${testResult.hint ? ` · ${testResult.hint}` : ''}`
                : testResult.message,
            )
          : null,
      ),

      field(
        tk('form.persona'),
        h(TextArea, {
          value: form.persona,
          rows: 4,
          disabled: busy,
          spellCheck: false,
          placeholder: tk('form.personaPlaceholder'),
          onChange: (e) => set({ persona: e.target.value }),
        }),
        tk('form.personaHint'),
      ),
      field(
        tk('form.allowlist'),
        h(TextArea, {
          value: form.allowedUserIds,
          rows: 3,
          disabled: busy,
          spellCheck: false,
          placeholder: 'ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
          onChange: (e) => set({ allowedUserIds: e.target.value }),
        }),
        tk('form.allowlistHint'),
      ),
      h(
        'div',
        { style: { display: 'flex', gap: 24, flexWrap: 'wrap', marginBottom: 12 } },
        field(
          tk('form.dmPolicy'),
          h(
            Radio.Group,
            { value: form.dmPolicy, disabled: busy, onChange: (e) => set({ dmPolicy: e.target.value }) },
            h(Radio.Button, { value: 'allowlist' }, tk('form.dmPolicy.allowlist')),
            h(Radio.Button, { value: 'open' }, tk('form.dmPolicy.open')),
          ),
        ),
        field(
          tk('form.groupPolicy'),
          h(
            Radio.Group,
            { value: form.groupPolicy, disabled: busy, onChange: (e) => set({ groupPolicy: e.target.value }) },
            h(Radio.Button, { value: 'mention' }, tk('form.groupPolicy.mention')),
            h(Radio.Button, { value: 'all' }, tk('form.groupPolicy.all')),
            h(Radio.Button, { value: 'off' }, tk('form.groupPolicy.off')),
          ),
        ),
      ),
      h(
        'div',
        { style: { display: 'flex', gap: 24, flexWrap: 'wrap', marginBottom: 4 } },
        field(
          tk('form.chunkChars'),
          h(InputNumber, {
            value: form.chunkChars,
            min: 200,
            max: 4000,
            disabled: busy,
            onChange: (v) => set({ chunkChars: v }),
          }),
        ),
        field(
          tk('form.chunkDelayMs'),
          h(InputNumber, {
            value: form.chunkDelayMs,
            min: 1000,
            max: 60000,
            step: 100,
            disabled: busy,
            onChange: (v) => set({ chunkDelayMs: v }),
          }),
        ),
        field(
          tk('form.maxFileMB'),
          h(InputNumber, {
            value: form.maxFileMB,
            min: 1,
            max: 30,
            disabled: busy,
            onChange: (v) => set({ maxFileMB: v }),
          }),
        ),
      ),
      h(Text, { type: 'secondary', style: { fontSize: 12, marginBottom: 12 } }, tk('form.chunkHint')),

      h(
        'div',
        { style: { display: 'flex', gap: 10, marginTop: 8 } },
        h(Btn, { type: 'primary', disabled: busy, onClick: () => onSave(form) }, tk('form.save')),
        h(Btn, { disabled: busy, onClick: onCancel }, tk('form.cancel')),
      ),
    )
  }

  // ── the channel page ─────────────────────────────────────────────────────

  const FeishuPage = () => {
    const [status, setStatus] = React.useState(null)
    const [error, setError] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [view, setView] = React.useState(null) // null = list, else the form seed
    const [testResult, setTestResult] = React.useState(null)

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
      }, 3000)
      return () => {
        alive = false
        clearInterval(poll)
      }
    }, [refresh])

    const run = (promise) => {
      setBusy(true)
      setError('')
      return promise
        .then((r) => {
          setBusy(false)
          return refresh().then(() => r)
        })
        .catch((e) => {
          setBusy(false)
          setError(errMsg(e))
          return null
        })
    }

    const saveSettings = (patch) => {
      // No status yet = we do not know the stored switch, and the payload below
      // is complete (the host replaces the config): saving from a stale `{}`
      // would write `enabled:false` as a side effect of changing progress.
      if (!status) return
      const cfg = status
      // Everything the page can change, always complete: the host replaces the
      // stored config with exactly these keys.
      const next = {
        enabled: cfg.enabled === true,
        replyProgress: cfg.replyProgress || 'verbose',
        ...patch,
      }
      setStatus((prev) => ({ ...(prev || {}), ...next }))
      void run(call('configSet', next))
    }

    const onSaveBot = (form) => {
      if (!form.label.trim() || !form.appId.trim() || !form.appSecret.trim()) {
        setError(tk('form.required'))
        return
      }
      const payload = {
        label: form.label.trim(),
        brand: form.brand === 'lark' ? 'lark' : 'feishu',
        appId: form.appId.trim(),
        appSecret: form.appSecret.trim(),
        persona: form.persona,
        allowedUserIds: String(form.allowedUserIds || '')
          .split(/[\n,;]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        dmPolicy: form.dmPolicy,
        groupPolicy: form.groupPolicy,
        chunkChars: form.chunkChars,
        chunkDelayMs: form.chunkDelayMs,
        maxFileMB: form.maxFileMB,
        enabled: form.enabled !== false,
      }
      const p = form.id
        ? run(call('botsUpdate', { ...payload, id: form.id }))
        : run(call('botsAdd', payload))
      void p.then((r) => {
        if (r !== null) {
          setView(null)
          setTestResult(null)
        }
      })
    }

    const onTestConn = (payload) => {
      if (payload && (payload.what === 'console' || payload.what === 'subscribe')) {
        void run(call('openConsole', { what: payload.what }))
        return
      }
      setBusy(true)
      setTestResult(null)
      void call('testConnection', payload)
        .then((r) => {
          setBusy(false)
          setTestResult({ ok: true, appName: r?.appName || '', hint: r?.hint || '' })
        })
        .catch((e) => {
          setBusy(false)
          setTestResult({ ok: false, message: errMsg(e) })
        })
    }

    const bots = (status && Array.isArray(status.bots) ? status.bots : []) || []
    const enabled = status ? status.enabled === true : false

    const settingsCard = h(
      'div',
      {
        style: { border: '1px solid var(--ft-border, #e5e7eb)', borderRadius: 8, padding: 16, display: 'flex', flexDirection: 'column', gap: 12, marginBottom: 18 },
      },
      h(Text, { strong: true, style: { fontSize: 14 } }, tk('settings.heading')),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10 } },
        h(Switch, { checked: enabled, disabled: busy || !status, onChange: (v) => saveSettings({ enabled: v }) }),
        h('span', null, tk('settings.enabled')),
      ),
      h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('settings.enabledHint')),
      h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('settings.serviceHint')),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10 } },
        h('span', { style: { fontSize: 13 } }, tk('settings.replyProgress')),
        h(
          Select,
          {
            value: status?.replyProgress || 'verbose',
            disabled: busy || !status,
            style: { width: 200 },
            onChange: (v) => saveSettings({ replyProgress: v }),
            options: [
              { value: 'chat', label: tk('settings.replyProgress.chat') },
              { value: 'verbose', label: tk('settings.replyProgress.verbose') },
              { value: 'off', label: tk('settings.replyProgress.off') },
            ],
          },
        ),
      ),
      h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('settings.replyProgressHint')),
    )

    return h(
      'div',
      {
        className: 'ft-skills-panel',
        // The host page (.ft-main) is height:100% + overflow:hidden, so the page
        // itself must scroll or everything below the fold is unreachable.
        style: {
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          maxWidth: 860,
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

      error ? h(Alert, { type: 'error', showIcon: false, message: error }) : null,

      view
        ? h(BotForm, {
            initial: view,
            busy,
            testResult,
            onSave: onSaveBot,
            onCancel: () => {
              setView(null)
              setTestResult(null)
            },
            onTest: onTestConn,
          })
        : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
            settingsCard,
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 12 } },
              h(Text, { strong: true, style: { fontSize: 14 } }, tk('bots.heading')),
              h(Text, { type: 'secondary', style: { fontSize: 12 } }, tk('bots.limit')),
              h('div', { style: { flex: 1 } }),
              h(
                Btn,
                {
                  type: 'primary',
                  disabled: busy || bots.length >= MAX_BOTS,
                  onClick: () => {
                    setTestResult(null)
                    setView(emptyBotForm())
                  },
                },
                tk('botsAdd'),
              ),
            ),
            bots.length === 0
              ? h(Text, { type: 'secondary', style: { fontSize: 13 } }, tk('bots.empty'))
              : bots.map((bot) =>
                  h(BotRow, {
                    key: bot.id,
                    bot,
                    busy,
                    onEdit: (b) => {
                      setTestResult(null)
                      setView(formOf(b))
                    },
                    onReconnect: (b) => void run(call('botsReconnect', { id: b.id })),
                    onRemove: (b) => void run(call('botsRemove', { id: b.id })),
                    onToggle: (b, v) => void run(call('botsSetEnabled', { id: b.id, enabled: v })),
                  }),
                ),
          ),

      h('div', { style: { color: '#8c8c8c', fontSize: 12, lineHeight: 1.8 } }, tk('panel.note')),
    )
  }

  // ── seats ────────────────────────────────────────────────────────────────

  const FeishuConfigHint = () => {
    const open = () => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'feishu-channel' } }))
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

  const FeishuNavItem = (props) => {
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
        window.dispatchEvent(new CustomEvent('fatiao:open-plugin-page', { detail: { pluginId: 'feishu-channel' } }))
      }
      if (typeof switcherRef.current === 'function') switcherRef.current('plugin')
    }
    // Only highlight when THIS pack's page is on screen: several packs register a
    // page, and `mainView === 'plugin'` alone would light up all of them.
    const active = mainView === 'plugin' && (!props || props.pluginPageId === undefined || props.pluginPageId === 'feishu-channel')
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
          { viewBox: '0 0 512 512', width: 16, height: 16, fill: 'currentColor', 'aria-hidden': 'true' },
          // @BRAND-ICON-BEGIN
          // Solid dove — Font Awesome Free 6 ("dove", CC BY 4.0, see
          // https://fontawesome.com/icons/dove). One pack serves both brands,
          // so one mark covers the navigation entry.
          h('path', { d: 'M160.8 96.5c14 17 31 30.9 49.5 42.2c25.9 15.8 53.7 25.9 77.7 31.6l0-31.5C265.8 108.5 250 71.5 248.6 28c-.4-11.3-7.5-21.5-18.4-24.4c-7.6-2-15.8-.2-21 5.8c-13.3 15.4-32.7 44.6-48.4 87.2zM320 144l0 30.6s0 0 0 0l0 1.3s0 0 0 0l0 32.1c-60.8-5.1-185-43.8-219.3-157.2C97.4 40 87.9 32 76.6 32c-7.9 0-15.3 3.9-18.8 11C46.8 65.9 32 112.1 32 176c0 116.9 80.1 180.5 118.4 202.8L11.8 416.6C6.7 418 2.6 421.8 .9 426.8s-.8 10.6 2.3 14.8C21.7 466.2 77.3 512 160 512c3.6 0 7.2-1.2 10-3.5L245.6 448l74.4 0c88.4 0 160-71.6 160-160l0-160 29.9-44.9c1.3-2 2.1-4.4 2.1-6.8c0-6.8-5.5-12.3-12.3-12.3L400 64c-44.2 0-80 35.8-80 80zm80-16a16 16 0 1 1 0 32 16 16 0 1 1 0-32z' }),
          // @BRAND-ICON-END
        ),
      ),
      collapsed ? null : h('span', { className: 'ft-nav-label' }, tk('nav.title')),
    )
  }

  // ── registration ─────────────────────────────────────────────────────────

  const disposers = []
  const register = (opts, component) => {
    try {
      const d = slots.register(opts, component)
      if (typeof d === 'function') disposers.push(d)
    } catch (err) {
      if (typeof console !== 'undefined' && console.error) console.error('[feishu] register', err)
    }
  }

  register({ name: 'plugin.config', id: 'feishu-channel', order: 10, registrant: 'feishu-channel', priority: 50 }, FeishuConfigHint)
  register({ name: 'shell.main.plugin', id: 'feishu-channel', order: 10, registrant: 'feishu-channel', priority: 50 }, FeishuPage)
  if (chromeGate('shell.nav.item')) {
    register({ name: 'shell.nav.item', id: 'feishu-channel', order: 10, registrant: 'feishu-channel', priority: 50 }, FeishuNavItem)
  }

  return () => {
    for (const d of disposers.splice(0)) {
      try {
        d()
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) console.error('[feishu] dispose', err)
      }
    }
  }
}
